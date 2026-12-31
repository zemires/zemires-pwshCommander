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
    private const string PartName = "." + FolderName + ".json";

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
        return (m.Digest == Shipped().Digest ? SkillState.Current : SkillState.Outdated, m.AppVersion);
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
        Recover(t);
        var (state, version) = Inspect(t);
        switch (state)
        {
            case SkillState.Foreign:
            case SkillState.Edited when !force:
                return new(t.Agents, t.Copy, state.ToString(), version, "Refused");
            case SkillState.Current:
                var m = ReadManifest(t.Copy)!;
                if (m.AppVersion != AppVersion || m.Bridge != BridgeFolder) WriteManifest(Path.Combine(t.Copy, ManifestName), Path.Combine(t.Copy, ManifestName));
                return new(t.Agents, t.Copy, nameof(SkillState.Current), AppVersion, "None");
        }

        var fresh = Path.Combine(t.SkillsFolder, NewName);
        try
        {
            CopyShipped(fresh);
            if (state == SkillState.Edited)
            {
                Recycle(t.Copy);
                try { Rename(fresh, t.Copy); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    throw new IOException($"The edited copy is in the Recycle Bin, but the new one could not be put in its place: {ex.Message}", ex);
                }
            }
            else
            {
                var old = Path.Combine(t.SkillsFolder, OldName);
                if (state == SkillState.Outdated) Rename(t.Copy, old);
                try { Rename(fresh, t.Copy); }
                catch when (state == SkillState.Outdated)
                {
                    Rename(old, t.Copy);
                    throw;
                }
                TryDelete(old);
            }
        }
        finally { TryDelete(fresh); }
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
        Recover(t);
        var (state, version) = Inspect(t);
        if (state == SkillState.NotInstalled) return new(t.Agents, t.Copy, state.ToString(), null, "None");
        if (state == SkillState.Foreign || (state == SkillState.Edited && !force)) return new(t.Agents, t.Copy, state.ToString(), version, "Refused");
        if (state == SkillState.Edited) Recycle(t.Copy);
        else
        {
            // Renamed first: a file in use stops it before anything is gone.
            var old = Path.Combine(t.SkillsFolder, OldName);
            Rename(t.Copy, old);
            // Marks it as deleted: Recover puts back only a complete copy.
            File.Delete(Path.Combine(old, ManifestName));
            TryDelete(old);
        }
        return new(t.Agents, t.Copy, nameof(SkillState.NotInstalled), null, "Removed");
    });

    /// <summary>
    /// Cleans up after a run that was killed: an old copy whose replacement never came is put back, anything else of
    /// ours that was left over is deleted.
    /// </summary>
    private static void Recover(Target t)
    {
        var old = Path.Combine(t.SkillsFolder, OldName);
        if (File.Exists(Path.Combine(old, ManifestName)) && Inspect(t).State == SkillState.NotInstalled) Rename(old, t.Copy);
        TryDelete(old);
        TryDelete(Path.Combine(t.SkillsFolder, NewName));
        try { File.Delete(Path.Combine(t.SkillsFolder, PartName)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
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
        WriteManifest(Path.Combine(Source, ManifestName), Path.Combine(to, ManifestName));
    }

    /// <summary>Writes a manifest with this app's version and bridge folder, which Test-Plugin.ps1 reads.</summary>
    private static void WriteManifest(string from, string to)
    {
        var json = JsonNode.Parse(File.ReadAllBytes(from))!.AsObject();
        json["appVersion"] = AppVersion;
        json["bridge"] = BridgeFolder;
        var text = json.ToJsonString(new JsonSerializerOptions { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
        // Beside the copy, not in it: a leftover inside would count as an edit.
        var part = Path.Combine(Path.GetDirectoryName(Path.GetDirectoryName(to))!, PartName);
        File.WriteAllText(part, text + "\n");
        try { File.Move(part, to, overwrite: true); }
        finally { File.Delete(part); }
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

    /// <summary>Deletes a leftover; what cannot be deleted now is deleted by the next run. A link is removed, not followed.</summary>
    private static void TryDelete(string dir)
    {
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Runs <paramref name="work"/> while no other terminal or app works on the same copy; its file errors name the copy.</summary>
    private static PcSkillInfo Locked(Target t, Func<PcSkillInfo> work)
    {
        var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(t.Copy.ToLowerInvariant())))[..16];
        using var mutex = new Mutex(false, @"Local\pwshCommander-skill-" + id);
        try
        {
            if (!mutex.WaitOne(TimeSpan.FromSeconds(10))) throw new IOException($"{t.Copy}: another terminal is working on it. Try again.");
        }
        // Its owner was killed: ours now, and Recover cleans up.
        catch (AbandonedMutexException) { }
        try { return work(); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { throw new IOException($"{t.Copy}: {ex.Message}", ex); }
        finally { mutex.ReleaseMutex(); }
    }
}
