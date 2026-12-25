// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Diagnostics;
using System.Management.Automation;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>A command of a code repository (Get-PcRepositoryCommand): one line, to run in <see cref="Folder"/>.</summary>
public sealed record PcRepositoryCommand(string Group, string Title, string Command, string Folder);

/// <summary>
/// The key commands of a code repository or project (open in an editor, setup, build, run, test, Aspire, package.json
/// scripts, the README's), for Get-PcRepositoryCommand and the shipped Repository plugin's describer. Nothing is run
/// here. The commands come from the repository's files, so each is one line without control characters.
/// </summary>
public static partial class Repositories
{
    /// <summary>The groups, in the order they are shown.</summary>
    private static readonly string[] RepoGroups = ["Open", "Setup", "Build", "Run", "Aspire", "Test", "Infrastructure", "Scripts", "README"];

    private const int RepoFileLimit = 512 * 1024;
    private const int MaxScripts = 40;
    private const int MaxReadme = 30;
    private const int MaxCommandLength = 500;

    /// <summary>Folders that hold dependencies or output: no projects of the repository's own.</summary>
    private static readonly HashSet<string> RepoSkip = new(
        ["node_modules", "bin", "obj", "dist", "out", "target", "packages", "vendor", "artifacts", "build", "builddir", "venv", "env", "__pycache__", "third_party", "Pods"], StringComparer.OrdinalIgnoreCase);

    /// <summary>Names pnpm, yarn and bun take for their own commands: such a script needs `run`.</summary>
    private static readonly HashSet<string> ManagerCommands = new(
        ["add", "audit", "bin", "cache", "config", "create", "deploy", "dedupe", "dlx", "doctor", "env", "exec", "fetch", "help", "import", "info", "init",
         "install", "licenses", "link", "list", "login", "ls", "outdated", "pack", "patch", "prune", "publish", "rebuild", "remove", "root", "run", "server",
         "setup", "store", "unlink", "update", "up", "upgrade", "version", "why", "ci", "clean", "search", "build", "x"], StringComparer.Ordinal);

    /// <summary>What a repository or project folder holds at its top (names and wildcards): the plugin's -Contains (a test compares them).</summary>
    public static string[] Markers => [".git", .. RepoReader.Markers, .. RepoReader.ProjectFiles, "*.tf", "*.tofu"];

    /// <summary>The commands of a folder on disk by group, and its languages and tools.</summary>
    internal static (List<PcRepositoryCommand> Commands, List<string> Technologies) Read(DirectoryInfo di)
    {
        var r = new RepoReader(di);
        r.Read();
        return (RepoGroups.SelectMany(g => r.Commands.Where(c => c.Group == g)).ToList(), r.Technologies);
    }

    /// <summary>The commands as Markdown: per group a `run` fence, each command under its title as a comment.</summary>
    internal static string RunMarkdown(IReadOnlyCollection<PcRepositoryCommand> commands)
    {
        var sb = new StringBuilder();
        foreach (var name in RepoGroups)
        {
            var body = string.Join("\n", commands.Where(c => c.Group == name).Select(c => $"# {c.Title}\n{c.Command}"));
            if (body.Length == 0) continue;
            // Longer than any run inside: a command cannot close the fence.
            var fence = new string('`', Math.Max(3, Describe.LongestRun(body, '`') + 1));
            sb.Append($"**{name}**\n\n{fence}run\n{body}\n{fence}\n\n");
        }
        return sb.ToString();
    }

    /// <summary>
    /// Reads one repository. The tools' methods work on the current place (<c>_here</c>): the repository's folder, then
    /// the folders below that hold a project of a tool no folder above them has (a repository with web\ and api\).
    /// </summary>
    private sealed partial class RepoReader
    {
        private readonly DirectoryInfo _root;
        private readonly HashSet<string> _seen = new(StringComparer.Ordinal);
        /// <summary>The folders read, the repository's first (breadth first), with their depth and files.</summary>
        private readonly List<(DirectoryInfo Dir, int Depth, FileInfo[] Files)> _folders = [];
        /// <summary>Where each tool was found: its projects below belong to that one (workspace members, modules).</summary>
        private readonly List<(string Tool, string Dir)> _tools = [];
        private DirectoryInfo _here;
        private FileInfo[] _top;
        private bool _java, _android, _cmake;
        public readonly List<PcRepositoryCommand> Commands = [];
        public readonly List<string> Technologies = [];

        public RepoReader(DirectoryInfo di)
        {
            _root = _here = di;
            _top = di.GetFiles();
        }

        internal static readonly string[] Markers =
        [
            "package.json", "deno.json", "deno.jsonc", "Cargo.toml", "go.mod", "go.work", "pyproject.toml", "setup.py", "requirements.txt", "Pipfile", "environment.yml",
            "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "build.xml", ".classpath",
            "CMakeLists.txt", "meson.build", "Makefile", "composer.json", "Gemfile", "pubspec.yaml",
            "Dockerfile", "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "terragrunt.hcl", "terragrunt.stack.hcl", "root.hcl",
        ];

        internal static readonly string[] ProjectFiles = ["*.sln", "*.slnx", "*.csproj", "*.fsproj", "*.vbproj", "*.vcxproj"];

        private static bool HasMarker(FileInfo[] files) => files.Any(f => Markers.Contains(f.Name, StringComparer.OrdinalIgnoreCase) || IsTerraform(f));

        public void Read()
        {
            Walk();
            var projects = _folders.SelectMany(x => Matching(x.Files, [.. ProjectFiles, "apphost.cs"])).Take(200).ToList();
            if (Has(".gitmodules")) Add("Setup", "Get the submodules", "git submodule update --init --recursive", ".gitmodules");
            Scripts();
            Tools();
            DotNet(projects);
            foreach (var (dir, _, files) in _folders.Where(x => x.Depth is 1 or 2 && HasMarker(x.Files)).Take(20))
            {
                (_here, _top) = (dir, files);
                Tools();
            }
            (_here, _top) = (_root, _folders[0].Files);
            Open(projects);
            Readme();
        }

        private void Tools()
        {
            Node();
            Deno();
            Python();
            Go();
            Rust();
            Maven();
            Gradle();
            OtherJava();
            Cpp();
            OtherLanguages();
            Docker();
            Infrastructure();
        }

