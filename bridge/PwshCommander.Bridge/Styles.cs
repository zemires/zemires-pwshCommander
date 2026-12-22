// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;
using System.Globalization;
using System.Management.Automation;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace PwshCommander.Bridge;

/// <summary>
/// A file's style in the panels (#197; Register-PcColor): a colour and text attributes, each optional (null = not
/// set by this rule). <c>c</c> is a colour name (design-system tags: yellow, orange, red, pink, purple, green, blue;
/// ANSI names: brightRed…), <c>#rrggbb</c>, <c>ansi:N</c> (0–15, the terminal palette) or <c>default</c> (reset).
/// </summary>
public sealed record PcStyle(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? c = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? b = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? i = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? d = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? s = null)
{
    [JsonIgnore]
    public bool IsEmpty => c is null && b is null && i is null && d is null && s is null;

    /// <summary>Per property, <paramref name="later"/> wins where it sets something.</summary>
    public PcStyle Merge(PcStyle? later) =>
        later is null ? this : new PcStyle(later.c ?? c, later.b ?? b, later.i ?? i, later.d ?? d, later.s ?? s);

    private static readonly HashSet<string> Names = new(StringComparer.OrdinalIgnoreCase)
    {
        "yellow", "orange", "red", "pink", "purple", "green", "blue", "default",
    };

    private static readonly string[] Ansi =
    [
        "black", "darkRed", "darkGreen", "darkYellow", "darkBlue", "darkMagenta", "darkCyan", "gray",
        "darkGray", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "white",
    ];

    private static readonly Regex Hex = new("^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$", RegexOptions.CultureInvariant);

    /// <summary>
    /// A rule's result as a style: null/'' = none; a string (colour name, hex, escape sequence); a hashtable or
    /// object with Color, Bold, Italic, Dim, Strike (Color itself a name, hex or escape string). Throws on a value
    /// it does not understand, with the reason.
    /// </summary>
    public static PcStyle? From(object? value)
    {
        value = value is PSObject p && p.BaseObject is not PSCustomObject ? p.BaseObject : value;
        switch (value)
        {
            case null:
                return null;
            case string str:
                return string.IsNullOrWhiteSpace(str) ? null : FromString(str);
            case IDictionary dict:
                return FromProps(k => dict.Contains(k) ? dict[k] : Find(dict, k));
            case PSObject pso:
                return FromProps(k => pso.Properties[k]?.Value);
            default:
                throw new ArgumentException($"'{value}' is not a style: give a colour (yellow, #ffaa00, an escape sequence) or @{{Color; Bold; Italic; Dim; Strike}}.");
        }
    }

    private static object? Find(IDictionary dict, string key)
    {
        foreach (DictionaryEntry e in dict)
            if (string.Equals(e.Key?.ToString(), key, StringComparison.OrdinalIgnoreCase)) return e.Value;
        return null;
    }

    private static PcStyle? FromProps(Func<string, object?> get)
    {
        var color = get("Color");
        var baseStyle = color is null ? new PcStyle() : From(color) ?? new PcStyle();
        var r = baseStyle.Merge(new PcStyle(null, Flag(get("Bold")), Flag(get("Italic")), Flag(get("Dim")), Flag(get("Strike"))));
        return r.IsEmpty ? null : r;
    }

    private static bool? Flag(object? v)
    {
        v = v is PSObject p ? p.BaseObject : v;
        return v is null ? null : LanguagePrimitives.IsTrue(v);
    }

    /// <summary>A colour name, hex, or text with SGR escape sequences (only the sequences count).</summary>
    public static PcStyle FromString(string text)
    {
        var t = text.Trim();
        if (t.Contains('\u001b')) return FromSgr(t);
        if (Names.Contains(t)) return new PcStyle(t.ToLowerInvariant());
        var ansi = Array.FindIndex(Ansi, a => string.Equals(a, t, StringComparison.OrdinalIgnoreCase));
        if (ansi >= 0) return new PcStyle($"ansi:{ansi}");
        var m = Hex.Match(t);
        if (m.Success) return new PcStyle("#" + Expand(m.Groups[1].Value).ToLowerInvariant());
        throw new ArgumentException($"'{text}' is not a colour: use yellow, orange, red, pink, purple, green, blue, an ANSI name (brightRed…), #rrggbb or an escape sequence.");
    }

