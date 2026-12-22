// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Management.Automation.Language;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// A plugin package found in a plugins folder: a folder with plugin.psd1 and its entry script.
/// Status: ok (to load), disabled (disabledPlugins), overridden (a user plugin of the same name replaces this
/// shipped one) or skipped (Message says why). EntryScript, Assemblies and Modules are full paths.
/// </summary>
public sealed record PluginInfo(
    string Name,
    string Version,
    string Description,
    string Author,
    string Dir,
    string EntryScript,
    string[] Assemblies,
    string Source,
    string Status,
    string? Message,
    string[] Modules);

/// <summary>
/// Finds plugin packages in the shipped and the user's plugins folder and decides which load. The main session,
/// every listing runspace and the administrator helper load the same list (see plugins.ps1).
/// </summary>
public static class Plugins
{
    /// <summary>The plugin API's major version: a plugin's ApiVersion must have this major.</summary>
    public const int ApiMajor = 1;

    private static readonly Regex ValidName = new("^[A-Za-z0-9._-]+$", RegexOptions.CultureInvariant);
    private static readonly object Lock = new();
    private static PluginInfo[] _current = [];
    private static (string? Shipped, string? User, string[] Disabled, string? AppVersion) _options = (null, null, [], null);

    /// <summary>The list the main session loaded last (empty until it loads plugins).</summary>
    public static PluginInfo[] Current
    {
        get { lock (Lock) return _current; }
    }

