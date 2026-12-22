// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.S3.Config;

/// <summary>
/// The INI dialect of the AWS shared config and credentials files, read as the AWS CLI reads it: <c>[section]</c>
/// headers, <c>key = value</c> (names lower-cased), comments that start a line with <c>#</c> or <c>;</c> (or follow a
/// value after whitespace), and sub-sections: a key with an empty value followed by indented <c>key = value</c> lines,
/// stored as <c>parent.key</c> (<c>s3 =</c> then <c>  addressing_style = path</c> → <c>s3.addressing_style</c>).
/// A section that appears twice is merged, later values winning.
/// </summary>
public static class IniFile
{
    public static Dictionary<string, Dictionary<string, string>> Parse(string text)
    {
        var sections = new Dictionary<string, Dictionary<string, string>>(StringComparer.Ordinal);
        Dictionary<string, string>? current = null;
        string? parent = null;
        foreach (var raw in text.Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            var trimmed = line.Trim();
            if (trimmed.Length == 0 || trimmed[0] is '#' or ';') continue;
            if (trimmed[0] == '[')
            {
                var end = trimmed.IndexOf(']');
                if (end < 0) { current = null; continue; }
                var name = string.Join(' ', trimmed[1..end].Split(' ', StringSplitOptions.RemoveEmptyEntries));
                if (!sections.TryGetValue(name, out current)) sections[name] = current = new Dictionary<string, string>(StringComparer.Ordinal);
                parent = null;
                continue;
            }
            if (current == null) continue;
            var indented = line.Length > 0 && char.IsWhiteSpace(line[0]);
            var eq = trimmed.IndexOf('=');
            if (eq <= 0) continue;
            var key = trimmed[..eq].Trim().ToLowerInvariant();
            var value = StripComment(trimmed[(eq + 1)..]).Trim();
            if (indented && parent != null)
            {
                current[parent + "." + key] = value;
                continue;
            }
            if (value.Length == 0)
            {
                parent = key;
                continue;
            }
            parent = null;
            current[key] = value;
        }
        return sections;
    }

    /// <summary>A value without an inline comment: <c>#</c> or <c>;</c> after whitespace.</summary>
    static string StripComment(string value)
    {
        for (var i = 1; i < value.Length; i++)
            if (value[i] is '#' or ';' && char.IsWhiteSpace(value[i - 1])) return value[..i];
        return value;
    }
}