        /// <summary>The folders up to three down: bounded, no links, no dependencies or output.</summary>
        private void Walk()
        {
            var clock = Stopwatch.StartNew();
            var queue = new Queue<(DirectoryInfo Dir, int Depth)>();
            queue.Enqueue((_root, 0));
            while (queue.Count > 0 && _folders.Count < 5000 && (_folders.Count == 0 || clock.ElapsedMilliseconds < 2000))
            {
                var (dir, depth) = queue.Dequeue();
                try
                {
                    _folders.Add((dir, depth, depth == 0 ? _top : dir.GetFiles()));
                    if (depth == 3) continue;
                    foreach (var sub in dir.GetDirectories().OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase))
                    {
                        if (!sub.Name.StartsWith('.') && !RepoSkip.Contains(sub.Name) && !CloudFiles.IsLink(sub)) queue.Enqueue((sub, depth + 1));
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
        }

        /// <summary>Whether the current place is this tool's own project, not a part of one above it; notes the technology.</summary>
        private bool Tool(string tool, string technology)
        {
            var dir = _here.FullName.TrimEnd('\\') + "\\";
            if (_tools.Any(t => t.Tool == tool && dir.StartsWith(t.Dir, StringComparison.OrdinalIgnoreCase))) return false;
            _tools.Add((tool, dir));
            Technology(technology);
            return true;
        }

        private void Technology(string name)
        {
            if (!Technologies.Contains(name)) Technologies.Add(name);
        }

        private bool Has(string name) => _top.Any(x => x.Name.Equals(name, StringComparison.OrdinalIgnoreCase));

        private bool HasFolder(string name) => Directory.Exists(Path.Combine(_here.FullName, name));

        private IEnumerable<FileInfo> Top(params string[] patterns) => Matching(_top, patterns);

        /// <summary>The text of a file of the current place; '' without it.</summary>
        private string Read(string name) => _top.FirstOrDefault(x => x.Name.Equals(name, StringComparison.OrdinalIgnoreCase)) is { } f ? Text(f) ?? "" : "";

        /// <summary>The folders read from the current place down.</summary>
        private IEnumerable<(DirectoryInfo Dir, FileInfo[] Files)> Below()
        {
            var dir = _here.FullName.TrimEnd('\\') + "\\";
            return _folders.Where(x => (x.Dir.FullName.TrimEnd('\\') + "\\").StartsWith(dir, StringComparison.OrdinalIgnoreCase)).Select(x => (x.Dir, x.Files));
        }

        private static IEnumerable<FileInfo> Matching(IEnumerable<FileInfo> files, params string[] patterns) =>
            files.Where(x => patterns.Any(p => System.IO.Enumeration.FileSystemName.MatchesSimpleExpression(p, x.Name)))
                .OrderBy(x => x.FullName, StringComparer.OrdinalIgnoreCase);

        /// <summary>Command-line tools whose absence is worth a word next to their commands.</summary>
        private static readonly HashSet<string> KnownTools = new(
            ["git", "node", "npm", "pnpm", "yarn", "bun", "deno", "dotnet", "aspire", "msbuild", "python", "uv", "poetry", "pipenv", "conda", "tox", "nox", "go", "cargo", "mvn", "gradle",
             "ant", "cmake", "ctest", "vcpkg", "conan", "meson", "make", "docker", "composer", "php", "bundle", "flutter", "dart", "terraform", "tofu", "terragrunt"], StringComparer.Ordinal);

        /// <summary>Adds a command once; one that is not a single plain line is left out. In a folder below: it goes there first.</summary>
        private void Add(string group, string title, string command, string source = "")
        {
            command = command.Trim();
            var tool = command.Split(' ')[0];
            if (source.Length > 0 && source != title) title += $" ({source})";
            if (group != "README" && KnownTools.Contains(tool) && !OnPath(tool)) title += $" · {tool} is not on PATH";
            if (_here != _root)
            {
                var sub = Path.GetRelativePath(_root.FullName, _here.FullName);
                title = $"{sub}: {title}";
                command = $"Set-Location {Arg(sub)}; {command}";
            }
            // A line starting with # is a title in the fence.
            if (command.Length is 0 or > MaxCommandLength || command[0] == '#' || command.Any(IsUnsafe)) return;
            if (_seen.Add(command)) Commands.Add(new(group, Describe.OneLine(new string(title.Where(c => c is '\r' or '\n' || !IsUnsafe(c)).ToArray())), command, _root.FullName));
        }

        /// <summary>Control characters (they would act as keys in the terminal) and invisible format characters (they could hide text).</summary>
        private static bool IsUnsafe(char c) =>
            char.IsControl(c) || char.GetUnicodeCategory(c) is System.Globalization.UnicodeCategory.Format
                or System.Globalization.UnicodeCategory.LineSeparator or System.Globalization.UnicodeCategory.ParagraphSeparator;

        /// <summary>A file's text; null when it is too large, unreadable or not on the device.</summary>
        private static string? Text(FileInfo file)
        {
            try { return file.Length > RepoFileLimit || CloudFiles.NeedsDownload((int)file.Attributes) ? null : File.ReadAllText(file.FullName); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
        }

        private string Rel(FileSystemInfo file) => Path.GetRelativePath(_here.FullName, file.FullName);

        /// <summary>An argument: as it is when plain, else quoted.</summary>
        private static string Arg(string s) => PlainArg().IsMatch(s) ? s : Engine.Quote(s);

        [GeneratedRegex(@"^[A-Za-z0-9_.\\/:][A-Za-z0-9_.\\/:-]*\z", RegexOptions.CultureInvariant)]
        private static partial Regex PlainArg();

        private static bool IsSolution(FileInfo x) => x.Extension.Equals(".sln", StringComparison.OrdinalIgnoreCase) || x.Extension.Equals(".slnx", StringComparison.OrdinalIgnoreCase);

        // ---------------------------------------------------------------- open

        private void Open(List<FileInfo> projects)
        {
            var solutions = projects.Where(IsSolution).ToList();
            foreach (var s in solutions.Take(5))
                Add("Open", $"Open {s.Name} in Visual Studio", $"Invoke-Item -LiteralPath {Engine.Quote(s.FullName)}", Rel(s));
            if (solutions.Count == 0 && _cmake && Editor(["devenv.exe"], VisualStudio(@"Common7\IDE\devenv.exe")) is { } vs) Add("Open", "Open the folder in Visual Studio", vs(_root.FullName));
            if (Editor(["code.cmd", "code-insiders.cmd"], Installed(@"Microsoft VS Code\Code.exe")) is { } code)
            {
                Add("Open", "Open the folder in VS Code", code(_root.FullName));
                foreach (var w in Top("*.code-workspace").Take(3)) Add("Open", $"Open {w.Name} in VS Code", code(w.FullName));
            }
            if (_android && Editor(["studio64.exe", "studio.cmd"], Installed(@"Android\Android Studio*\bin\studio64.exe", @"Android Studio*\bin\studio64.exe")) is { } studio)
                Add("Open", "Open in Android Studio", studio(PlaceOf("gradle")));
            if (projects.Any(x => x.Extension.ToLowerInvariant() is ".csproj" or ".fsproj" or ".vbproj")
                && Editor(["rider64.exe", "rider.cmd"], Installed(@"JetBrains\JetBrains Rider*\bin\rider64.exe", @"Rider*\bin\rider64.exe", @"JetBrains Rider*\bin\rider64.exe")) is { } rider)
                Add("Open", "Open in Rider", rider(solutions.FirstOrDefault()?.FullName ?? _root.FullName));
            if (_tools.Any(t => t.Tool == "python") && Editor(["pycharm64.exe", "pycharm.cmd"], Installed(@"JetBrains\PyCharm*\bin\pycharm64.exe", @"PyCharm*\bin\pycharm64.exe")) is { } pycharm)
                Add("Open", "Open in PyCharm", pycharm(PlaceOf("python")));
            if (!_java) return;
            var java = PlaceOf("maven", "gradle", "java");
            if (Editor(["idea64.exe", "idea.cmd"], Installed(@"JetBrains\IntelliJ IDEA*\bin\idea64.exe", @"IntelliJ IDEA*\bin\idea64.exe")) is { } idea) Add("Open", "Open in IntelliJ IDEA", idea(java));
            // Eclipse's launcher opens files, not folders.
            var eclipse = Installed(@"Eclipse*\eclipse.exe").Concat(Find(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), @"eclipse\*\eclipse\eclipse.exe")).FirstOrDefault();
            var start = OnPath("eclipse") ? "Start-Process eclipse" : eclipse is null ? null : $"Start-Process {Engine.Quote(eclipse)}";
            if (!_android && start is not null) Add("Open", "Start Eclipse, then File > Open Projects from File System", start);
        }

        /// <summary>The folder a tool was found in first, else the repository's.</summary>
        private string PlaceOf(params string[] tools) => _tools.Where(t => tools.Contains(t.Tool)).Select(t => Path.TrimEndingDirectorySeparator(t.Dir)).FirstOrDefault() ?? _root.FullName;

        /// <summary>
        /// How an editor opens a path: by its launcher's name when that is on PATH, else its program where it is
        /// installed; null without either.
        /// </summary>
        private static Func<string, string>? Editor(string[] launchers, IEnumerable<string> installed)
        {
            foreach (var l in launchers)
            {
                if (!OnPath(l)) continue;
                var name = Path.GetFileNameWithoutExtension(l);
                return l.EndsWith(".cmd", StringComparison.Ordinal) ? p => $"{name} {Engine.Quote(p)}" : p => Start(name, p);
            }
            return installed.FirstOrDefault() is { } exe ? p => Start(Engine.Quote(exe), p) : null;
            // Start-Process joins its arguments unquoted: the path brings its own quotes (a trailing \ doubled).
            static string Start(string program, string p) => $"Start-Process {program} -ArgumentList {Engine.Quote($"\"{(p.EndsWith('\\') ? p + "\\" : p)}\"")}";
        }

