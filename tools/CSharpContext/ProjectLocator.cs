using System.Text.Json;
using System.Xml.Linq;

namespace SymbolGate.CSharpContext;

/// <summary>
/// Finds the project a C# source file belongs to. Unity is the awkward case:
/// its generated csproj files are keyed by asmdef name, not by directory, and a
/// generated project can be missing a recently added source file. The locator
/// prefers the asmdef mapping, then an explicitly-listed verification project,
/// then the nearest ordinary csproj.
/// </summary>
internal sealed class ProjectLocator
{
    private static readonly HashSet<string> SkipDirectories = new(StringComparer.OrdinalIgnoreCase)
    {
        ".git", ".vs", ".idea", ".vscode", "node_modules", "bin", "obj", "Library",
        "Temp", "Logs", "UserSettings", "TestResults", "coverage", ".cache",
    };

    private readonly Dictionary<string, ProjectIndex> _indexes = new(StringComparer.OrdinalIgnoreCase);

    public ProjectChoice Locate(string filePath, string requestRoot)
    {
        var file = Path.GetFullPath(filePath);
        if (!File.Exists(file))
        {
            return null;
        }

        var searchRoot = FindSearchRoot(file, requestRoot);
        var asmdef = FindAsmdef(file);
        if (asmdef is not null)
        {
            var project = FindProjectUp(asmdef.Directory, $"{asmdef.Name}.csproj");
            if (project is not null)
            {
                return new ProjectChoice
                {
                    ProjectPath = project,
                    Reason = $"asmdef:{asmdef.Name}",
                    SearchRoot = searchRoot,
                };
            }

            var named = FindProjectByName(asmdef.Name, searchRoot);
            if (named is not null)
            {
                return new ProjectChoice
                {
                    ProjectPath = named,
                    Reason = $"asmdef:{asmdef.Name}",
                    SearchRoot = searchRoot,
                };
            }

            var explicitForAsmdef = FindExplicit(file, searchRoot);
            return explicitForAsmdef is null
                ? null
                : new ProjectChoice
                {
                    ProjectPath = explicitForAsmdef,
                    Reason = $"explicit-include (asmdef {asmdef.Name} has no generated project)",
                    SearchRoot = searchRoot,
                };
        }

        var unityRoot = FindUnityRoot(file);
        if (unityRoot is not null)
        {
            var unityProject = FindUnityDefault(file, unityRoot);
            if (unityProject is not null)
            {
                return new ProjectChoice
                {
                    ProjectPath = unityProject,
                    Reason = "unity-default",
                    SearchRoot = searchRoot,
                };
            }

            var explicitUnity = FindExplicit(file, searchRoot);
            return explicitUnity is null
                ? null
                : new ProjectChoice
                {
                    ProjectPath = explicitUnity,
                    Reason = "explicit-include",
                    SearchRoot = searchRoot,
                };
        }

        var nearest = FindNearestProject(file);
        if (nearest is not null)
        {
            return new ProjectChoice
            {
                ProjectPath = nearest,
                Reason = "nearest-csproj",
                SearchRoot = searchRoot,
            };
        }

        var explicitProject = FindExplicit(file, searchRoot);
        return explicitProject is null
            ? null
            : new ProjectChoice
            {
                ProjectPath = explicitProject,
                Reason = "explicit-include",
                SearchRoot = searchRoot,
            };
    }

    private static string FindSearchRoot(string file, string requestRoot)
    {
        var directory = Path.GetDirectoryName(file);
        for (var current = directory; current is not null; current = Path.GetDirectoryName(current))
        {
            if (Directory.Exists(Path.Combine(current, ".git")) || File.Exists(Path.Combine(current, ".git")))
            {
                return current;
            }
        }

        if (!string.IsNullOrWhiteSpace(requestRoot))
        {
            var root = Path.GetFullPath(requestRoot);
            if (IsAncestorOrSame(root, file))
            {
                return root;
            }
        }

        return directory ?? file;
    }

    private static string FindProjectUp(string startDirectory, string fileName)
    {
        for (var current = startDirectory; current is not null; current = Path.GetDirectoryName(current))
        {
            var candidate = Path.Combine(current, fileName);
            if (File.Exists(candidate))
            {
                return Path.GetFullPath(candidate);
            }
        }

        return null;
    }

    private string FindProjectByName(string asmdefName, string searchRoot)
    {
        var index = GetIndex(searchRoot, refresh: false);
        if (!index.ByName.TryGetValue($"{asmdefName}.csproj", out var candidates))
        {
            if ((DateTime.UtcNow - index.BuiltAt).TotalSeconds > 2)
            {
                index = GetIndex(searchRoot, refresh: true);
                index.ByName.TryGetValue($"{asmdefName}.csproj", out candidates);
            }
        }

        return candidates is { Count: > 0 }
            ? ChooseCandidate(candidates, file: null)?.Path
            : null;
    }

