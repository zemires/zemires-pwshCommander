// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.VisualBasic.FileIO;

namespace PwshCommander.Bridge;

/// <summary>What is at the place of our skill in a skills folder.</summary>
public enum SkillState
{
    NotInstalled,
    /// <summary>Our copy, unedited, the same as the app's.</summary>
    Current,
    /// <summary>Our copy, unedited, of another app version.</summary>
    Outdated,
    /// <summary>Our copy with a changed, added or missing file.</summary>
    Edited,
    /// <summary>Not ours: no readable skill.json, a file, or a link.</summary>
    Foreign,
}

/// <summary>A copy of the skill and what was done with it: None, Installed, Updated, Replaced, Removed or Refused.</summary>
public sealed record PcSkillInfo(string[] Agents, string Path, string State, string? AppVersion, string Action);

/// <summary>
/// The agent skill for writing plugins (resources/skills, built by scripts/skill.ts), copied to the folders where
/// coding agents look for skills. Files only: no PowerShell types and no runspace, so any thread may use it.
/// Never writes to a folder it did not create (<see cref="SkillState.Foreign"/>), nor over an edited copy unless asked.
/// </summary>
internal static class AgentSkill
{
    internal const string FolderName = "pwshcommander-plugins";
    private const string ManifestName = "skill.json";
    // Fixed names, since the mutex is held: what an interrupted install left is found again.
    private const string NewName = "." + FolderName + ".new";
    private const string OldName = "." + FolderName + ".old";
    // In a folder of ours that is being written or deleted. Without it, only a complete unedited copy counts as ours.
    private const string MarkerName = ".incomplete";

    /// <summary>A skills folder and the agents that read it; the skill is SkillsFolder\pwshcommander-plugins.</summary>
    internal sealed record Target(string[] Agents, string SkillsFolder)
    {
        internal string Copy => Path.Combine(SkillsFolder, FolderName);
    }

    /// <summary>skill.json: the build's digest and file hashes; in an installed copy also the app's version and bridge folder.</summary>
    private sealed record Manifest(string Digest, Dictionary<string, string> Files, string? AppVersion, string? Bridge);

    private static string BridgeFolder => Path.GetDirectoryName(typeof(AgentSkill).Assembly.Location)!;

    /// <summary>The app's own copy, next to the bridge folder.</summary>
    internal static string Source => Path.GetFullPath(Path.Combine(BridgeFolder, "..", "skills", FolderName));

    private static string? AppVersion =>
        Environment.GetEnvironmentVariable("PWSHCMD_VERSION") is { Length: > 0 } v ? v : null;

    /// <summary>The user's home folder; the integration tests put another in its place.</summary>
    internal static string Home =>
        Environment.GetEnvironmentVariable("PWSHCMD_TEST_HOME") is { Length: > 0 } test
            ? test
            : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /// <summary>The folders of the agents we know: Claude Code's, and the one Codex, Copilot and Gemini CLI share.</summary>
    internal static Target[] KnownTargets() =>
    [
        new(["Claude"], Path.Combine(Home, ".claude", "skills")),
        new(["Codex", "Copilot", "Gemini"], Path.Combine(Home, ".agents", "skills")),
    ];

    /// <summary>Whether one of the target's agents seems to be installed: its settings folder exists or it is on PATH.</summary>
    internal static bool Found(Target t) =>
        Directory.Exists(Path.GetDirectoryName(t.SkillsFolder)) ||
        t.Agents.Select(a => a.ToLowerInvariant()).Any(a => Directory.Exists(Path.Combine(Home, "." + a)) || Repositories.OnPath(a));

    // ---------------------------------------------------------------- state

    /// <summary>The state of a target's copy, and the app version it came from. Throws an IOException when a file cannot be read.</summary>
    internal static (SkillState State, string? AppVersion) Inspect(Target t)
    {
        var dir = new DirectoryInfo(t.Copy);
        FileAttributes attributes;
        // Not Exists: that is false for a link whose target is gone, which is not ours to write over.
        try { attributes = File.GetAttributes(dir.FullName); }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { return (SkillState.NotInstalled, null); }
        if ((attributes & FileAttributes.Directory) == 0 || CloudFiles.IsLink(dir)) return (SkillState.Foreign, null);
        if (ReadManifest(dir.FullName) is not { } m) return (SkillState.Foreign, null);
        if (!Unedited(dir, m)) return (SkillState.Edited, m.AppVersion);
        // Without the app's own files (a damaged installation) the copy can still be listed and removed.
        return (m.Digest == ReadManifest(Source)?.Digest ? SkillState.Current : SkillState.Outdated, m.AppVersion);
    }