        /// <summary>Programs by path (wildcards per folder) under Program Files and the user's Programs.</summary>
        private static IEnumerable<string> Installed(params string[] patterns)
        {
            string[] roots =
            [
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs"),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            ];
            return roots.SelectMany(r => patterns.SelectMany(p => Find(r, p)));
        }

        private static IEnumerable<string> Find(string root, string pattern)
        {
            var parts = pattern.Split('\\');
            IEnumerable<string> dirs = [root];
            foreach (var part in parts[..^1])
                dirs = part.Contains('*') ? dirs.SelectMany(d => Folders(d, part)).ToList() : dirs.Select(d => Path.Combine(d, part));
            return dirs.Select(d => Path.Combine(d, parts[^1])).Where(File.Exists);
        }

        private static string[] Folders(string dir, string pattern)
        {
            try { return Directory.Exists(dir) ? Directory.GetDirectories(dir, pattern).OrderDescending(StringComparer.OrdinalIgnoreCase).ToArray() : []; }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return []; }
        }

        /// <summary>A program of Visual Studio or its Build Tools, the newest first (folders 18, 2022, 2019…).</summary>
        private static IEnumerable<string> VisualStudio(string program) =>
            new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 }
                .SelectMany(r => Folders(Path.Combine(Environment.GetFolderPath(r), "Microsoft Visual Studio"), "*"))
                .Select(d => (Dir: d, Version: Path.GetFileName(d) switch { "2022" => 17, "2019" => 16, "2017" => 15, var n => int.TryParse(n, out var v) && v < 100 ? v : 0 }))
                .Where(x => x.Version > 0).OrderByDescending(x => x.Version)
                .SelectMany(x => Find(x.Dir, "*\\" + program));