    private sealed record AsmdefInfo(string Directory, string Name);

    private static AsmdefInfo FindAsmdef(string file)
    {
        for (var current = Path.GetDirectoryName(file); current is not null; current = Path.GetDirectoryName(current))
        {
            string[] files;
            try
            {
                files = Directory.GetFiles(current, "*.asmdef", SearchOption.TopDirectoryOnly);
            }
            catch
            {
                files = [];
            }

            if (files.Length == 0)
            {
                continue;
            }

            Array.Sort(files, StringComparer.OrdinalIgnoreCase);
            var asmdef = files[0];
            var name = Path.GetFileNameWithoutExtension(asmdef);
            try
            {
                using var document = JsonDocument.Parse(File.ReadAllText(asmdef));
                if (document.RootElement.TryGetProperty("name", out var value) &&
                    value.ValueKind == JsonValueKind.String &&
                    !string.IsNullOrWhiteSpace(value.GetString()))
                {
                    name = value.GetString()!;
                }
            }
            catch
            {
                // Fall back to the asmdef file name.
            }

            return new AsmdefInfo(current, name);
        }

        return null;
    }

    private static string FindUnityRoot(string file)
    {
        for (var current = Path.GetDirectoryName(file); current is not null; current = Path.GetDirectoryName(current))
        {
            var assets = Path.Combine(current, "Assets");
            if (!Directory.Exists(assets) || !IsAncestorOrSame(assets, file))
            {
                continue;
            }

            var looksLikeUnity = Directory.Exists(Path.Combine(current, "ProjectSettings")) ||
                                 Directory.GetFiles(current, "Assembly-CSharp*.csproj", SearchOption.TopDirectoryOnly).Length > 0;
            if (looksLikeUnity)
            {
                return current;
            }
        }

        return null;
    }

    private static string FindUnityDefault(string file, string unityRoot)
    {
        var relative = Path.GetRelativePath(Path.Combine(unityRoot, "Assets"), file);
        var segments = relative.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries);
        var editor = segments.Any(segment => string.Equals(segment, "Editor", StringComparison.OrdinalIgnoreCase));
        string[] names = editor
            ? ["Assembly-CSharp-Editor.csproj", "Assembly-CSharp.csproj", "Assembly-CSharp-Editor-firstpass.csproj", "Assembly-CSharp-firstpass.csproj"]
            : ["Assembly-CSharp.csproj", "Assembly-CSharp-Editor.csproj", "Assembly-CSharp-firstpass.csproj", "Assembly-CSharp-Editor-firstpass.csproj"];

        foreach (var name in names)
        {
            var candidate = Path.Combine(unityRoot, name);
            if (File.Exists(candidate))
            {
                return Path.GetFullPath(candidate);
            }
        }