    /// <summary>Plugins of both folders, sorted by name (a shipped one before the user's of the same name).</summary>
    public static PluginInfo[] Discover(string? shippedDir, string? userDir, string[]? disabled, string? appVersion)
    {
        var off = new HashSet<string>(disabled ?? [], StringComparer.OrdinalIgnoreCase);
        var app = AppVersion(appVersion);

        var shipped = Scan(shippedDir, "shipped", off, app);
        var user = Scan(userDir, "user", off, app);
        var overriding = new HashSet<string>(user.Where(p => ValidName.IsMatch(p.Name)).Select(p => p.Name), StringComparer.OrdinalIgnoreCase);
        shipped = shipped
            .Select(p => overriding.Contains(p.Name) && p.Status != "skipped"
                ? p with { Status = "overridden", Message = "replaced by the user's plugin of the same name." }
                : p)
            .ToList();
        return shipped.Concat(user)
            .OrderBy(p => p.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(p => p.Source == "shipped" ? 0 : 1)
            .ToArray();
    }

    /// <summary>One plugin folder, checked as <see cref="Discover"/> checks each (Test-PcPlugin); Source "test".</summary>
    public static PluginInfo Inspect(string dir, string? appVersion) =>
        Read(dir, Path.Combine(dir, "plugin.psd1"), "test", new HashSet<string>(StringComparer.OrdinalIgnoreCase), AppVersion(appVersion));

    /// <summary>The app's version for MinAppVersion; development and CI builds (0.0.0-dev, 0.0.0-ci.N) and an unknown version: null (load everything).</summary>
    private static Version? AppVersion(string? appVersion) => ParseVersion(appVersion) is { Major: 0, Minor: 0, Build: <= 0 } ? null : ParseVersion(appVersion);

    /// <summary>Called by the main session after it discovered the plugins it loads.</summary>
    public static void Publish(PluginInfo[] list, string? shippedDir, string? userDir, string[]? disabled, string? appVersion)
    {
        var stamp = Stamp(list);
        bool changed;
        lock (Lock)
        {
            changed = stamp != _stamp;
            _stamp = stamp;
            _current = list;
            _options = (shippedDir, userDir, disabled ?? [], appVersion);
        }
        // The listing pool and a running administrator helper keep the plugins they started with: replace the pool
        // and end the helper only when the loaded plugins changed (another set, version or file), so a plain
        // "Reload key mappings" costs no new pool.
        if (changed)
        {
            if (AdminClient.Running) AdminClient.Stop();
            Engine.ReloadLister();
        }
        // The first pool opens once the plugins are known (and listings wait for it).
        else Engine.ListerReady();
        lock (Lock) _replaced = changed;
        Engine.SendPlugins(list);
    }

    /// <summary>The most of a plugin's agent.md the agent gets (API 1.15).</summary>
    public const int MaxAgentChars = 8000;

    /// <summary>
    /// A loaded plugin's instructions for the agent: its folder's agent.md (API 1.15), cut at
    /// <see cref="MaxAgentChars"/>; null for a plugin that does not load or has none.
    /// </summary>
    public static string? AgentText(PluginInfo p)
    {
        if (p.Status != "ok") return null;
        var file = Path.Combine(p.Dir, "agent.md");
        try
        {
            if (!File.Exists(file)) return null;
            var text = File.ReadAllText(file).Replace("\r\n", "\n").Trim();
            if (text.Length == 0) return null;
            return text.Length <= MaxAgentChars ? text : text[..MaxAgentChars] + $"\n… [agent.md cut at {MaxAgentChars} characters]";
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }

    /// <summary>The main session's plugin drives after the last import (name, description, icon).</summary>
    private static string _drives = "";
    /// <summary>The last Publish replaced the listing pool.</summary>
    private static bool _replaced;

    /// <summary>
    /// Called by the main session after it imported the plugins, with its plugin drives. A plugin may register
    /// another set with the same files (Containers registers its drive only when docker or podman is on PATH),
    /// which the pool opened at Publish does not know: when the drives changed and Publish kept the pool, it is
    /// replaced, so its runspaces load the plugins again.
    /// </summary>
    public static void Imported(string[]? drives)
    {
        var key = string.Join("\n", (drives ?? []).Order(StringComparer.OrdinalIgnoreCase));
        bool reload;
        lock (Lock)
        {
            reload = !_replaced && !string.Equals(key, _drives, StringComparison.OrdinalIgnoreCase);
            _drives = key;
            _replaced = false;
        }
        if (!reload) return;
        if (AdminClient.Running) AdminClient.Stop();
        Engine.ReloadLister();
    }

    /// <summary>
    /// Whether a provider comes from a module a loaded plugin brings (its manifest's Modules): its drives are in the
    /// drive list, and a folder it cannot list shows its error instead of an empty listing.
    /// </summary>
    public static bool BringsProvider(System.Management.Automation.ProviderInfo? provider)
    {
        if (provider is null) return false;
        var files = new[] { provider.ImplementingType?.Assembly.Location, provider.Module?.Path }
            .Where(f => !string.IsNullOrEmpty(f)).ToArray();
        if (files.Length == 0) return false;
        return Current.Where(p => p.Status == "ok").SelectMany(p => p.Modules)
            .Any(m => files.Any(f => string.Equals(Path.GetFullPath(m), Path.GetFullPath(f!), StringComparison.OrdinalIgnoreCase)));
    }

    /// <summary>The plugins the pool was opened with; the first pool opens with none.</summary>
    private static string _stamp = "";

    /// <summary>Identifies the loaded plugins: folder, version and the last write of their entry and assemblies.</summary>
    private static string Stamp(PluginInfo[] list) => string.Join("\n", list.Where(p => p.Status == "ok").Select(p =>
        p.Dir.ToLowerInvariant() + "|" + p.Version + "|" +
        string.Join(",", p.Assemblies.Concat(p.Modules).Prepend(p.EntryScript).Select(f => File.GetLastWriteTimeUtc(f).Ticks))));

    /// <summary>
    /// PowerShell for the administrator helper's start: the DSL, the loader and the plugins of the folders and
    /// disabled list the main session used last (the helper is another process, so it discovers them itself).
    /// </summary>
    public static string AdminBootstrap()
    {
        var o = Options;
        var dir = Path.GetDirectoryName(typeof(Plugins).Assembly.Location)!;
        string Lit(string? s) => s is null ? "$null" : Engine.Quote(s);
        var disabled = string.Join(", ", o.Disabled.Select(Engine.Quote));
        return $". {Engine.Quote(Path.Combine(dir, "dsl.ps1"))}; . {Engine.Quote(Path.Combine(dir, "plugins.ps1"))}; __pcResetKeys; " +
               $"try {{ __pcImportPlugins ([PwshCommander.Bridge.Plugins]::Discover({Lit(o.Shipped)}, {Lit(o.User)}, @({disabled}), {Lit(o.AppVersion)})) }} catch {{ }}";
    }

    private static (string? Shipped, string? User, string[] Disabled, string? AppVersion) Options
    {
        get { lock (Lock) return _options; }
    }

    private static List<PluginInfo> Scan(string? root, string source, HashSet<string> off, Version? app)
    {
        var result = new List<PluginInfo>();
        if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) return result;
        foreach (var dir in Directory.EnumerateDirectories(root).OrderBy(d => d, StringComparer.OrdinalIgnoreCase))
        {
            var manifest = Path.Combine(dir, "plugin.psd1");
            if (!File.Exists(manifest)) continue;
            try { result.Add(Read(dir, manifest, source, off, app)); }
            catch (Exception ex)
            {
                // One unreadable folder must not hide the others.
                result.Add(new(Path.GetFileName(dir), "", "", "", dir, "", [], source, "skipped", ex.Message, []));
            }
        }
        return result;
    }

    private static PluginInfo Read(string dir, string manifest, string source, HashSet<string> off, Version? app)
    {
        var folder = Path.GetFileName(dir);
        PluginInfo Skip(string name, string why, Hashtable? m = null) =>
            new(name, Str(m, "Version"), Str(m, "Description"), Str(m, "Author"), dir, "", [], source, "skipped", why, []);

        Hashtable m;
        try
        {
            var ast = Parser.ParseFile(manifest, out _, out var errors);
            if (errors.Length > 0)
                return Skip(folder, $"plugin.psd1: {errors[0].Message} (line {errors[0].Extent.StartLineNumber})");
            if (ast.Find(a => a is HashtableAst, false) is not HashtableAst h || h.SafeGetValue() is not Hashtable t)
                return Skip(folder, "plugin.psd1 holds no @{ … } hashtable.");
            m = t;
        }
        catch (Exception ex)
        {
            return Skip(folder, $"plugin.psd1: {ex.Message}");
        }

        var name = Str(m, "Name");
        if (name.Length == 0) return Skip(folder, "plugin.psd1 has no Name.", m);
        if (!ValidName.IsMatch(name)) return Skip(name, $"Name '{name}' may only hold letters, digits, '.', '_' and '-'.", m);

        // Links are not followed (a junction loop would never end), unreadable folders are passed over.
        var options = new EnumerationOptions { RecurseSubdirectories = true, IgnoreInaccessible = true, AttributesToSkip = 0 };
        var files = new System.IO.Enumeration.FileSystemEnumerable<string>(dir, (ref System.IO.Enumeration.FileSystemEntry e) => e.ToFullPath(), options)
        {
            ShouldIncludePredicate = (ref System.IO.Enumeration.FileSystemEntry e) => !e.IsDirectory,
            ShouldRecursePredicate = CloudFiles.MayEnter,
        };
        var motw = files.FirstOrDefault(f => ArchivePath.ReadMotw(f) is not null);
        if (motw is not null)
            return Skip(name, $"downloaded files are blocked (Mark of the Web): Get-ChildItem -LiteralPath {Engine.Quote(dir)} -Recurse | Unblock-File", m);

        var api = ParseVersion(Str(m, "ApiVersion"));
        if (api is null) return Skip(name, "plugin.psd1 has no ApiVersion (for example ApiVersion = '1.0').", m);
        if (api.Major != ApiMajor) return Skip(name, $"needs plugin API {api.Major}; this app has {ApiMajor}.", m);

        var min = Str(m, "MinAppVersion");
        if (min.Length > 0 && app is not null && ParseVersion(min) is { } minVersion && minVersion > app)
            return Skip(name, $"needs pwshCommander {min} or later.", m);

        var entryName = Str(m, "EntryScript");
        if (entryName.Length == 0) return Skip(name, "plugin.psd1 has no EntryScript.", m);
        var entry = Path.GetFullPath(Path.Combine(dir, entryName));
        if (!File.Exists(entry)) return Skip(name, $"EntryScript {entryName} not found.", m);

        var assemblies = new List<string>();
        foreach (var a in Strings(m, "Assemblies"))
        {
            var path = Path.GetFullPath(Path.Combine(dir, a));
            if (!File.Exists(path)) return Skip(name, $"assembly {a} not found.", m);
            assemblies.Add(path);
        }

        var modules = new List<string>();
        foreach (var mod in Strings(m, "Modules"))
        {
            var path = Path.GetFullPath(Path.Combine(dir, mod));
            if (!File.Exists(path)) return Skip(name, $"Module {mod} not found.", m);
            modules.Add(path);
        }

        var status = off.Contains(name) ? "disabled" : "ok";
        return new PluginInfo(name, Str(m, "Version"), Str(m, "Description"), Str(m, "Author"), dir, entry, assemblies.ToArray(), source, status, null, modules.ToArray());
    }

    private static string Str(Hashtable? m, string key) => m?[key] is { } v ? (v.ToString() ?? "").Trim() : "";

    private static IEnumerable<string> Strings(Hashtable m, string key) => m[key] switch
    {
        null => [],
        string s => s.Length > 0 ? [s] : [],
        IEnumerable e => e.Cast<object?>().Select(o => o?.ToString() ?? "").Where(s => s.Length > 0),
        var o => [o.ToString() ?? ""],
    };

    /// <summary>A version without its -prerelease suffix (1.2.0-beta.1 → 1.2.0); null if it does not parse.</summary>
    private static Version? ParseVersion(string? s)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var core = s.Trim();
        var dash = core.IndexOfAny(['-', '+']);
        if (dash >= 0) core = core[..dash];
        if (!core.Contains('.')) core += ".0";
        return Version.TryParse(core, out var v) ? v : null;
    }
}
