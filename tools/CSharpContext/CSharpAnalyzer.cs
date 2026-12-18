using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.FindSymbols;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.CodeAnalysis.Text;

namespace SymbolGate.CSharpContext;

internal sealed class CSharpAnalyzer : IDisposable
{
    private const int CacheCapacity = 8;
    private readonly ProjectLocator _locator = new();
    private readonly Dictionary<string, ProjectState> _projects = new(StringComparer.OrdinalIgnoreCase);

    private static readonly Regex Whitespace = new(@"\s+", RegexOptions.Compiled);

    private static readonly SymbolDisplayFormat FullFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.IncludeTypeParameters,
        memberOptions: SymbolDisplayMemberOptions.IncludeContainingType
            | SymbolDisplayMemberOptions.IncludeParameters
            | SymbolDisplayMemberOptions.IncludeExplicitInterface
            | SymbolDisplayMemberOptions.IncludeType,
        parameterOptions: SymbolDisplayParameterOptions.IncludeType,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.UseSpecialTypes);

    private static readonly SymbolDisplayFormat ShortFormat = SymbolDisplayFormat.MinimallyQualifiedFormat;

    public void Dispose()
    {
        foreach (var state in _projects.Values)
        {
            state.Dispose();
        }

        _projects.Clear();
    }

    public async Task AnalyzeAsync(Request request, Response response, CancellationToken cancellationToken)
    {
        response.Id = request.Id;
        response.Analyzer = "roslyn-csharp";
        response.Error = null;

        var options = NormalizeOptions(request.Options);
        var prepared = new List<PreparedFile>();
        var seenPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var results = new Dictionary<string, FileAnalysis>(StringComparer.OrdinalIgnoreCase);
        var groups = new Dictionary<string, ProjectGroup>(StringComparer.OrdinalIgnoreCase);
        var groupOrder = new List<ProjectGroup>();

        foreach (var file in request.Files ?? [])
        {
            if (string.IsNullOrWhiteSpace(file?.Path))
            {
                response.Warnings.Add("file request without a path was skipped");
                continue;
            }

            string fullPath;
            try
            {
                fullPath = Path.GetFullPath(Path.IsPathRooted(file.Path)
                    ? file.Path
                    : Path.Combine(string.IsNullOrWhiteSpace(request.Root) ? Environment.CurrentDirectory : request.Root, file.Path));
            }
            catch (Exception error)
            {
                response.Warnings.Add($"invalid file path {file.Path}: {error.Message}");
                continue;
            }

            if (!seenPaths.Add(fullPath))
            {
                response.Warnings.Add($"duplicate file request was skipped: {fullPath}");
                continue;
            }

            prepared.Add(new PreparedFile
            {
                Path = fullPath,
                ChangedRanges = MergeRanges(file.ChangedRanges),
                ContextRanges = MergeRanges(file.ContextRanges),
                DeleteAnchors = MergeRanges(file.DeleteAnchors),
                Root = NormalizeRoot(request.Root, fullPath),
            });
        }

        foreach (var file in prepared)
        {
            if (!File.Exists(file.Path))
            {
                results[file.Path] = new FileAnalysis
                {
                    Path = file.Path,
                    Mode = "missing",
                    Warnings = { "file is no longer on disk; no current-file context" },
                };
                continue;
            }

            file.Project = _locator.Locate(file.Path, request.Root);
            if (file.Project is null)
            {
                results[file.Path] = await AnalyzeSyntaxAsync(
                    file,
                    options,
                    "no C# project was found for this file; syntax-only context",
                    cancellationToken);
                continue;
            }

            if (!groups.TryGetValue(file.Project.ProjectPath, out var group))
            {
                group = new ProjectGroup(file.Project.ProjectPath);
                groups[file.Project.ProjectPath] = group;
                groupOrder.Add(group);
            }

            group.Files.Add(file);
        }

        var allowedGroups = groupOrder.Take(options.MaxProjects).ToList();
        foreach (var group in groupOrder.Skip(options.MaxProjects))
        {
            foreach (var file in group.Files)
            {
                results[file.Path] = await AnalyzeSyntaxAsync(
                    file,
                    options,
                    $"project limit ({options.MaxProjects}) reached; syntax-only context",
                    cancellationToken);
            }
        }

        foreach (var group in allowedGroups)
        {
            try
            {
                var state = await GetProjectAsync(group.ProjectPath, options, cancellationToken);
                await state.RefreshAsync(cancellationToken);

                var added = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
                await state.EnsureDocumentsAsync(group.Files.Select(file => file.Path).ToList(), added, cancellationToken);

                var compilation = await state.Project.GetCompilationAsync(cancellationToken);
                if (compilation is null)
                {
                    throw new InvalidOperationException("Roslyn did not produce a compilation");
                }

                foreach (var file in group.Files)
                {
                    try
                    {
                        var isAdded = added.TryGetValue(file.Path, out var wasAdded) && wasAdded;
                        results[file.Path] = await AnalyzeSemanticAsync(
                            file,
                            state,
                            compilation,
                            isAdded,
                            options,
                            cancellationToken);
                    }
                    catch (Exception error)
                    {
                        results[file.Path] = await AnalyzeSyntaxAsync(
                            file,
                            options,
                            $"semantic analysis failed: {Short(error.Message)}; syntax-only context",
                            cancellationToken);
                    }
                }
            }
            catch (Exception error)
            {
                foreach (var file in group.Files)
                {
                    results[file.Path] = await AnalyzeSyntaxAsync(
                        file,
                        options,
                        $"project load failed: {Short(error.Message)}; syntax-only context",
                        cancellationToken);
                }
            }
        }

        foreach (var file in prepared)
        {
            if (results.TryGetValue(file.Path, out var analysis))
            {
                response.Files.Add(analysis);
            }
        }
    }

    private async Task<ProjectState> GetProjectAsync(string projectPath, Options options, CancellationToken cancellationToken)
    {
        if (_projects.TryGetValue(projectPath, out var existing))
        {
            var currentMtime = SafeMtime(projectPath);
            var expired = options.CacheTtlMs == 0 ||
                          (DateTime.UtcNow - existing.LoadedAt).TotalMilliseconds > options.CacheTtlMs;
            if (!expired && currentMtime == existing.CsprojMtime)
            {
                existing.LastAccess = DateTime.UtcNow;
                return existing;
            }

            existing.Dispose();
            _projects.Remove(projectPath);
        }

        if (_projects.Count >= CacheCapacity)
        {
            var victim = _projects.Values
                .Where(state => !string.Equals(state.ProjectFile, projectPath, StringComparison.OrdinalIgnoreCase))
                .OrderBy(state => state.LastAccess)
                .FirstOrDefault();
            if (victim is not null)
            {
                victim.Dispose();
                _projects.Remove(victim.ProjectFile);
            }
        }

        var loaded = await ProjectState.LoadAsync(projectPath, cancellationToken);
        _projects[projectPath] = loaded;
        return loaded;
    }

    private async Task<FileAnalysis> AnalyzeSemanticAsync(
        PreparedFile file,
        ProjectState state,
        Compilation compilation,
        bool added,
        Options options,
        CancellationToken cancellationToken)
    {
        var analysis = new FileAnalysis
        {
            Path = file.Path,
            Mode = "semantic",
            Added = added,
            Project = state.ToProjectInfo(file.Project),
        };
        if (added)
        {
            analysis.Warnings.Add("changed file was not listed in the csproj; it was added to the loaded project for this analysis");
        }

        var document = state.FindDocument(file.Path);
        if (document is null)
        {
            throw new InvalidOperationException("the loaded project has no document for the changed file");
        }

        var tree = await document.GetSyntaxTreeAsync(cancellationToken);
        if (tree is null)
        {
            throw new InvalidOperationException("the project document has no syntax tree");
        }

        var model = compilation.GetSemanticModel(tree);
        await PopulateAsync(analysis, tree, model, state, compilation, file, options, cancellationToken);
        return analysis;
    }

    private async Task<FileAnalysis> AnalyzeSyntaxAsync(
        PreparedFile file,
        Options options,
        string warning,
        CancellationToken cancellationToken)
    {
        var analysis = new FileAnalysis { Path = file.Path, Mode = "syntax" };
        if (!string.IsNullOrEmpty(warning))
        {
            analysis.Warnings.Add(warning);
        }

        if (!File.Exists(file.Path))
        {
            analysis.Mode = "missing";
            analysis.Warnings.Add("file is no longer on disk; no current-file context");
            return analysis;
        }

        try
        {
            var text = await File.ReadAllTextAsync(file.Path, cancellationToken);
            var tree = CSharpSyntaxTree.ParseText(
                SourceText.From(text),
                new CSharpParseOptions(LanguageVersion.Preview),
                path: file.Path);
            await PopulateAsync(analysis, tree, null, null, null, file, options, cancellationToken);
        }
        catch (Exception error)
        {
            analysis.Mode = "error";
            analysis.Warnings.Add($"syntax analysis failed: {Short(error.Message)}");
        }

        return analysis;
    }

    private async Task PopulateAsync(
        FileAnalysis analysis,
        SyntaxTree tree,
        SemanticModel model,
        ProjectState state,
        Compilation compilation,
        PreparedFile file,
        Options options,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var text = await tree.GetTextAsync(cancellationToken);
        if (await tree.GetRootAsync(cancellationToken) is not CompilationUnitSyntax root)
        {
            analysis.Warnings.Add("file has no C# compilation unit");
            return;
        }

        var lineCount = text.Lines.Count;
        var changed = ClampRanges(file.ChangedRanges, lineCount);
        var context = ClampRanges(file.ContextRanges, lineCount);
        var anchors = ClampRanges(file.DeleteAnchors, lineCount);
        // A pure deletion still has to locate the member/type around its anchor,
        // even when the hunk already supplied unrelated context rows.
        context = MergeRanges(context.Concat(anchors));
        if (context.Count == 0)
        {
            context = changed;
        }

        var units = FindUnits(root, text, context);
        var typeRoles = new Dictionary<SyntaxNode, string>();
        var memberNodes = new HashSet<SyntaxNode>();
        var affectedMembers = new HashSet<SyntaxNode>();
        var typeNodes = new HashSet<SyntaxNode>();

        foreach (var unit in units)
        {
            var affected = IntersectsAny(unit, changed) || IntersectsAny(unit, anchors);
            if (IsTypeUnit(unit))
            {
                typeNodes.Add(unit);
                AddTypeRole(typeRoles, unit, affected ? "changed" : "context");
                foreach (var ancestor in AncestorTypes(unit))
                {
                    AddTypeRole(typeRoles, ancestor, affected ? "outer" : "context");
                }
            }
            else
            {
                memberNodes.Add(unit);
                if (affected)
                {
                    affectedMembers.Add(unit);
                }

                var first = true;
                foreach (var ancestor in AncestorTypes(unit))
                {
                    AddTypeRole(typeRoles, ancestor, affected ? (first ? "containing" : "outer") : "context");
                    first = false;
                }
            }
        }

        analysis.Header = BuildHeader(root, text, out var headerTruncated);
        analysis.HeaderTruncated = headerTruncated;

        var typeList = typeRoles
            .Select(pair => BuildTypeContext(
                pair.Key,
                pair.Value,
                text,
                model,
                options,
                pair.Value is "changed" or "containing"))
            .OrderBy(type => RoleOrder(type.Role))
            .ThenBy(type => type.StartLine)
            .ThenBy(type => type.EndLine)
            .ToList();
        analysis.Types.AddRange(typeList);

        var memberList = memberNodes
            .Select(unit => BuildMemberContext(
                unit,
                text,
                model,
                options,
                affectedMembers.Contains(unit),
                IntersectsAny(unit, changed)))
            .OrderByDescending(member => member.Affected)
            .ThenByDescending(member => member.OnChangedLine)
            .ThenBy(member => member.StartLine)
            .ToList();
        analysis.Members.AddRange(memberList);

        var changedMemberSpans = affectedMembers
            .Select(unit => NodeLineRange(unit))
            .Where(range => range is not null)
            .Select(range => range!)
            .ToList();

        analysis.Diagnostics.AddRange(await CollectDiagnosticsAsync(
            tree,
            model,
            changed,
            changedMemberSpans,
            options,
            analysis,
            cancellationToken));

        if (model is not null)
        {
            CollectSymbols(analysis, root, text, model, changed, options, file);
        }

        if (model is not null && compilation is not null && state is not null && options.IncludeReferences)
        {
            analysis.References.AddRange(await CollectReferencesAsync(
                model,
                state,
                affectedMembers,
                typeRoles,
                options,
                file,
                analysis,
                cancellationToken));
        }
    }

    private static HashSet<SyntaxNode> FindUnits(CompilationUnitSyntax root, SourceText text, List<LineRange> ranges)
    {
        var units = new HashSet<SyntaxNode>();
        foreach (var range in ranges)
        {
            var span = SpanFromLines(text, range);
            if (span is null)
            {
                continue;
            }

            var tokens = root.DescendantTokens(span.Value).ToList();
            if (tokens.Count == 0)
            {
                AddNearestUnit(root.FindToken(Math.Min(span.Value.Start, text.Length)), units);
                continue;
            }

            foreach (var token in tokens)
            {
                AddNearestUnit(token, units);
            }
        }

        return units;
    }

    private static void AddNearestUnit(SyntaxToken token, HashSet<SyntaxNode> units)
    {
        for (var node = token.Parent; node is not null; node = node.Parent)
        {
            if (node is MemberDeclarationSyntax member && IsContextUnit(member))
            {
                units.Add(member);
                return;
            }
        }
    }

    private static bool IsContextUnit(SyntaxNode node) =>
        node is BaseTypeDeclarationSyntax
            or BaseMethodDeclarationSyntax
            or BasePropertyDeclarationSyntax
            or BaseFieldDeclarationSyntax
            or DelegateDeclarationSyntax
            or EnumMemberDeclarationSyntax
            or GlobalStatementSyntax;

    private static bool IsTypeUnit(SyntaxNode node) =>
        node is BaseTypeDeclarationSyntax or DelegateDeclarationSyntax;

    private static IEnumerable<BaseTypeDeclarationSyntax> AncestorTypes(SyntaxNode node)
    {
        for (var parent = node.Parent; parent is not null; parent = parent.Parent)
        {
            if (parent is BaseTypeDeclarationSyntax type)
            {
                yield return type;
            }
        }
    }

    private static void AddTypeRole(Dictionary<SyntaxNode, string> roles, SyntaxNode type, string role)
    {
        if (!roles.TryGetValue(type, out var current) || RoleOrder(role) < RoleOrder(current))
        {
            roles[type] = role;
        }
    }

    private static int RoleOrder(string role) => role switch
    {
        "changed" => 0,
        "containing" => 1,
        "outer" => 2,
        _ => 3,
    };

    private TypeContext BuildTypeContext(
        SyntaxNode type,
        string role,
        SourceText text,
        SemanticModel model,
        Options options,
        bool includeSource)
    {
        var lines = NodeLineRange(type)!;
        var result = new TypeContext
        {
            Kind = KindOfNode(type),
            Name = NameOfNode(type),
            Signature = SignatureOf(type, text),
            StartLine = lines.Start,
            EndLine = lines.End,
            ContainingType = NearestOuterTypeName(type),
            Role = role,
            Affected = role != "context",
            IsNested = type.Parent is BaseTypeDeclarationSyntax,
        };

        var symbol = DeclaredSymbols(type, model).FirstOrDefault();
        if (symbol is not null)
        {
            result.FullName = symbol.ToDisplayString(FullFormat);
        }

        var outline = BuildOutline(type, text).Take(OutlineLimit + 1).ToList();
        result.OutlineTruncated = outline.Count > OutlineLimit;
        result.Outline.AddRange(outline.Take(OutlineLimit));

        if (includeSource)
        {
            result.Source = ClipSource(text.ToString(type.Span), options.MaxSourceChars, out var sourceTruncated);
            result.SourceTruncated = sourceTruncated;
        }

        return result;
    }

    private MemberContext BuildMemberContext(
        SyntaxNode member,
        SourceText text,
        SemanticModel model,
        Options options,
        bool affected,
        bool onChangedLine)
    {
        var lines = NodeLineRange(member)!;
        var result = new MemberContext
        {
            Kind = KindOfNode(member),
            Name = NameOfNode(member),
            Signature = SignatureOf(member, text),
            StartLine = lines.Start,
            EndLine = lines.End,
            ContainingType = NearestOuterTypeName(member),
            Affected = affected,
            OnChangedLine = onChangedLine,
        };

        var symbol = DeclaredSymbols(member, model).FirstOrDefault();
        if (symbol is not null)
        {
            result.FullName = symbol.ToDisplayString(FullFormat);
        }

        result.Source = ClipSource(text.ToString(member.Span), options.MaxSourceChars, out var sourceTruncated);
        result.SourceTruncated = sourceTruncated;
        return result;
    }

    private const int OutlineLimit = 200;

    private static IEnumerable<OutlineEntry> BuildOutline(SyntaxNode type, SourceText text)
    {
        IEnumerable<MemberDeclarationSyntax> members = type switch
        {
            TypeDeclarationSyntax declaration => declaration.Members,
            EnumDeclarationSyntax declaration => declaration.Members.Cast<MemberDeclarationSyntax>(),
            _ => [],
        };

        foreach (var member in members)
        {
            var lines = NodeLineRange(member);
            if (lines is null)
            {
                continue;
            }

            yield return new OutlineEntry
            {
                Kind = KindOfNode(member),
                Name = NameOfNode(member),
                Signature = SignatureOf(member, text),
                StartLine = lines.Start,
                EndLine = lines.End,
            };
        }
    }

    private static string KindOfNode(SyntaxNode node) => node switch
    {
        ClassDeclarationSyntax => "class",
        StructDeclarationSyntax => "struct",
        InterfaceDeclarationSyntax => "interface",
        RecordDeclarationSyntax => "record",
        EnumDeclarationSyntax => "enum",
        DelegateDeclarationSyntax => "delegate",
        MethodDeclarationSyntax => "method",
        ConstructorDeclarationSyntax => "constructor",
        DestructorDeclarationSyntax => "destructor",
        OperatorDeclarationSyntax => "operator",
        ConversionOperatorDeclarationSyntax => "operator",
        PropertyDeclarationSyntax => "property",
        IndexerDeclarationSyntax => "indexer",
        EventDeclarationSyntax => "event",
        EventFieldDeclarationSyntax => "event-field",
        FieldDeclarationSyntax => "field",
        EnumMemberDeclarationSyntax => "enum-member",
        GlobalStatementSyntax => "top-level",
        _ => "member",
    };

    private static string NameOfNode(SyntaxNode node) => node switch
    {
        BaseTypeDeclarationSyntax type => type.Identifier.ValueText,
        DelegateDeclarationSyntax declaration => declaration.Identifier.ValueText,
        MethodDeclarationSyntax declaration => declaration.Identifier.ValueText,
        ConstructorDeclarationSyntax declaration => declaration.Identifier.ValueText,
        DestructorDeclarationSyntax declaration => "~" + declaration.Identifier.ValueText,
        OperatorDeclarationSyntax declaration => "operator " + declaration.OperatorToken.ValueText,
        ConversionOperatorDeclarationSyntax declaration => "operator " + declaration.Type.ToString(),
        PropertyDeclarationSyntax declaration => declaration.Identifier.ValueText,
        IndexerDeclarationSyntax => "this[]",
        EventDeclarationSyntax declaration => declaration.Identifier.ValueText,
        BaseFieldDeclarationSyntax declaration => string.Join(", ", declaration.Declaration.Variables.Select(variable => variable.Identifier.ValueText)),
        EnumMemberDeclarationSyntax declaration => declaration.Identifier.ValueText,
        GlobalStatementSyntax => "top-level",
        _ => "member",
    };

    private static string SignatureOf(SyntaxNode node, SourceText text)
    {
        var start = node.SpanStart;
        if (node is MemberDeclarationSyntax declaration && declaration.AttributeLists.Count > 0)
        {
            start = declaration.AttributeLists.Last().Span.End;
        }

        int end;
        switch (node)
        {
            case BaseMethodDeclarationSyntax method:
                end = method.Body?.SpanStart ?? method.ExpressionBody?.SpanStart ?? method.SemicolonToken.SpanStart;
                break;
            case PropertyDeclarationSyntax property:
                end = property.AccessorList?.SpanStart ?? property.ExpressionBody?.SpanStart ?? property.SemicolonToken.SpanStart;
                break;
            case IndexerDeclarationSyntax indexer:
                end = indexer.AccessorList?.SpanStart ?? indexer.ExpressionBody?.SpanStart ?? indexer.SemicolonToken.SpanStart;
                break;
            case EventDeclarationSyntax eventDeclaration:
                end = eventDeclaration.AccessorList?.SpanStart ?? eventDeclaration.SemicolonToken.SpanStart;
                break;
            case BaseFieldDeclarationSyntax field:
                end = field.SemicolonToken.SpanStart;
                break;
            case DelegateDeclarationSyntax delegateDeclaration:
                end = delegateDeclaration.SemicolonToken.SpanStart;
                break;
            case EnumMemberDeclarationSyntax enumMember:
                end = enumMember.Span.End;
                break;
            case TypeDeclarationSyntax typeDeclaration:
                end = typeDeclaration.OpenBraceToken.SpanStart;
                if (end <= start)
                {
                    end = typeDeclaration.Span.End;
                }
                break;
            case EnumDeclarationSyntax enumDeclaration:
                end = enumDeclaration.OpenBraceToken.SpanStart;
                if (end <= start)
                {
                    end = enumDeclaration.Span.End;
                }
                break;
            default:
                end = node.Span.End;
                break;
        }

        if (end <= start)
        {
            end = node.Span.End;
        }

        if (end <= start || start < 0 || end > text.Length)
        {
            return "";
        }

        var raw = text.ToString(TextSpan.FromBounds(start, end));
        var collapsed = Whitespace.Replace(raw, " ").Trim();
        return collapsed.Length <= 300 ? collapsed : collapsed[..299] + "…";
    }

    private static string NearestOuterTypeName(SyntaxNode node)
    {
        for (var parent = node.Parent; parent is not null; parent = parent.Parent)
        {
            if (parent is BaseTypeDeclarationSyntax type)
            {
                return type.Identifier.ValueText;
            }
        }

        return null;
    }

    private static string BuildHeader(CompilationUnitSyntax root, SourceText text, out bool truncated)
    {
        truncated = false;
        var first = root.DescendantNodes()
            .OfType<MemberDeclarationSyntax>()
            .Where(member => member is not BaseNamespaceDeclarationSyntax)
            .OrderBy(member => member.SpanStart)
            .FirstOrDefault();
        var end = first?.SpanStart ?? text.Length;
        var span = TextSpan.FromBounds(0, Math.Clamp(end, 0, text.Length));
        // Do not TrimStart: the rendered header is line-numbered from line 1.
        var header = text.ToString(span).TrimEnd();
        if (header.Trim().Length == 0)
        {
            return null;
        }

        if (header.Length > 0 && header[0] == '\uFEFF')
        {
            header = header[1..];
        }

        if (header.Length <= 3000)
        {
            return header;
        }

        truncated = true;
        return header[..3000] + "\n…";
    }

    private static async Task<List<DiagnosticInfo>> CollectDiagnosticsAsync(
        SyntaxTree tree,
        SemanticModel model,
        List<LineRange> changed,
        List<LineRange> changedMemberSpans,
        Options options,
        FileAnalysis analysis,
        CancellationToken cancellationToken)
    {
        if (options.MaxDiagnostics == 0)
        {
            analysis.Warnings.Add("diagnostics disabled by maxDiagnostics=0");
            return [];
        }

        IEnumerable<Diagnostic> diagnostics;
        try
        {
            diagnostics = model is not null
                ? model.GetDiagnostics(cancellationToken: cancellationToken)
                : tree.GetDiagnostics(cancellationToken);
        }
        catch (Exception error)
        {
            analysis.Warnings.Add($"diagnostic collection failed: {Short(error.Message)}");
            return [];
        }

        var collected = new List<DiagnosticInfo>();
        foreach (var diagnostic in diagnostics)
        {
            if (diagnostic.IsSuppressed || !diagnostic.Location.IsInSource)
            {
                continue;
            }

            if (diagnostic.Location.SourceTree is not null && diagnostic.Location.SourceTree != tree)
            {
                continue;
            }

            if (diagnostic.Severity is not (DiagnosticSeverity.Error or DiagnosticSeverity.Warning))
            {
                continue;
            }

            var lines = diagnostic.Location.GetLineSpan();
            if (!lines.IsValid)
            {
                continue;
            }

            var start = lines.StartLinePosition.Line + 1;
            var end = lines.EndLinePosition.Line + 1;
            var onChanged = Intersects(start, end, changed);
            var inMember = Intersects(start, end, changedMemberSpans);
            if (!onChanged && !inMember)
            {
                continue;
            }

            collected.Add(new DiagnosticInfo
            {
                Id = diagnostic.Id,
                Severity = diagnostic.Severity == DiagnosticSeverity.Error ? "error" : "warning",
                Message = diagnostic.GetMessage(CultureInfo.InvariantCulture),
                Line = start,
                Column = lines.StartLinePosition.Character + 1,
                OnChangedLine = onChanged,
                Scope = onChanged ? "changed" : "member",
            });
        }

        var ordered = collected
            .OrderBy(diagnostic => diagnostic.Severity == "error" ? 0 : 1)
            .ThenByDescending(diagnostic => diagnostic.OnChangedLine)
            .ThenBy(diagnostic => diagnostic.Line)
            .ThenBy(diagnostic => diagnostic.Column)
            .ToList();

        if (ordered.Count > options.MaxDiagnostics)
        {
            analysis.Warnings.Add($"diagnostics truncated to {options.MaxDiagnostics}");
            ordered = ordered.Take(options.MaxDiagnostics).ToList();
        }

        return ordered;
    }

    private static void CollectSymbols(
        FileAnalysis analysis,
        CompilationUnitSyntax root,
        SourceText text,
        SemanticModel model,
        List<LineRange> changed,
        Options options,
        PreparedFile file)
    {
        if (options.MaxSymbols == 0)
        {
            return;
        }

        var seen = new HashSet<string>(StringComparer.Ordinal);
        var definedInRoot = file.Project?.SearchRoot ?? file.Root;
        foreach (var range in changed)
        {
            var span = SpanFromLines(text, range);
            if (span is null)
            {
                continue;
            }

            foreach (var token in root.DescendantTokens(span.Value))
            {
                if (token.Parent is not SimpleNameSyntax name)
                {
                    continue;
                }

                try
                {
                    var symbolInfo = model.GetSymbolInfo(name);
                    var symbol = symbolInfo.Symbol;
                    var ambiguous = false;
                    if (symbol is null)
                    {
                        symbol = symbolInfo.CandidateSymbols.FirstOrDefault(candidate =>
                            candidate is not INamespaceSymbol && candidate is not IErrorTypeSymbol);
                        ambiguous = symbol is not null;
                    }

                    if (symbol is null or INamespaceSymbol or IErrorTypeSymbol)
                    {
                        continue;
                    }

                    var kind = KindOfSymbol(symbol);
                    var fullName = symbol.ToDisplayString(FullFormat);
                    var type = DisplayTypeOf(symbol);
                    var key = $"{kind}\u0000{fullName}\u0000{type}";
                    if (!seen.Add(key))
                    {
                        continue;
                    }

                    var position = token.GetLocation().GetLineSpan().StartLinePosition;
                    analysis.Symbols.Add(new SymbolInfo
                    {
                        Symbol = DisplaySymbol(symbol),
                        FullName = fullName,
                        Kind = kind,
                        Type = type,
                        Line = position.Line + 1,
                        Column = position.Character + 1,
                        DefinedIn = DefinedIn(symbol, definedInRoot),
                        Ambiguous = ambiguous,
                    });

                    if (analysis.Symbols.Count >= options.MaxSymbols)
                    {
                        analysis.Warnings.Add($"symbols truncated to {options.MaxSymbols}");
                        return;
                    }
                }
                catch (Exception error)
                {
                    analysis.Warnings.Add($"symbol resolution failed: {Short(error.Message)}");
                    return;
                }
            }
        }
    }

    private static async Task<List<ReferenceInfo>> CollectReferencesAsync(
        SemanticModel model,
        ProjectState state,
        HashSet<SyntaxNode> affectedMembers,
        Dictionary<SyntaxNode, string> typeRoles,
        Options options,
        PreparedFile file,
        FileAnalysis analysis,
        CancellationToken cancellationToken)
    {
        if (options.MaxReferences == 0)
        {
            return [];
        }

        var symbols = new List<ISymbol>();
        var seen = new HashSet<ISymbol>(SymbolEqualityComparer.Default);

        foreach (var member in affectedMembers)
        {
            foreach (var symbol in DeclaredSymbols(member, model))
            {
                if (symbol is IMethodSymbol or IPropertySymbol or IEventSymbol or IFieldSymbol or INamedTypeSymbol &&
                    seen.Add(symbol))
                {
                    symbols.Add(symbol);
                }
            }
        }

        foreach (var pair in typeRoles)
        {
            if (pair.Value != "changed")
            {
                continue;
            }

            foreach (var symbol in DeclaredSymbols(pair.Key, model))
            {
                if (symbol is INamedTypeSymbol && seen.Add(symbol))
                {
                    symbols.Add(symbol);
                }
            }
        }

        var results = new List<ReferenceInfo>();
        var remaining = options.MaxReferences;
        var root = file.Project?.SearchRoot ?? file.Root;
        foreach (var symbol in symbols.Take(8))
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                var found = await SymbolFinder.FindReferencesAsync(symbol, state.Project.Solution, cancellationToken);
                var info = new ReferenceInfo
                {
                    Symbol = DisplaySymbol(symbol),
                    FullName = symbol.ToDisplayString(FullFormat),
                    Scope = "loaded-projects",
                };

                foreach (var referencedSymbol in found)
                {
                    foreach (var location in referencedSymbol.Locations)
                    {
                        var path = location.Document?.FilePath ?? location.Location.SourceTree?.FilePath;
                        if (string.IsNullOrEmpty(path))
                        {
                            continue;
                        }

                        info.Total++;
                        if (info.Locations.Count >= remaining)
                        {
                            info.Truncated = true;
                            continue;
                        }

                        var line = location.Location.GetLineSpan().StartLinePosition;
                        info.Locations.Add(new ReferenceLocation
                        {
                            File = RelativePath(path, root),
                            Line = line.Line + 1,
                            Column = line.Character + 1,
                        });
                        remaining--;
                    }
                }

                if (info.Total > info.Locations.Count)
                {
                    info.Truncated = true;
                }

                results.Add(info);
            }
            catch (Exception error)
            {
                analysis.Warnings.Add($"reference search failed for {symbol.Name}: {Short(error.Message)}");
            }
        }

        return results;
    }

    private static List<ISymbol> DeclaredSymbols(SyntaxNode node, SemanticModel model)
    {
        if (model is null)
        {
            return [];
        }

        var symbols = new List<ISymbol>();
        if (node is BaseFieldDeclarationSyntax field)
        {
            foreach (var variable in field.Declaration.Variables)
            {
                var symbol = model.GetDeclaredSymbol(variable);
                if (symbol is not null)
                {
                    symbols.Add(symbol);
                }
            }

            return symbols;
        }

        if (node is MemberDeclarationSyntax member)
        {
            var symbol = model.GetDeclaredSymbol(member);
            if (symbol is not null)
            {
                symbols.Add(symbol);
            }
        }

        return symbols;
    }

    private static string KindOfSymbol(ISymbol symbol) => symbol switch
    {
        INamedTypeSymbol namedType => namedType.TypeKind switch
        {
            TypeKind.Class => namedType.IsRecord ? "record" : "class",
            TypeKind.Struct => namedType.IsRecord ? "record" : "struct",
            TypeKind.Interface => "interface",
            TypeKind.Enum => "enum",
            TypeKind.Delegate => "delegate",
            _ => "type",
        },
        ITypeParameterSymbol => "type-parameter",
        IMethodSymbol method => method.MethodKind switch
        {
            MethodKind.Constructor or MethodKind.StaticConstructor => "constructor",
            MethodKind.Destructor => "destructor",
            MethodKind.UserDefinedOperator or MethodKind.Conversion => "operator",
            MethodKind.LocalFunction => "local-function",
            _ => "method",
        },
        IPropertySymbol => "property",
        IFieldSymbol field => field.IsConst ? "const" : "field",
        IEventSymbol => "event",
        ILocalSymbol => "local",
        IParameterSymbol => "parameter",
        IRangeVariableSymbol => "range-variable",
        ILabelSymbol => "label",
        INamespaceSymbol => "namespace",
        _ => symbol.Kind.ToString().ToLowerInvariant(),
    };

    private static string DisplaySymbol(ISymbol symbol)
    {
        if (symbol is ILocalSymbol or IParameterSymbol or ITypeParameterSymbol or IRangeVariableSymbol or ILabelSymbol)
        {
            return symbol.ToDisplayString(ShortFormat);
        }

        return symbol.ToDisplayString(FullFormat);
    }

    private static string DisplayTypeOf(ISymbol symbol)
    {
        ITypeSymbol type = symbol switch
        {
            ILocalSymbol local => local.Type,
            IParameterSymbol parameter => parameter.Type,
            IFieldSymbol field => field.Type,
            IPropertySymbol property => property.Type,
            IEventSymbol eventSymbol => eventSymbol.Type,
            IMethodSymbol method => method.ReturnType,
            _ => null,
        };
        return type?.ToDisplayString(ShortFormat);
    }

    private static string DefinedIn(ISymbol symbol, string root)
    {
        var location = symbol.Locations.FirstOrDefault(candidate => candidate.IsInSource);
        if (location is null)
        {
            return null;
        }

        var start = location.GetLineSpan();
        if (string.IsNullOrEmpty(start.Path))
        {
            return null;
        }

        return $"{RelativePath(start.Path, root)}:{start.StartLinePosition.Line + 1}";
    }

    private static string RelativePath(string path, string root)
    {
        if (string.IsNullOrEmpty(path))
        {
            return path;
        }

        try
        {
            var relative = Path.GetRelativePath(string.IsNullOrEmpty(root) ? Path.GetDirectoryName(path) ?? "" : root, path);
            return relative.Replace('\\', '/');
        }
        catch
        {
            return path.Replace('\\', '/');
        }
    }

    private static string ClipSource(string source, int maxChars, out bool truncated)
    {
        if (string.IsNullOrEmpty(source))
        {
            truncated = false;
            return "";
        }

        if (source.Length <= maxChars)
        {
            truncated = false;
            return source;
        }

        truncated = true;
        var cut = source.LastIndexOf('\n', Math.Max(0, maxChars - 1));
        if (cut < maxChars / 2)
        {
            cut = maxChars;
        }

        return source[..Math.Clamp(cut, 0, source.Length)].TrimEnd();
    }

    private static LineRange NodeLineRange(SyntaxNode node)
    {
        var lines = node.GetLocation().GetLineSpan();
        if (!lines.IsValid)
        {
            return null;
        }

        return new LineRange
        {
            Start = lines.StartLinePosition.Line + 1,
            End = lines.EndLinePosition.Line + 1,
        };
    }

    private static bool IntersectsAny(SyntaxNode node, List<LineRange> ranges)
    {
        var lines = NodeLineRange(node);
        return lines is not null && Intersects(lines.Start, lines.End, ranges);
    }

    private static bool Intersects(int start, int end, List<LineRange> ranges) =>
        ranges.Any(range => start <= range.End && end >= range.Start);

    private static TextSpan? SpanFromLines(SourceText text, LineRange range)
    {
        var start = Math.Clamp(range.Start, 1, text.Lines.Count);
        var end = Math.Clamp(range.End, 1, text.Lines.Count);
        if (start > end)
        {
            return null;
        }

        var spanStart = text.Lines[start - 1].Start;
        var spanEnd = text.Lines[end - 1].End;
        return TextSpan.FromBounds(spanStart, Math.Max(spanStart, spanEnd));
    }

    private static List<LineRange> ClampRanges(IEnumerable<LineRange> ranges, int lineCount)
    {
        var clamped = new List<LineRange>();
        foreach (var range in ranges ?? [])
        {
            if (range is null)
            {
                continue;
            }

            var start = Math.Clamp(range.Start, 1, lineCount);
            var end = Math.Clamp(range.End, 1, lineCount);
            if (start <= end)
            {
                clamped.Add(new LineRange { Start = start, End = end });
            }
        }

        return MergeRanges(clamped);
    }

    private static List<LineRange> MergeRanges(IEnumerable<LineRange> ranges)
    {
        var sorted = (ranges ?? [])
            .Where(range => range is not null && range.Start > 0 && range.End >= range.Start)
            .OrderBy(range => range.Start)
            .ThenBy(range => range.End)
            .ToList();
        var merged = new List<LineRange>();
        foreach (var range in sorted)
        {
            if (merged.Count == 0 || range.Start > merged[^1].End + 1)
            {
                merged.Add(new LineRange { Start = range.Start, End = range.End });
            }
            else if (range.End > merged[^1].End)
            {
                merged[^1].End = range.End;
            }
        }

        return merged;
    }

    private static Options NormalizeOptions(Options options)
    {
        var source = options ?? new Options();
        return new Options
        {
            MaxSourceChars = Math.Clamp(source.MaxSourceChars <= 0 ? 16_000 : source.MaxSourceChars, 500, 200_000),
            MaxDiagnostics = Math.Clamp(source.MaxDiagnostics < 0 ? 30 : source.MaxDiagnostics, 0, 500),
            MaxSymbols = Math.Clamp(source.MaxSymbols < 0 ? 30 : source.MaxSymbols, 0, 500),
            MaxReferences = Math.Clamp(source.MaxReferences < 0 ? 40 : source.MaxReferences, 0, 1000),
            IncludeReferences = source.IncludeReferences,
            CacheTtlMs = Math.Clamp(source.CacheTtlMs < 0 ? 60_000 : source.CacheTtlMs, 0, 3_600_000),
            MaxProjects = Math.Clamp(source.MaxProjects <= 0 ? 4 : source.MaxProjects, 1, 16),
        };
    }

    private static string NormalizeRoot(string requestRoot, string file)
    {
        if (!string.IsNullOrWhiteSpace(requestRoot))
        {
            try
            {
                return Path.GetFullPath(requestRoot);
            }
            catch
            {
                // Fall through to the file directory.
            }
        }

        return Path.GetDirectoryName(file) ?? "";
    }

    private static string Short(string value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return "";
        }

        var singleLine = Whitespace.Replace(value, " ").Trim();
        return singleLine.Length <= 300 ? singleLine : singleLine[..299] + "…";
    }

    private static DateTime SafeMtime(string path)
    {
        try
        {
            return File.Exists(path) ? File.GetLastWriteTimeUtc(path) : DateTime.MinValue;
        }
        catch
        {
            return DateTime.MinValue;
        }
    }

    private sealed class PreparedFile
    {
        public string Path { get; init; } = "";
        public List<LineRange> ChangedRanges { get; init; } = [];
        public List<LineRange> ContextRanges { get; init; } = [];
        public List<LineRange> DeleteAnchors { get; init; } = [];
        public ProjectChoice Project { get; set; }
        public string Root { get; init; } = "";
    }

    private sealed class ProjectGroup
    {
        public ProjectGroup(string path)
        {
            ProjectPath = path;
        }

        public string ProjectPath { get; }
        public List<PreparedFile> Files { get; } = [];
    }

    private sealed class ProjectState : IDisposable
    {
        private ProjectState(MSBuildWorkspace workspace, string projectFile)
        {
            Workspace = workspace;
            ProjectFile = projectFile;
        }

        public MSBuildWorkspace Workspace { get; }
        public string ProjectFile { get; }
        public ProjectId ProjectId { get; set; }
        public Solution Solution { get; private set; }
        public DateTime LoadedAt { get; private set; }
        public DateTime LastAccess { get; set; }
        public DateTime CsprojMtime { get; private set; }
        public int WorkspaceFailures { get; private set; }
        public List<string> FailureMessages { get; } = [];
        public Dictionary<string, FileStamp> Stamps { get; private set; } = new(StringComparer.OrdinalIgnoreCase);
        public HashSet<string> AddedFiles { get; } = new(StringComparer.OrdinalIgnoreCase);

        public Project Project => Solution.GetProject(ProjectId)
            ?? throw new InvalidOperationException("the loaded project is no longer present in its solution");

        public static async Task<ProjectState> LoadAsync(string projectFile, CancellationToken cancellationToken)
        {
            var workspace = MSBuildWorkspace.Create();
            var state = new ProjectState(workspace, projectFile);
            workspace.WorkspaceFailed += (_, args) =>
            {
                state.WorkspaceFailures++;
                if (state.FailureMessages.Count < 8)
                {
                    state.FailureMessages.Add(Short(args.Diagnostic.Message));
                }
            };

            try
            {
                var project = await workspace.OpenProjectAsync(projectFile, cancellationToken: cancellationToken);
                state.Solution = workspace.CurrentSolution;
                state.ProjectId = project.Id;
                state.LoadedAt = DateTime.UtcNow;
                state.LastAccess = state.LoadedAt;
                state.CsprojMtime = SafeMtime(projectFile);
                state.CaptureStamps();
                return state;
            }
            catch
            {
                workspace.Dispose();
                throw;
            }
        }

        private void CaptureStamps()
        {
            foreach (var document in Solution.Projects.SelectMany(project => project.Documents))
            {
                if (string.IsNullOrEmpty(document.FilePath))
                {
                    continue;
                }

                try
                {
                    var info = new FileInfo(document.FilePath);
                    if (info.Exists)
                    {
                        Stamps[document.FilePath] = new FileStamp(info.LastWriteTimeUtc.Ticks, info.Length);
                    }
                }
                catch
                {
                    // The first refresh will try this file again.
                }
            }
        }

        public async Task RefreshAsync(CancellationToken cancellationToken)
        {
            var documents = Solution.Projects.SelectMany(project => project.Documents).ToList();
            var solution = Solution;
            foreach (var document in documents)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var path = document.FilePath;
                if (string.IsNullOrEmpty(path))
                {
                    continue;
                }

                if (!File.Exists(path))
                {
                    solution = solution.RemoveDocument(document.Id);
                    Stamps.Remove(path);
                    continue;
                }

                FileInfo info;
                try
                {
                    info = new FileInfo(path);
                }
                catch
                {
                    continue;
                }

                if (Stamps.TryGetValue(path, out var stamp) &&
                    stamp.Ticks == info.LastWriteTimeUtc.Ticks &&
                    stamp.Length == info.Length)
                {
                    continue;
                }

                try
                {
                    var text = await File.ReadAllTextAsync(path, cancellationToken);
                    solution = solution.WithDocumentText(document.Id, SourceText.From(text));
                    Stamps[path] = new FileStamp(info.LastWriteTimeUtc.Ticks, info.Length);
                }
                catch
                {
                    // Leave the old text in place; the next request can retry.
                }
            }

            Solution = solution;
            LastAccess = DateTime.UtcNow;
        }

        public async Task EnsureDocumentsAsync(
            IReadOnlyCollection<string> paths,
            Dictionary<string, bool> added,
            CancellationToken cancellationToken)
        {
            foreach (var path in paths)
            {
                var fullPath = Path.GetFullPath(path);
                var project = Solution.GetProject(ProjectId);
                if (project is null)
                {
                    added[fullPath] = false;
                    continue;
                }

                var document = project.Documents.FirstOrDefault(candidate =>
                    string.Equals(candidate.FilePath, fullPath, StringComparison.OrdinalIgnoreCase));
                if (document is not null)
                {
                    added[fullPath] = AddedFiles.Contains(fullPath);
                    continue;
                }

                if (!File.Exists(fullPath))
                {
                    added[fullPath] = false;
                    continue;
                }

                try
                {
                    var text = await File.ReadAllTextAsync(fullPath, cancellationToken);
                    var newDocument = project.AddDocument(
                        Path.GetFileName(fullPath),
                        SourceText.From(text),
                        filePath: fullPath);
                    Solution = newDocument.Project.Solution;
                    Stamps[fullPath] = new FileStamp(
                        File.GetLastWriteTimeUtc(fullPath).Ticks,
                        new FileInfo(fullPath).Length);
                    AddedFiles.Add(fullPath);
                    added[fullPath] = true;
                }
                catch
                {
                    added[fullPath] = false;
                }
            }
        }

        public Document FindDocument(string path)
        {
            var fullPath = Path.GetFullPath(path);
            return Project.Documents.FirstOrDefault(document =>
                string.Equals(document.FilePath, fullPath, StringComparison.OrdinalIgnoreCase));
        }

        public ProjectInfo ToProjectInfo(ProjectChoice choice) => new()
        {
            Name = Path.GetFileNameWithoutExtension(ProjectFile),
            Path = ProjectFile,
            Reason = choice?.Reason ?? "",
            Stale = AddedFiles.Count > 0 || WorkspaceFailures > 0,
            WorkspaceFailures = WorkspaceFailures,
            WorkspaceFailureMessages = FailureMessages.Take(5).ToList(),
            DocumentCount = Project.Documents.Count(),
        };

        public void Dispose()
        {
            try
            {
                Workspace.Dispose();
            }
            catch
            {
                // A disposed workspace cannot help the next request.
            }
        }
    }

    private readonly record struct FileStamp(long Ticks, long Length);
}
