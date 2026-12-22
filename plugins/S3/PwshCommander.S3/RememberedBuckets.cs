// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text.Json;
using System.Text.Json.Nodes;

namespace PwshCommander.S3;

/// <summary>
/// Buckets opened by path that ListBuckets did not return (a role without <c>s3:ListAllMyBuckets</c>, a bucket of
/// another account), per profile, so the profile's listing shows them next time. Kept in
/// <c>%LOCALAPPDATA%\pwshCommander\s3-buckets.json</c> (<c>PWSHCMD_S3_BUCKETS_FILE</c> overrides it):
/// <c>{"profile": [{"name": "b", "region": "eu-central-1"}]}</c>, names and regions only. Written atomically; a file
/// that cannot be read counts as empty and is replaced only by the next change.
/// </summary>
public sealed class RememberedBuckets(string file)
{
    static readonly Lazy<RememberedBuckets> shared = new(() => new RememberedBuckets(DefaultFile()));

    public static RememberedBuckets Shared => shared.Value;

    public sealed record Entry(string Name, string? Region);

    static readonly object gate = new();

    public string File => file;

    static string DefaultFile() =>
        Environment.GetEnvironmentVariable("PWSHCMD_S3_BUCKETS_FILE") is { Length: > 0 } f ? f
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "pwshCommander", "s3-buckets.json");

    Dictionary<string, List<Entry>> Read()
    {
        var all = new Dictionary<string, List<Entry>>(StringComparer.Ordinal);
        try
        {
            if (!System.IO.File.Exists(file)) return all;
            if (JsonNode.Parse(System.IO.File.ReadAllText(file)) is not JsonObject root) return all;
            foreach (var (profile, value) in root)
            {
                if (value is not JsonArray list) continue;
                var entries = new List<Entry>();
                foreach (var item in list)
                    if (item is JsonObject o && o["name"]?.GetValue<string>() is { Length: > 0 } name)
                        entries.Add(new Entry(name, o["region"] is JsonValue r && r.TryGetValue<string>(out var region) ? region : null));
                all[profile] = entries;
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { }
        return all;
    }

    void Write(Dictionary<string, List<Entry>> all)
    {
        var root = new JsonObject();
        foreach (var (profile, list) in all.OrderBy(p => p.Key, StringComparer.Ordinal))
        {
            if (list.Count == 0) continue;
            root[profile] = new JsonArray(list.OrderBy(e => e.Name, StringComparer.Ordinal)
                .Select(e => (JsonNode)new JsonObject { ["name"] = e.Name, ["region"] = e.Region }).ToArray());
        }
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var tmp = file + ".tmp";
        System.IO.File.WriteAllText(tmp, root.ToJsonString(new JsonSerializerOptions { WriteIndented = true }));
        System.IO.File.Move(tmp, file, overwrite: true);
    }

    public IReadOnlyList<Entry> For(string profile)
    {
        lock (gate) return Read().TryGetValue(profile, out var list) ? list : [];
    }

    public bool Contains(string profile, string bucket) => For(profile).Any(e => e.Name == bucket);

    public void Add(string profile, string bucket, string? region)
    {
        lock (gate)
        {
            var all = Read();
            if (!all.TryGetValue(profile, out var list)) all[profile] = list = [];
            var i = list.FindIndex(e => e.Name == bucket);
            if (i >= 0 && list[i].Region == region) return;
            if (i >= 0) list[i] = new Entry(bucket, region);
            else list.Add(new Entry(bucket, region));
            try { Write(all); }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* remembering is a convenience */ }
        }
    }

    public bool Remove(string profile, string bucket)
    {
        lock (gate)
        {
            var all = Read();
            if (!all.TryGetValue(profile, out var list) || list.RemoveAll(e => e.Name == bucket) == 0) return false;
            Write(all);
            return true;
        }
    }
}