        /// <summary>Whether a program is on PATH; a name without extension: as .exe, .cmd, .bat or .ps1.</summary>
        private static bool OnPath(string name)
        {
            string[] files = Path.HasExtension(name) ? [name] : [name + ".exe", name + ".cmd", name + ".bat", name + ".ps1"];
            return (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Select(d => d.Trim('"'))
                .Any(d => Path.IsPathFullyQualified(d) && files.Any(f => File.Exists(Path.Combine(d, f))));
        }

        // ---------------------------------------------------------------- script files

        private static readonly (string Group, string[] Names)[] ScriptNames =
        [
            ("Setup", ["setup", "install", "bootstrap", "init", "restore", "configure"]),
            ("Build", ["build", "make", "compile"]),
            ("Run", ["run", "start", "dev"]),
            ("Test", ["test", "tests"]),
        ];

        /// <summary>setup.ps1, build.cmd… at the top, in scripts or eng.</summary>
        private void Scripts()
        {
            var files = new List<FileInfo>(_top);
            foreach (var sub in new[] { "scripts", "eng" })
            {
                try { files.AddRange(new DirectoryInfo(Path.Combine(_here.FullName, sub)).GetFiles()); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
            foreach (var x in files.Where(x => x.Extension.ToLowerInvariant() is ".ps1" or ".cmd" or ".bat"))
            {
                var name = Path.GetFileNameWithoutExtension(x.Name);
                var group = ScriptNames.FirstOrDefault(g => g.Names.Contains(name, StringComparer.OrdinalIgnoreCase)).Group;
                if (group is null) continue;
                var path = ".\\" + Rel(x);
                var arg = Arg(path);
                Add(group, x.Name, arg == path ? path : "& " + arg, Rel(x));
            }
        }

        // ---------------------------------------------------------------- Node.js, Deno

        private void Node()
        {
            if (!Has("package.json")) return;
            try
            {
                using var doc = JsonDocument.Parse(Read("package.json"), LooseJson);
                if (doc.RootElement.ValueKind != JsonValueKind.Object) return;
                var pm = PackageManager(doc.RootElement);
                if (!Tool("node", $"{(Has("tsconfig.json") ? "TypeScript, " : "")}Node.js ({pm})")) return;
                Add("Setup", "Install the dependencies", $"{pm} install", "package.json");
                Tasks(doc.RootElement, "scripts", n => ScriptCommand(pm, n));
            }
            catch (JsonException) { }
        }

        private void Deno()
        {
            var file = Has("deno.json") ? "deno.json" : "deno.jsonc";
            if (!Has(file) || !Tool("deno", "Deno")) return;
            Add("Setup", "Install the dependencies", "deno install", file);
            Add("Test", "Test", "deno test", file);
            try
            {
                using var doc = JsonDocument.Parse(Read(file), LooseJson);
                if (doc.RootElement.ValueKind == JsonValueKind.Object) Tasks(doc.RootElement, "tasks", n => $"deno task {Arg(n)}");
            }
            catch (JsonException) { }
        }

        private static readonly JsonDocumentOptions LooseJson = new() { AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip };

        private void Tasks(JsonElement root, string property, Func<string, string> command)
        {
            if (!root.TryGetProperty(property, out var tasks) || tasks.ValueKind != JsonValueKind.Object) return;
            var all = tasks.EnumerateObject().Where(s => s.Value.ValueKind == JsonValueKind.String).ToList();
            var names = all.Select(s => s.Name).ToHashSet(StringComparer.Ordinal);
            foreach (var s in all.Where(s => !IsHook(s.Name, names)).Take(MaxScripts)) Add(ScriptGroup(s.Name), $"{s.Name}: {s.Value.GetString()}", command(s.Name));
        }

        /// <summary>The packageManager field, else the lock file here or above (a workspace's package) up to the repository's root; npm without one.</summary>
        private string PackageManager(JsonElement root)
        {
            if (root.TryGetProperty("packageManager", out var p) && p.ValueKind == JsonValueKind.String
                && p.GetString()!.Split('@')[0] is "pnpm" or "npm" or "yarn" or "bun") return p.GetString()!.Split('@')[0];
            for (var d = _here; d is not null; d = d.Parent)
            {
                bool In(string name) => File.Exists(Path.Combine(d.FullName, name));
                if (In("pnpm-lock.yaml") || In("pnpm-workspace.yaml")) return "pnpm";
                if (In("yarn.lock")) return "yarn";
                if (In("bun.lock") || In("bun.lockb")) return "bun";
                if (In("package-lock.json") || Path.Exists(Path.Combine(d.FullName, ".git"))) break;
            }
            return "npm";
        }

        /// <summary>preX and postX of a script X, and npm's own hooks: they run by themselves.</summary>
        private static bool IsHook(string name, HashSet<string> names) =>
            name is "preinstall" or "postinstall" or "prepublishOnly" or "prepack" or "postpack" or "prepare"
            || (name.StartsWith("pre", StringComparison.Ordinal) && names.Contains(name[3..]))
            || (name.StartsWith("post", StringComparison.Ordinal) && names.Contains(name[4..]));

        private static string ScriptCommand(string pm, string name)
        {
            var arg = Arg(name);
            return pm switch
            {
                "npm" => name is "test" or "start" ? $"npm {name}" : $"npm run {arg}",
                "bun" => $"bun run {arg}",
                "pnpm" when name == "build" => "pnpm build",
                _ => arg != name || ManagerCommands.Contains(name) ? $"{pm} run {arg}" : $"{pm} {arg}",
            };
        }

        private static string ScriptGroup(string name) => name.Split(':', '-', '.')[0].ToLowerInvariant() switch
        {
            "build" or "compile" or "bundle" or "dist" or "pack" => "Build",
            "dev" or "start" or "serve" or "preview" or "watch" => "Run",
            "test" or "tests" or "e2e" or "lint" or "typecheck" or "check" or "coverage" => "Test",
            "setup" or "bootstrap" => "Setup",
            _ => "Scripts",
        };

        // ---------------------------------------------------------------- .NET, Aspire, Visual C++

        private void DotNet(List<FileInfo> projects)
        {
            var solutions = projects.Where(IsSolution).Select(x => (File: x, Text: Text(x) ?? "")).ToList();
            var code = projects.Where(x => !IsSolution(x)).Select(x => (File: x, Text: Text(x) ?? "")).ToList();
            // An apphost.cs that is none is no .NET project.
            code.RemoveAll(x => IsExt(x.File, ".cs") && !IsAppHost(x.Text));
            if (solutions.Count == 0 && code.Count == 0) return;
            var languages = new[] { (".csproj", "C#"), (".fsproj", "F#"), (".vbproj", "Visual Basic") }.Where(l => code.Any(x => IsExt(x.File, l.Item1))).Select(l => l.Item2).ToList();
            if (code.Any(x => IsExt(x.File, ".vcxproj"))) Technology("C++ (Visual Studio)");
            if (languages.Count > 0 || code.Any(x => IsAppHost(x.Text)))
                Technology(".NET" + (languages.Count > 0 ? $" ({string.Join(", ", languages)})" : "") + (code.Any(x => IsAppHost(x.Text)) ? " with Aspire" : ""));

            foreach (var (file, _) in code.Where(x => IsAppHost(x.Text)).Take(5))
            {
                var path = Arg(Rel(file));
                Add("Aspire", $"Start {Path.GetFileNameWithoutExtension(file.Name)}", $"aspire run --apphost {path}", Rel(file));
                Add("Aspire", "Start it in the background", $"aspire start --apphost {path}", Rel(file));
                Add("Aspire", "Start it without the Aspire CLI", IsExt(file, ".cs") ? $"dotnet run {path}" : $"dotnet run --project {path}", Rel(file));
            }
            if (File.Exists(Path.Combine(_here.FullName, ".config", "dotnet-tools.json")) || Has("dotnet-tools.json"))
                Add("Setup", "Restore the .NET tools", "dotnet tool restore", "dotnet-tools.json");
            var targets = solutions.Count > 0 ? solutions : code.Where(x => x.File.DirectoryName == _here.FullName && !IsExt(x.File, ".cs"));
            foreach (var (t, text) in targets.Take(3))
            {
                var path = Arg(Rel(t));
                // What the dotnet command cannot build: Visual C++ and projects without an SDK (.NET Framework).
                if (NeedsMsBuild(t.Name + "\n" + text) || (!IsSolution(t) && IsOldStyle(t, text)))
                {
                    Add("Build", $"Build {t.Name}", $"{MsBuild()} {path} -m -restore -p:RestorePackagesConfig=true", Rel(t));
                    continue;
                }
                Add("Setup", $"Restore {t.Name}", $"dotnet restore {path}", Rel(t));
                Add("Build", $"Build {t.Name}", $"dotnet build {path}", Rel(t));
                if (code.Any(x => IsTest(x.Text))) Add("Test", $"Test {t.Name}", $"dotnet test {path}", Rel(t));
            }
            foreach (var (file, _) in code.Where(x => IsProgram(x.Text) && !IsAppHost(x.Text) && !IsTest(x.Text) && !IsExt(x.File, ".vcxproj") && !IsOldStyle(x.File, x.Text)).Take(5))
                Add("Run", $"Run {Path.GetFileNameWithoutExtension(file.Name)}", $"dotnet run --project {Arg(Rel(file))}", Rel(file));

            bool NeedsMsBuild(string text) => text.Contains(".vcxproj", StringComparison.OrdinalIgnoreCase)
                || code.Any(x => IsOldStyle(x.File, x.Text) && Regex.IsMatch(text, $@"[\\/""]{Regex.Escape(x.File.Name)}""", RegexOptions.IgnoreCase));
        }

        private static bool IsExt(FileInfo file, string ext) => file.Extension.Equals(ext, StringComparison.OrdinalIgnoreCase);

        /// <summary>A .NET project file without an SDK: .NET Framework, for MSBuild of Visual Studio.</summary>
        private static bool IsOldStyle(FileInfo file, string text) =>
            text.Length > 0 && !IsExt(file, ".cs") && !IsExt(file, ".vcxproj") && !Regex.IsMatch(text, @"\bSdk\s*=|<Sdk\s", RegexOptions.IgnoreCase);

        private static string MsBuild() =>
            OnPath("msbuild") || VisualStudio(@"MSBuild\Current\Bin\MSBuild.exe").FirstOrDefault() is not { } exe ? "msbuild" : $"& {Engine.Quote(exe)}";

        /// <summary>An Aspire AppHost: the SDK (attribute, element or a file-based app's directive) or the property.</summary>
        private static bool IsAppHost(string text) =>
            Regex.IsMatch(text, @"(?:Sdk|Name)\s*=\s*""Aspire\.AppHost\.Sdk|<IsAspireHost>\s*true|^#:sdk\s+Aspire\.AppHost\.Sdk", RegexOptions.IgnoreCase | RegexOptions.Multiline);

        private static bool IsTest(string text) =>
            text.Contains("Microsoft.NET.Test.Sdk", StringComparison.OrdinalIgnoreCase) || text.Contains("MSTest.Sdk", StringComparison.OrdinalIgnoreCase)
            || Regex.IsMatch(text, @"<IsTestProject>\s*true", RegexOptions.IgnoreCase);

        private static bool IsProgram(string text) =>
            Regex.IsMatch(text, @"<OutputType>\s*(?:Win)?Exe\s*<|Sdk\s*=\s*""Microsoft\.NET\.Sdk\.(?:Web|Worker|BlazorWebAssembly)""", RegexOptions.IgnoreCase);

        // ---------------------------------------------------------------- Python

        private void Python()
        {
            if (!(Has("pyproject.toml") || Has("setup.py") || Has("requirements.txt") || Has("Pipfile") || Has("environment.yml")) || !Tool("python", "Python")) return;
            var project = Read("pyproject.toml");
            string run, py, build;
            if (Has("uv.lock") || project.Contains("[tool.uv", StringComparison.Ordinal))
            {
                (run, py, build) = ("uv run ", "uv run python", "uv build");
                Add("Setup", "Install the dependencies", "uv sync", "uv");
            }
            else if (Has("poetry.lock") || project.Contains("[tool.poetry", StringComparison.Ordinal))
            {
                (run, py, build) = ("poetry run ", "poetry run python", "poetry build");
                Add("Setup", "Install the dependencies", "poetry install", "Poetry");
            }
            else if (Has("Pipfile"))
            {
                (run, py, build) = ("pipenv run ", "pipenv run python", "pipenv run python -m build");
                Add("Setup", "Install the dependencies", "pipenv install --dev", "Pipfile");
            }
            else
            {
                (run, py, build) = ("python -m ", "python", "python -m build");
                if (Has("environment.yml")) Add("Setup", "Create the Conda environment", "conda env create -f environment.yml", "environment.yml");
                else
                {
                    Add("Setup", "Create a virtual environment", "python -m venv .venv");
                    Add("Setup", "Activate the virtual environment", ".\\.venv\\Scripts\\Activate.ps1");
                }
                if (Has("requirements.txt")) Add("Setup", "Install the dependencies", "python -m pip install -r requirements.txt", "requirements.txt");
                if (Has("setup.py") || project.Contains("[project]", StringComparison.Ordinal) || project.Contains("[build-system]", StringComparison.Ordinal))
                    Add("Setup", "Install the project", "python -m pip install -e .", Has("pyproject.toml") ? "pyproject.toml" : "setup.py");
            }
            if (project.Contains("[build-system]", StringComparison.Ordinal)) Add("Build", "Build the package", build, "pyproject.toml");
            if (Has("manage.py"))
            {
                Add("Setup", "Migrate the database (Django)", py + " manage.py migrate", "manage.py");
                Add("Run", "Start the server (Django)", py + " manage.py runserver", "manage.py");
            }
            foreach (var x in new[] { "main.py", "app.py" }.Where(Has)) Add("Run", "Run " + x, $"{py} {x}");
            var needs = project + Read("requirements.txt") + Read("requirements-dev.txt") + Read("Pipfile") + Read("tox.ini") + Read("setup.cfg") + Read("environment.yml");
            if (Has("pytest.ini") || Has("conftest.py") || needs.Contains("pytest", StringComparison.OrdinalIgnoreCase)) Add("Test", "Test", run + "pytest", "pytest");
            else if (HasFolder("tests") || HasFolder("test") || Top("test_*.py").Any()) Add("Test", "Test", py + " -m unittest", "unittest");
            if (needs.Contains("ruff", StringComparison.Ordinal)) Add("Test", "Lint", run + "ruff check", "Ruff");
            if (Has("tox.ini")) Add("Test", "Test every environment", "tox", "tox.ini");
            if (Has("noxfile.py")) Add("Test", "Run the sessions", "nox", "noxfile.py");
        }

        // ---------------------------------------------------------------- Go, Rust

        private void Go()
        {
            if (Has("go.work"))
            {
                Technology("Go");
                Add("Setup", "Sync the workspace", "go work sync", "go.work");
            }
            if (!Has("go.mod") || !Tool("go", "Go")) return;
            Add("Setup", "Download the modules", "go mod download", "go.mod");
            Add("Build", "Build", "go build ./...", "go.mod");
            if (Has("main.go")) Add("Run", "Run", "go run .", "main.go");
            foreach (var (dir, _) in Below().Where(x => x.Dir.Parent?.FullName == Path.Combine(_here.FullName, "cmd") && Matching(x.Files, "*.go").Any()).Take(5))
                Add("Run", $"Run {dir.Name}", $"go run {Arg("./cmd/" + dir.Name)}", $"cmd\\{dir.Name}");
            Add("Test", "Test", "go test ./...", "go.mod");
            Add("Test", "Vet", "go vet ./...", "go.mod");
        }

        private void Rust()
        {
            if (!Has("Cargo.toml") || !Tool("rust", "Rust")) return;
            Add("Build", "Build", "cargo build", "Cargo.toml");
            Add("Build", "Build optimized", "cargo build --release", "Cargo.toml");
            Add("Test", "Test", "cargo test", "Cargo.toml");
            Add("Test", "Lint", "cargo clippy --all-targets", "Cargo.toml");
            foreach (var (dir, files) in Below().Where(x => File.Exists(Path.Combine(x.Dir.FullName, "src", "main.rs"))).Take(5))
            {
                if (dir.FullName == _here.FullName) Add("Run", "Run", "cargo run", "src\\main.rs");
                else if (Matching(files, "Cargo.toml").FirstOrDefault() is { } toml
                    && Regex.Match(Text(toml) ?? "", @"^\[package\][^\[]*?^name\s*=\s*""([^""]+)""", RegexOptions.Multiline) is { Success: true } m)
                    Add("Run", $"Run {m.Groups[1].Value}", $"cargo run -p {Arg(m.Groups[1].Value)}", Rel(dir));
            }
        }

        // ---------------------------------------------------------------- Java, Kotlin, Android

        private void Maven()
        {
            if (!Has("pom.xml")) return;
            var pom = Read("pom.xml");
            if (!Tool("maven", $"{(pom.Contains("kotlin-maven-plugin", StringComparison.Ordinal) ? "Kotlin" : "Java")} (Maven)")) return;
            _java = true;
            var mvn = Has("mvnw.cmd") ? ".\\mvnw.cmd" : "mvn";
            Add("Build", "Build", mvn + " package", "pom.xml");
            Add("Build", "Clean, build and install", mvn + " clean install", "pom.xml");
            Add("Test", "Test", mvn + " test", "pom.xml");
            if (pom.Contains("spring-boot-maven-plugin", StringComparison.Ordinal)) Add("Run", "Run (Spring Boot)", mvn + " spring-boot:run", "pom.xml");
            if (pom.Contains("quarkus-maven-plugin", StringComparison.Ordinal)) Add("Run", "Run (Quarkus)", mvn + " quarkus:dev", "pom.xml");
        }

        private void Gradle()
        {
            var file = new[] { "build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle" }.FirstOrDefault(Has);
            if (file is null || _tools.Any(t => t.Tool == "gradle" && _here.FullName.StartsWith(t.Dir, StringComparison.OrdinalIgnoreCase))) return;
            // The modules' build files and the version catalog name the plugins.
            var text = string.Join("\n", Below().SelectMany(x => Matching(x.Files, "build.gradle", "build.gradle.kts", "*.versions.toml")).Take(30).Select(x => Text(x) ?? ""));
            _java = true;
            var android = Regex.IsMatch(text, @"com\.android\.(?:application|library)");
            var kotlin = Regex.IsMatch(text, @"org\.jetbrains\.kotlin|\bkotlin\s*\(\s*""|kotlin-(?:gradle-plugin|android)");
            Tool("gradle", android ? $"Android{(kotlin ? ", Kotlin" : "")} (Gradle)" : $"{(kotlin ? "Kotlin" : "Java")} (Gradle)");
            var gradle = Has("gradlew.bat") ? ".\\gradlew.bat" : "gradle";
            if (android)
            {
                _android = true;
                Add("Build", "Build the debug APK", gradle + " assembleDebug", file);
                Add("Build", "Build the release", gradle + " assembleRelease", file);
                Add("Run", "Install on the connected device or emulator", gradle + " installDebug", file);
                Add("Test", "Unit tests", gradle + " test", file);
                Add("Test", "Tests on the connected device or emulator", gradle + " connectedAndroidTest", file);
                Add("Test", "Lint", gradle + " lint", file);
                return;
            }
            Add("Build", "Build", gradle + " build", file);
            Add("Test", "Test", gradle + " test", file);
            if (text.Contains("org.springframework.boot", StringComparison.Ordinal)) Add("Run", "Run (Spring Boot)", gradle + " bootRun", file);
            else if (Regex.IsMatch(text, @"^\s*(?:id\s*\(?\s*[""']application[""']|`?application`?\s*$)|io\.ktor\.plugin|apply plugin:\s*'application'", RegexOptions.Multiline)) Add("Run", "Run", gradle + " run", file);
        }

        private void OtherJava()
        {
            if (Has("build.xml") && Tool("ant", "Java (Ant)"))
            {
                _java = true;
                Add("Build", "Build", "ant", "build.xml");
            }
            if (Has(".classpath") && !_java && Tool("java", "Java (Eclipse)")) _java = true;
        }

        // ---------------------------------------------------------------- C and C++

        private void Cpp()
        {
            if (Has("vcpkg.json")) Add("Setup", "Install the libraries", "vcpkg install", "vcpkg.json");
            foreach (var conan in new[] { "conanfile.py", "conanfile.txt" }.Where(Has).Take(1)) Add("Setup", "Install the libraries", "conan install . --build=missing", conan);
            if (Has("CMakeLists.txt") && Tool("cmake", "C/C++ (CMake)"))
            {
                _cmake = true;
                if (!Presets())
                {
                    Add("Setup", "Configure", "cmake -S . -B build", "CMakeLists.txt");
                    Add("Build", "Build", "cmake --build build", "CMakeLists.txt");
                    if (Regex.IsMatch(Read("CMakeLists.txt"), @"\benable_testing\s*\(|\binclude\s*\(\s*CTest\b", RegexOptions.IgnoreCase))
                        Add("Test", "Test", "ctest --test-dir build -C Debug --output-on-failure", "CMakeLists.txt");
                }
            }
            if (Has("meson.build") && Tool("meson", "C/C++ (Meson)"))
            {
                Add("Setup", "Configure", "meson setup builddir", "meson.build");
                Add("Build", "Build", "meson compile -C builddir", "meson.build");
                Add("Test", "Test", "meson test -C builddir", "meson.build");
            }
        }

        /// <summary>The visible presets of CMakePresets.json; false without any to configure with.</summary>
        private bool Presets()
        {
            if (!Has("CMakePresets.json")) return false;
            try
            {
                using var doc = JsonDocument.Parse(Read("CMakePresets.json"), LooseJson);
                List<string> Names(string property) => doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty(property, out var a) && a.ValueKind == JsonValueKind.Array
                    ? a.EnumerateArray().Where(p => p.ValueKind == JsonValueKind.Object && !(p.TryGetProperty("hidden", out var h) && h.ValueKind == JsonValueKind.True)
                            && p.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String).Select(p => p.GetProperty("name").GetString()!).Take(8).ToList()
                    : [];
                var configure = Names("configurePresets");
                foreach (var n in configure) Add("Setup", $"Configure {n}", $"cmake --preset {Arg(n)}", "CMakePresets.json");
                foreach (var n in Names("buildPresets")) Add("Build", $"Build {n}", $"cmake --build --preset {Arg(n)}", "CMakePresets.json");
                foreach (var n in Names("testPresets")) Add("Test", $"Test {n}", $"ctest --preset {Arg(n)}", "CMakePresets.json");
                return configure.Count > 0;
            }
            catch (JsonException) { return false; }
        }

        // ---------------------------------------------------------------- other languages and tools

        private void OtherLanguages()
        {
            if (Has("composer.json") && Tool("php", "PHP"))
            {
                Add("Setup", "Install the dependencies", "composer install", "composer.json");
                if (Has("artisan")) Add("Run", "Start the server (Laravel)", "php artisan serve", "artisan");
            }
            if (Has("Gemfile") && Tool("ruby", "Ruby"))
            {
                Add("Setup", "Install the dependencies", "bundle install", "Gemfile");
                if (HasFolder("spec")) Add("Test", "Test", "bundle exec rspec", "spec");
            }
            if (Has("pubspec.yaml"))
            {
                var flutter = Regex.IsMatch(Read("pubspec.yaml"), @"^\s+sdk:\s*flutter", RegexOptions.Multiline);
                var tool = flutter ? "flutter" : "dart";
                if (Tool("dart", flutter ? "Flutter" : "Dart"))
                {
                    Add("Setup", "Get the packages", tool + " pub get", "pubspec.yaml");
                    Add("Run", "Run", tool + " run", "pubspec.yaml");
                    Add("Test", "Test", tool + " test", "pubspec.yaml");
                }
            }
            if (Has("Makefile") && Tool("make", "Make")) Add("Build", "Build", "make", "Makefile");
        }

        // ---------------------------------------------------------------- containers and infrastructure

        private void Docker()
        {
            if (Top("docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml").FirstOrDefault() is { } compose && Tool("compose", "Docker Compose"))
            {
                Add("Run", "Start the containers", "docker compose up", compose.Name);
                Add("Run", "Start the containers in the background", "docker compose up -d", compose.Name);
                Add("Run", "Stop and remove the containers", "docker compose down", compose.Name);
            }
            if (!Has("Dockerfile")) return;
            Technology("Docker");
            // An image name: lower case letters, digits and single separators.
            var name = Regex.Replace(_here.Name.ToLowerInvariant(), "[^a-z0-9]+", "-").Trim('-');
            Add("Build", "Build the image", $"docker build -t {(name.Length > 0 ? name : "app")} .", "Dockerfile");
        }

        private static bool IsTerraform(FileInfo f) => IsExt(f, ".tf") || IsExt(f, ".tofu");

        private static bool IsTerragrunt(FileInfo f) => f.Name.ToLowerInvariant() is "terragrunt.hcl" or "terragrunt.stack.hcl";

        /// <summary>Terragrunt (a unit, or every unit below), else Terraform or OpenTofu. Shared modules have no commands of their own.</summary>
        private void Infrastructure()
        {
            const string group = "Infrastructure";
            var units = Below().Where(x => x.Files.Any(IsTerragrunt)).ToList();
            if (units.Count > 0 && Tool("terragrunt", "Terragrunt"))
            {
                var all = Has("root.hcl") || Has("terragrunt.stack.hcl") || units.Any(x => x.Dir.FullName != _here.FullName) ? "run --all " : "";
                var what = all.Length > 0 ? "every unit" : "the unit";
                if (Has("terragrunt.stack.hcl")) Add(group, "Generate the stack", "terragrunt stack generate", "terragrunt.stack.hcl");
                Add(group, $"Initialize {what}", $"terragrunt {all}init", "Terragrunt");
                Add(group, $"Check {what}", $"terragrunt {all}validate", "Terragrunt");
                Add(group, $"Show what would change in {what}", $"terragrunt {all}plan", "Terragrunt");
                Add(group, $"Apply {what}: changes your infrastructure", $"terragrunt {all}apply", "Terragrunt");
            }
            var dir = _here.FullName.TrimEnd('\\') + "\\";
            if (!_top.Any(IsTerraform) || _tools.Any(t => t.Tool == "terragrunt" && dir.StartsWith(t.Dir, StringComparison.OrdinalIgnoreCase))) return;
            if (Path.GetRelativePath(_root.FullName, _here.FullName).Split('\\').Contains("modules", StringComparer.OrdinalIgnoreCase)) return;
            // The same files serve both: OpenTofu by its own files, or when it is the one installed.
            var tofu = Top("*.tofu", ".opentofu-version").Any() || Read(".terraform.lock.hcl").Contains("registry.opentofu.org", StringComparison.Ordinal) || (!OnPath("terraform") && OnPath("tofu"));
            if (!Tool("terraform", tofu ? "OpenTofu" : "Terraform")) return;
            var tf = tofu ? "tofu" : "terraform";
            Add(group, "Initialize: providers, modules, state", tf + " init");
            Add(group, "Check the configuration", tf + " validate");
            Add(group, "Format the files", tf + " fmt -recursive");
            Add(group, "Show what would change", tf + " plan");
            // terraform.tfvars and *.auto.tfvars are read by themselves. Quoted whole: PowerShell splits -name=a.b at the dot.
            foreach (var v in Top("*.tfvars").Where(x => !x.Name.Equals("terraform.tfvars", StringComparison.OrdinalIgnoreCase) && !x.Name.EndsWith(".auto.tfvars", StringComparison.OrdinalIgnoreCase)).Take(5))
                Add(group, $"Show what would change with {v.Name}", $"{tf} plan {Engine.Quote("-var-file=" + v.Name)}");
            Add(group, "Apply: changes your infrastructure", tf + " apply");
        }

        // ---------------------------------------------------------------- README

        private void Readme()
        {
            var file = Top("README.md").Concat(Top("README*.md", "README*.markdown")).FirstOrDefault();
            if (file is null || Text(file) is not { } text) return;
            foreach (var (heading, command) in ReadmeCommands(text).Where(c => !_seen.Contains(c.Command)).DistinctBy(c => c.Command).Take(MaxReadme))
                Add("README", heading.Length > 0 ? heading : file.Name, command);
        }
    }

    private static readonly HashSet<string> ShellFences = new(
        ["powershell", "pwsh", "ps1", "ps", "sh", "bash", "zsh", "shell", "cmd", "bat", "batch", "console", "terminal", "shellsession", "shell-session"], StringComparer.OrdinalIgnoreCase);

    /// <summary>A prompt in front of a command: `$ `, `> `, `PS> `, `PS C:\x> `, `C:\x> `.</summary>
    private static readonly Regex Prompt = new(@"^(?:\$|>|PS(?: [^>]*)?>|[A-Za-z]:\\[^>]*>)\s+(?=\S)", RegexOptions.CultureInvariant);

    /// <summary>Inline code that is a command of a known tool with an argument, without a placeholder.</summary>
    private static readonly Regex InlineCommand = new(
        @"(?<!`)`((?:pnpm|npm|npx|yarn|bun|dotnet|aspire|cargo|go|python|pip|uv|poetry|docker|make|cmake|mvn|gradle|ctest|msbuild|vcpkg|conan|meson|just|task|node|deno|pipenv|pytest|rustup|java|adb|flutter|dart|php|composer|bundle|az|azd|terraform|tofu|terragrunt|helm|kubectl|git clone|(?:\./|\.\\)?(?:gradlew|mvnw)(?:\.bat|\.cmd)?) [^`<>…*]+)`(?!`)",
        RegexOptions.CultureInvariant);

    /// <summary>
    /// The commands of a Markdown text with the heading each is under: the lines of shell fences (a block with prompts:
    /// only those lines, the rest is output) and inline code of known tools. Comments are dropped, continued lines
    /// joined; a block that is a script (it opens a brace, a pipeline or a here-string over lines) is left out.
    /// </summary>
    internal static IEnumerable<(string Heading, string Command)> ReadmeCommands(string text)
    {
        var heading = "";
        List<string>? block = null;
        var fence = "";
        var shell = false;
        foreach (var raw in text.Split('\n'))
        {
            var line = raw.TrimEnd();
            var t = line.TrimStart();
            if (block is null)
            {
                var open = Regex.Match(t, @"^(`{3,}|~{3,})\s*([^\s`{]*)");
                if (open.Success)
                {
                    fence = open.Groups[1].Value;
                    var lang = open.Groups[2].Value;
                    shell = ShellFences.Contains(lang);
                    // Without a language only lines behind a prompt count.
                    block = shell || lang.Length == 0 ? [] : [""];
                    if (!shell && lang.Length > 0) fence += "\0";
                    continue;
                }
                var h = Regex.Match(t, @"^#{1,6}\s+(.+?)\s*#*$");
                if (h.Success) { heading = Regex.Replace(h.Groups[1].Value, @"[`*]|\[([^\]]*)\]\([^)]*\)", "$1").Trim(); continue; }
                foreach (Match m in InlineCommand.Matches(t)) yield return (heading, m.Groups[1].Value.Trim());
                continue;
            }
            var mark = fence.TrimEnd('\0');
            if (!(t.StartsWith(mark, StringComparison.Ordinal) && t.Trim(mark[0]).Length == 0)) { block.Add(t); continue; }
            if (!fence.EndsWith('\0')) foreach (var c in BlockCommands(block, shell)) yield return (heading, c);
            block = null;
        }
    }

    private static List<string> BlockCommands(List<string> lines, bool shell)
    {
        var prompts = lines.Any(l => Prompt.IsMatch(l));
        if (!prompts && !shell) return [];
        var found = new List<string>();
        var joined = "";
        foreach (var l in lines)
        {
            var line = l;
            if (joined.Length == 0)
            {
                if (prompts && !Prompt.IsMatch(line)) continue;
                line = Prompt.Replace(line, "");
            }
            line = Regex.Replace(line, @"(^|\s)#(?=\s|$|!).*$", "").Trim();
            if (line.Length == 0 && joined.Length == 0) continue;
            if (line.EndsWith('`') || line.EndsWith('\\') && !line.EndsWith(@":\")) { joined += line[..^1].TrimEnd() + " "; continue; }
            line = joined + line;
            joined = "";
            if (line.EndsWith('{') || line.EndsWith('(') || line.EndsWith('|') || line.EndsWith("@'") || line.EndsWith("@\"")) return [];
            if (line.Length > 0) found.Add(line);
        }
        if (joined.Length > 0) found.Add(joined.Trim());
        return found;
    }
}

/// <summary>
/// Get-PcRepositoryCommand: the commands to open, set up, build, run and test the code repository or project in a
/// folder, read from its files; -AsFacts: what a describer's -Facts returns (the technologies, the commands as
/// `run` fences).
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcRepositoryCommand")]
[OutputType(typeof(PcRepositoryCommand), typeof(Hashtable))]
public sealed class GetPcRepositoryCommandCmdlet : PSCmdlet
{
    [Parameter(Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName")]
    public string? LiteralPath { get; set; }

    [Parameter]
    public SwitchParameter AsFacts { get; set; }

    protected override void ProcessRecord()
    {
        if (GitPaths.Folder(this, LiteralPath) is not { } folder) return;
        try
        {
            var (commands, technologies) = Repositories.Read(new DirectoryInfo(folder));
            if (!AsFacts) WriteObject(commands, true);
            else WriteObject(new Hashtable
            {
                ["Rows"] = new Hashtable { ["Technologies"] = string.Join(", ", technologies) },
                ["Markdown"] = Repositories.RunMarkdown(commands),
            });
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            WriteError(new ErrorRecord(ex, "PcRepositoryRead", ErrorCategory.ReadError, folder));
        }
    }
}