    /// <summary>
    /// <see cref="FromString"/> without throwing (Set-PcColor: an exception would reach $Error, which the loader
    /// reports too): null and the style, or the reason the text is no colour.
    /// </summary>
    public static string? TryParse(string text, out PcStyle? style)
    {
        try
        {
            style = FromString(text);
            return null;
        }
        catch (ArgumentException e)
        {
            style = null;
            return e.Message;
        }
    }

    private static string Expand(string hex) => hex.Length == 3 ? string.Concat(hex.Select(ch => $"{ch}{ch}")) : hex;

    private static readonly Regex Sgr = new("\u001b\\[([0-9;:]*)m", RegexOptions.CultureInvariant);

    /// <summary>SGR sequences: 1 bold, 2 dim, 3 italic, 9 strike (22/23/29 off), 30–37 90–97 38;5;n 38;2;r;g;b 39.</summary>
    public static PcStyle FromSgr(string text)
    {
        var st = new PcStyle();
        foreach (Match m in Sgr.Matches(text))
        {
            var parts = m.Groups[1].Value.Length == 0 ? [0] : m.Groups[1].Value.Split(';', ':').Select(x => int.TryParse(x, NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : -1).ToArray();
            for (var k = 0; k < parts.Length; k++)
            {
                var n = parts[k];
                switch (n)
                {
                    case 0: st = new PcStyle("default", false, false, false, false); break;
                    case 1: st = st with { b = true }; break;
                    case 2: st = st with { d = true }; break;
                    case 3: st = st with { i = true }; break;
                    case 9: st = st with { s = true }; break;
                    case 22: st = st with { b = false, d = false }; break;
                    case 23: st = st with { i = false }; break;
                    case 29: st = st with { s = false }; break;
                    case 39: st = st with { c = "default" }; break;
                    case >= 30 and <= 37: st = st with { c = $"ansi:{n - 30}" }; break;
                    case >= 90 and <= 97: st = st with { c = $"ansi:{n - 90 + 8}" }; break;
                    case 38 when k + 2 < parts.Length && parts[k + 1] == 5:
                        st = st with { c = Color256(parts[k + 2]) };
                        k += 2;
                        break;
                    case 38 when k + 4 < parts.Length && parts[k + 1] == 2:
                        st = st with { c = Rgb(parts[k + 2], parts[k + 3], parts[k + 4]) };
                        k += 4;
                        break;
                    // Backgrounds and the rest: a file's style has no background.
                    case 48 when k + 1 < parts.Length:
                        k += parts[k + 1] == 5 ? 2 : parts[k + 1] == 2 ? 4 : 0;
                        break;
                }
            }
        }
        return st;
    }

    private static string Rgb(int r, int g, int b) =>
        $"#{Math.Clamp(r, 0, 255):x2}{Math.Clamp(g, 0, 255):x2}{Math.Clamp(b, 0, 255):x2}";

    /// <summary>The 256-colour palette: 0–15 the terminal's, 16–231 the 6×6×6 cube, 232–255 greys.</summary>
    private static string Color256(int n)
    {
        if (n is >= 0 and < 16) return $"ansi:{n}";
        if (n is >= 16 and <= 231)
        {
            n -= 16;
            int Level(int v) => v == 0 ? 0 : 55 + v * 40;
            return Rgb(Level(n / 36), Level(n / 6 % 6), Level(n % 6));
        }
        var grey = 8 + (Math.Clamp(n, 232, 255) - 232) * 10;
        return Rgb(grey, grey, grey);
    }
}