    private static Manifest Shipped() =>
        ReadManifest(Source) ?? throw new IOException($"The app's skill files are missing or damaged ({Source}): reinstall pwshCommander.");

    /// <summary>Null when it is missing or not a manifest of ours. A file that cannot be read at the moment is an IOException.</summary>
    private static Manifest? ReadManifest(string dir)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(dir, ManifestName)));
            var r = doc.RootElement;
            if (r.ValueKind != JsonValueKind.Object || Text(r, "digest") is not { } digest ||
                !r.TryGetProperty("files", out var files) || files.ValueKind != JsonValueKind.Object) return null;
            var hashes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var f in files.EnumerateObject())
            {
                if (f.Value.ValueKind != JsonValueKind.String) return null;
                hashes[f.Name] = f.Value.GetString()!;
            }
            return hashes.Count == 0 ? null : new Manifest(digest, hashes, Text(r, "appVersion"), Text(r, "bridge"));
        }
        catch (Exception ex) when (ex is JsonException or FileNotFoundException or DirectoryNotFoundException) { return null; }
    }

    private static string? Text(JsonElement o, string name) =>
        o.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    /// <summary>Whether the folder holds exactly the manifest's files, unchanged.</summary>
    private static bool Unedited(DirectoryInfo dir, Manifest m)
    {
        var found = 0;
        foreach (var f in Walk(dir))
        {
            // A link in the copy was put there by somebody, and is not followed.
            if (f is null) return false;
            var name = Path.GetRelativePath(dir.FullName, f.FullName).Replace('\\', '/');
            if (name.Equals(ManifestName, StringComparison.OrdinalIgnoreCase)) continue;
            if (!m.Files.TryGetValue(name, out var hash) || !hash.Equals(Hash(f.FullName), StringComparison.OrdinalIgnoreCase)) return false;
            found++;
        }
        return found == m.Files.Count;
    }

    /// <summary>The files below a folder; null for a link.</summary>
    private static IEnumerable<FileInfo?> Walk(DirectoryInfo dir)
    {
        foreach (var e in dir.EnumerateFileSystemInfos())
        {
            if (CloudFiles.IsLink(e)) yield return null;
            else if (e is FileInfo f) yield return f;
            else foreach (var below in Walk((DirectoryInfo)e)) yield return below;
        }
    }

    private static string Hash(string file)
    {
        using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        return Convert.ToHexString(SHA256.HashData(s));
    }

    // ---------------------------------------------------------------- install and uninstall

    /// <summary>
    /// Installs or updates a target's copy. A foreign folder is refused, an edited copy too unless <paramref name="force"/>
    /// (it goes to the Recycle Bin). Throws an IOException naming the copy when a file is in use; the old copy is then as it was.
    /// </summary>
    internal static PcSkillInfo Install(Target t, bool force) => Locked(t, () =>
    {
        PutBack(t);
        var (state, version) = Inspect(t);
        if (state == SkillState.Foreign || (state == SkillState.Edited && !force)) return Refused(t, state, version);
        var fresh = Path.Combine(t.SkillsFolder, NewName);
        if (state == SkillState.Current && ReadManifest(t.Copy) is { } m && m.AppVersion == AppVersion && m.Bridge == BridgeFolder)
        {
            Tidy(t);
            return new(t.Agents, t.Copy, nameof(SkillState.Current), AppVersion, "None");
        }

        MakeRoom(t);
        try
        {
            Directory.CreateDirectory(fresh);
            File.WriteAllText(Path.Combine(fresh, MarkerName), "");
            if (state == SkillState.Current)
            {
                // Only the app's version or folder changed.
                WriteManifest(t.Copy, fresh);
                var manifest = Path.Combine(t.Copy, ManifestName);
                File.SetAttributes(manifest, FileAttributes.Normal);
                File.Move(Path.Combine(fresh, ManifestName), manifest, overwrite: true);
                return new(t.Agents, t.Copy, nameof(SkillState.Current), AppVersion, "None");
            }
            CopyShipped(fresh);
            File.Delete(Path.Combine(fresh, MarkerName));
            if (state == SkillState.Edited)
            {
                Recycle(t.Copy);
                try { Rename(fresh, t.Copy); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    throw new IOException($"The edited copy is in the Recycle Bin, but the new one could not be put in its place: {ex.Message}", ex);
                }
            }
            else if (state == SkillState.Outdated)
            {
                if (SetAside(t) is not { } old) return Refused(t, SkillState.Edited, version);
                try { Rename(fresh, t.Copy); }
                catch
                {
                    Rename(old, t.Copy);
                    throw;
                }
            }
            else Rename(fresh, t.Copy);
        }
        finally { Tidy(t); }
        return new(t.Agents, t.Copy, nameof(SkillState.Current), AppVersion, state switch
        {
            SkillState.NotInstalled => "Installed",
            SkillState.Outdated => "Updated",
            _ => "Replaced",
        });
    });

    /// <summary>Removes a target's copy; an edited one only with <paramref name="force"/>, to the Recycle Bin. The skills folder stays.</summary>
    internal static PcSkillInfo Uninstall(Target t, bool force) => Locked(t, () =>
    {
        PutBack(t);
        var (state, version) = Inspect(t);
        if (state == SkillState.Foreign || (state == SkillState.Edited && !force)) return Refused(t, state, version);
        if (state == SkillState.Edited) Recycle(t.Copy);
        else if (state != SkillState.NotInstalled)
        {
            MakeRoom(t);
            // Renamed first: a file in use stops it before anything is gone.
            if (SetAside(t) is not { } old) return Refused(t, SkillState.Edited, version);
            // Marked, so that the next run finishes the job instead of putting it back.
            try { File.WriteAllText(Path.Combine(old, MarkerName), ""); }
            catch
            {
                Rename(old, t.Copy);
                throw;
            }
        }
        Tidy(t);
        return new(t.Agents, t.Copy, nameof(SkillState.NotInstalled), null, state == SkillState.NotInstalled ? "None" : "Removed");
    });

    private static PcSkillInfo Refused(Target t, SkillState state, string? version) => new(t.Agents, t.Copy, state.ToString(), version, "Refused");

    /// <summary>
    /// Renames the copy to the .old name and checks it again there, where nobody looks for it: null, with the copy back
    /// in its place, when it was edited since the first check.
    /// </summary>
    private static string? SetAside(Target t)
    {
        var old = Path.Combine(t.SkillsFolder, OldName);
        Rename(t.Copy, old);
        var unedited = false;
        try { unedited = IsUnedited(old); }
        finally { if (!unedited) Rename(old, t.Copy); }
        return unedited ? old : null;
    }

    private static bool IsUnedited(string dir) => ReadManifest(dir) is { } m && Unedited(new DirectoryInfo(dir), m);

    // ---------------------------------------------------------------- leftovers

    /// <summary>After a run that was killed: puts back the old copy when its replacement never came.</summary>
    private static void PutBack(Target t)
    {
        var old = Path.Combine(t.SkillsFolder, OldName);
        if (!Exists(t.Copy) && IsOurs(old) && !File.Exists(Path.Combine(old, MarkerName)) && IsUnedited(old)) Rename(old, t.Copy);
    }

    /// <summary>Deletes our leftovers. What cannot be deleted now is deleted by the next run.</summary>
    private static void Tidy(Target t)
    {
        foreach (var name in (string[])[OldName, NewName])
        {
            var dir = Path.Combine(t.SkillsFolder, name);
            try { if (IsOurs(dir)) Delete(dir); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    /// <summary>Tidies, and throws when something is still at a temporary name: it is not ours, or in use.</summary>
    private static void MakeRoom(Target t)
    {
        Tidy(t);
        foreach (var name in (string[])[OldName, NewName])
        {
            var dir = Path.Combine(t.SkillsFolder, name);
            if (Exists(dir)) throw new IOException($"{dir} is in the way: move or delete it, and try again.");
        }
    }

    /// <summary>
    /// Whether a folder at a temporary name was left by us: it is marked, empty, or an unedited copy. Anything else
    /// (a copy the user put aside, a link) may be somebody's work.
    /// </summary>
    private static bool IsOurs(string dir)
    {
        var info = new DirectoryInfo(dir);
        return info.Exists && !CloudFiles.IsLink(info) &&
            (File.Exists(Path.Combine(dir, MarkerName)) || !info.EnumerateFileSystemInfos().Any() || IsUnedited(dir));
    }

    /// <summary>Whether anything has this name, also a link whose target is gone.</summary>
    private static bool Exists(string path)
    {
        try { File.GetAttributes(path); return true; }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { return false; }
    }

    /// <summary>Deletes a folder of ours, read-only files too. The marker goes last, so an interrupted run is recognized.</summary>
    private static void Delete(string dir)
    {
        var marker = Path.Combine(dir, MarkerName);
        File.WriteAllText(marker, "");
        foreach (var f in Walk(new DirectoryInfo(dir)))
        {
            if (f is null || f.FullName == marker) continue;
            f.Attributes = FileAttributes.Normal;
            f.Delete();
        }
        foreach (var d in Directory.GetDirectories(dir)) Directory.Delete(d, recursive: true);
        File.Delete(marker);
        Directory.Delete(dir);
    }

    private static void CopyShipped(string to)
    {
        foreach (var name in Shipped().Files.Keys)
        {
            var file = Path.Combine(to, name.Replace('/', '\\'));
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.Copy(Path.Combine(Source, name.Replace('/', '\\')), file);
            // An installed app's files may be read-only.
            File.SetAttributes(file, FileAttributes.Normal);
        }
        WriteManifest(Source, to);
    }

    /// <summary>Writes a folder's manifest to another, with this app's version and bridge folder, which Test-Plugin.ps1 reads.</summary>
    private static void WriteManifest(string from, string to)
    {
        var json = JsonNode.Parse(File.ReadAllBytes(Path.Combine(from, ManifestName)))!.AsObject();
        json["appVersion"] = AppVersion;
        json["bridge"] = BridgeFolder;
        var text = json.ToJsonString(new JsonSerializerOptions { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
        File.WriteAllText(Path.Combine(to, ManifestName), text + "\n");
    }

    /// <summary>Renames a folder. A virus scanner may hold files that were just written for a moment, so a refusal is tried again.</summary>
    private static void Rename(string from, string to)
    {
        for (var i = 0; ; i++)
        {
            try { Directory.Move(from, to); return; }
            catch (Exception ex) when (i < 5 && (ex is IOException or UnauthorizedAccessException)) { Thread.Sleep(100); }
        }
    }

    private static void Recycle(string dir)
    {
        // Without a Recycle Bin (a network share, a removable drive), Windows would delete it for good.
        if (MediaReplace.NoRecycleBin(dir) is not null) throw new IOException("Its drive has no Recycle Bin: move the edited copy away yourself.");
        try { FileSystem.DeleteDirectory(dir, UIOption.OnlyErrorDialogs, RecycleOption.SendToRecycleBin, UICancelOption.ThrowException); }
        catch (Exception ex) when (ex is OperationCanceledException or System.Security.SecurityException) { throw new IOException($"It could not be moved to the Recycle Bin: {ex.Message}", ex); }
        if (Directory.Exists(dir)) throw new IOException("It is still there after moving it to the Recycle Bin.");
    }

    /// <summary>Runs <paramref name="work"/> while no other terminal or app works on the same copy; its file errors name the copy.</summary>
    private static PcSkillInfo Locked(Target t, Func<PcSkillInfo> work)
    {
        var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(t.Copy.ToLowerInvariant())))[..16];
        Mutex created;
        // Made by an elevated app, it may be closed to this one.
        try { created = new Mutex(false, @"Local\pwshCommander-skill-" + id); }
        catch (UnauthorizedAccessException ex) { throw new IOException($"{t.Copy}: another terminal is working on it. Try again.", ex); }
        using var mutex = created;
        try
        {
            if (!mutex.WaitOne(TimeSpan.FromSeconds(10))) throw new IOException($"{t.Copy}: another terminal is working on it. Try again.");
        }
        // Its owner was killed: ours now, and PutBack and Tidy clean up.
        catch (AbandonedMutexException) { }
        try { return work(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { throw new IOException($"{t.Copy}: {ex.Message}", ex); }
        finally { mutex.ReleaseMutex(); }
    }
}