        return null;
    }

    private string FindNearestProject(string file)
    {
        for (var current = Path.GetDirectoryName(file); current is not null; current = Path.GetDirectoryName(current))
        {
            string[] projects;
            try
            {
                projects = Directory.GetFiles(current, "*.csproj", SearchOption.TopDirectoryOnly);
            }
            catch
            {
                projects = [];
            }

            if (projects.Length == 0)
            {
                continue;
            }

            if (projects.Length == 1)
            {
                return Path.GetFullPath(projects[0]);
            }

            Array.Sort(projects, StringComparer.OrdinalIgnoreCase);
            var index = GetIndex(current, refresh: false);
            var candidates = projects
                .Select(project => index.ByPath.TryGetValue(Path.GetFullPath(project), out var candidate)
                    ? candidate
                    : new ProjectCandidate(Path.GetFullPath(project), current, Path.GetFileName(project), 0))
                .OrderByDescending(candidate => candidate.CompileCount)
                .ThenBy(candidate => candidate.Path, StringComparer.OrdinalIgnoreCase)
                .ToList();
            return candidates[0].Path;
        }

        return null;
    }

    private string FindExplicit(string file, string searchRoot)
    {
        var index = GetIndex(searchRoot, refresh: false);
        if (!index.ByCompile.TryGetValue(file, out var candidates))
        {
            if ((DateTime.UtcNow - index.BuiltAt).TotalSeconds > 2)
            {
                index = GetIndex(searchRoot, refresh: true);
                index.ByCompile.TryGetValue(file, out candidates);
            }
        }

        if (candidates is not { Count: > 0 })
        {
            return null;
        }

        return ChooseCandidate(candidates, file)?.Path;
    }

    private static ProjectCandidate ChooseCandidate(List<ProjectCandidate> candidates, string file)
    {
        return candidates
            .OrderBy(candidate => file is not null && IsAncestorOrSame(candidate.Directory, file) ? 0 : 1)
            .ThenBy(candidate => candidate.CompileCount)
            .ThenBy(candidate => candidate.Directory.Length)
            .ThenBy(candidate => candidate.Path, StringComparer.OrdinalIgnoreCase)
            .FirstOrDefault();
    }

    private ProjectIndex GetIndex(string root, bool refresh)
    {
        var key = Path.GetFullPath(root);
        if (!refresh && _indexes.TryGetValue(key, out var existing))
        {
            return existing;
        }

        var index = BuildIndex(key);
        _indexes[key] = index;
        return index;
    }

    private static ProjectIndex BuildIndex(string root)
    {
        var index = new ProjectIndex { BuiltAt = DateTime.UtcNow };
        var pending = new Stack<(string Directory, int Depth)>();
        pending.Push((root, 0));
        while (pending.Count > 0)
        {
            var (directory, depth) = pending.Pop();
            string[] projectFiles;
            try
            {
                projectFiles = Directory.GetFiles(directory, "*.csproj", SearchOption.TopDirectoryOnly);
            }
            catch
            {
                projectFiles = [];
            }

            foreach (var projectFile in projectFiles)
            {
                IndexProject(projectFile, index);
            }

            if (depth >= 8)
            {
                continue;
            }

            string[] children;
            try
            {
                children = Directory.GetDirectories(directory, "*", SearchOption.TopDirectoryOnly);
            }
            catch
            {
                children = [];
            }

            foreach (var child in children)
            {
                var name = Path.GetFileName(child);
                if (SkipDirectories.Contains(name) || name.StartsWith(".artifacts", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                try
                {
                    var attributes = File.GetAttributes(child);
                    if ((attributes & FileAttributes.ReparsePoint) != 0)
                    {
                        continue;
                    }
                }
                catch
                {
                    continue;
                }

                pending.Push((child, depth + 1));
            }
        }

        return index;
    }

    private static void IndexProject(string projectFile, ProjectIndex index)
    {
        var fullPath = Path.GetFullPath(projectFile);
        var directory = Path.GetDirectoryName(fullPath) ?? "";
        var candidate = new ProjectCandidate(fullPath, directory, Path.GetFileName(fullPath), 0);
        index.ByPath[fullPath] = candidate;
        index.ByName.TryAdd(candidate.Name, []);
        index.ByName[candidate.Name].Add(candidate);

        try
        {
            var document = XDocument.Load(fullPath, LoadOptions.None);
            var compiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var element in document.Descendants().Where(element => element.Name.LocalName == "Compile"))
            {
                var include = element.Attribute("Include")?.Value;
                if (string.IsNullOrWhiteSpace(include) || include.Contains('$') || include.Contains('*') || include.Contains('?'))
                {
                    continue;
                }

                foreach (var item in include.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    if (item.Contains('$') || item.Contains('*') || item.Contains('?'))
                    {
                        continue;
                    }

                    try
                    {
                        var compilePath = Path.GetFullPath(Path.Combine(directory, item.Replace('\\', Path.DirectorySeparatorChar)));
                        if (compiles.Add(compilePath))
                        {
                            index.ByCompile.TryAdd(compilePath, []);
                            index.ByCompile[compilePath].Add(candidate);
                        }
                    }
                    catch
                    {
                        // A malformed compile item cannot identify the target file.
                    }
                }
            }

            candidate.CompileCount = compiles.Count;
        }
        catch
        {
            // A broken csproj stays indexed by name and path but has no compile map.
        }
    }

    private static bool IsAncestorOrSame(string directory, string path)
    {
        var normalizedDirectory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        var normalizedPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        if (string.Equals(normalizedDirectory, normalizedPath, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return normalizedPath.StartsWith(normalizedDirectory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private sealed class ProjectIndex
    {
        public DateTime BuiltAt { get; init; }
        public Dictionary<string, List<ProjectCandidate>> ByCompile { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, List<ProjectCandidate>> ByName { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, ProjectCandidate> ByPath { get; } = new(StringComparer.OrdinalIgnoreCase);
    }

    private sealed class ProjectCandidate
    {
        public ProjectCandidate(string path, string directory, string name, int compileCount)
        {
            Path = path;
            Directory = directory;
            Name = name;
            CompileCount = compileCount;
        }

        public string Path { get; }
        public string Directory { get; }
        public string Name { get; }
        public int CompileCount { get; set; }
    }
}
