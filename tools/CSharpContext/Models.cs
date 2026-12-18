using System.Text.Json.Serialization;

namespace SymbolGate.CSharpContext;

public sealed class Request
{
    public long Id { get; set; }
    public string Root { get; set; } = "";
    public List<FileRequest> Files { get; set; } = [];
    public Options Options { get; set; } = new();
}

public sealed class FileRequest
{
    public string Path { get; set; } = "";
    public List<LineRange> ChangedRanges { get; set; } = [];
    public List<LineRange> ContextRanges { get; set; } = [];
    public List<LineRange> DeleteAnchors { get; set; } = [];
}

public sealed class LineRange
{
    public int Start { get; set; }
    public int End { get; set; }
}

public sealed class Options
{
    public int MaxSourceChars { get; set; } = 16_000;
    public int MaxDiagnostics { get; set; } = 30;
    public int MaxSymbols { get; set; } = 30;
    public int MaxReferences { get; set; } = 40;
    public bool IncludeReferences { get; set; }
    public int CacheTtlMs { get; set; } = 60_000;
    public int MaxProjects { get; set; } = 4;
}

public sealed class Response
{
    public long Id { get; set; }
    public bool Ok { get; set; }
    public string Analyzer { get; set; } = "roslyn-csharp";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string Error { get; set; }
    public long ElapsedMs { get; set; }
    public List<FileAnalysis> Files { get; set; } = [];
    public List<string> Warnings { get; set; } = [];
}

public sealed class FileAnalysis
{
    public string Path { get; set; } = "";
    public string Mode { get; set; } = "syntax";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public ProjectInfo Project { get; set; }
    public bool Added { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string Header { get; set; }
    public bool HeaderTruncated { get; set; }
    public List<MemberContext> Members { get; set; } = [];
    public List<TypeContext> Types { get; set; } = [];
    public List<DiagnosticInfo> Diagnostics { get; set; } = [];
    public List<SymbolInfo> Symbols { get; set; } = [];
    public List<ReferenceInfo> References { get; set; } = [];
    public List<string> Warnings { get; set; } = [];
}

public sealed class ProjectInfo
{
    public string Name { get; set; } = "";
    public string Path { get; set; } = "";
    public string Reason { get; set; } = "";
    public bool Stale { get; set; }
    public int WorkspaceFailures { get; set; }
    public List<string> WorkspaceFailureMessages { get; set; } = [];
    public int DocumentCount { get; set; }
}

public sealed class MemberContext
{
    public string Kind { get; set; } = "";
    public string Name { get; set; } = "";
    public string Signature { get; set; } = "";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string FullName { get; set; }
    public string Source { get; set; } = "";
    public bool SourceTruncated { get; set; }
    public int StartLine { get; set; }
    public int EndLine { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string ContainingType { get; set; }
    public bool Affected { get; set; }
    public bool OnChangedLine { get; set; }
}

public sealed class TypeContext
{
    public string Kind { get; set; } = "";
    public string Name { get; set; } = "";
    public string Signature { get; set; } = "";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string FullName { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string Source { get; set; }
    public bool SourceTruncated { get; set; }
    public int StartLine { get; set; }
    public int EndLine { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string ContainingType { get; set; }
    public string Role { get; set; } = "context";
    public bool Affected { get; set; }
    public bool IsNested { get; set; }
    public bool OutlineTruncated { get; set; }
    public List<OutlineEntry> Outline { get; set; } = [];
}

public sealed class OutlineEntry
{
    public string Kind { get; set; } = "";
    public string Name { get; set; } = "";
    public string Signature { get; set; } = "";
    public int StartLine { get; set; }
    public int EndLine { get; set; }
}

public sealed class DiagnosticInfo
{
    public string Id { get; set; } = "";
    public string Severity { get; set; } = "";
    public string Message { get; set; } = "";
    public int Line { get; set; }
    public int Column { get; set; }
    public bool OnChangedLine { get; set; }
    public string Scope { get; set; } = "member";
}

public sealed class SymbolInfo
{
    public string Symbol { get; set; } = "";
    public string FullName { get; set; } = "";
    public string Kind { get; set; } = "";
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string Type { get; set; }
    public int Line { get; set; }
    public int Column { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string DefinedIn { get; set; }
    public bool Ambiguous { get; set; }
}

public sealed class ReferenceInfo
{
    public string Symbol { get; set; } = "";
    public string FullName { get; set; } = "";
    public int Total { get; set; }
    public bool Truncated { get; set; }
    public string Scope { get; set; } = "loaded-projects";
    public List<ReferenceLocation> Locations { get; set; } = [];
}

public sealed class ReferenceLocation
{
    public string File { get; set; } = "";
    public int Line { get; set; }
    public int Column { get; set; }
}

public sealed class ProjectChoice
{
    public string ProjectPath { get; init; }
    public string Reason { get; init; }
    public string SearchRoot { get; init; }
}
