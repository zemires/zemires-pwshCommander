// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Text;

namespace PwshCommander.Bridge;

/// <summary>
/// The text of a file's first bytes for the viewer: UTF-8, UTF-16 and UTF-32 by their byte order mark, UTF-16 without
/// one when the bytes read as text that way, else UTF-8. Anything else with a NUL byte near its start is binary.
/// </summary>
internal static class TextDecode
{
    /// <summary>How many bytes are looked at to tell text from binary.</summary>
    private const int SampleLength = 8000;

    /// <summary>The text, or null for binary content. <paramref name="cut"/>: the file goes on after these bytes.</summary>
    public static string? Text(ReadOnlySpan<byte> bytes, bool cut)
    {
        if (Detect(bytes, cut) is not var (encoding, bom)) return null;
        var body = bytes[bom..];
        // Without the flush, a character the cut went through is left out instead of shown as U+FFFD.
        var decoder = encoding.GetDecoder();
        var chars = new char[encoding.GetMaxCharCount(body.Length)];
        var n = decoder.GetChars(body, chars, flush: !cut);
        return new string(chars, 0, n);
    }

    private static (Encoding encoding, int bom)? Detect(ReadOnlySpan<byte> b, bool cut)
    {
        // UTF-32 LE first: its mark starts with UTF-16 LE's.
        if (b.StartsWith((ReadOnlySpan<byte>)[0xFF, 0xFE, 0, 0])) return (Encoding.UTF32, 4);
        if (b.StartsWith((ReadOnlySpan<byte>)[0, 0, 0xFE, 0xFF])) return (new UTF32Encoding(bigEndian: true, byteOrderMark: true), 4);
        if (b.StartsWith((ReadOnlySpan<byte>)[0xFF, 0xFE])) return (Encoding.Unicode, 2);
        if (b.StartsWith((ReadOnlySpan<byte>)[0xFE, 0xFF])) return (Encoding.BigEndianUnicode, 2);
        var bom = b.StartsWith((ReadOnlySpan<byte>)[0xEF, 0xBB, 0xBF]) ? 3 : 0;
        var sample = b[..Math.Min(b.Length, SampleLength)];
        if (!sample.Contains((byte)0)) return (Encoding.UTF8, bom);
        // UTF-16 has two bytes a unit: a whole file of an odd length is something else.
        if (bom > 0 || (!cut && b.Length % 2 != 0)) return null;
        int le = Utf16Score(sample, bigEndian: false), be = Utf16Score(sample, bigEndian: true);
        if (le < 0 && be < 0) return null;
        return (le >= be ? Encoding.Unicode : Encoding.BigEndianUnicode, 0);
    }

    /// <summary>
    /// How many ASCII characters the bytes hold as UTF-16, or -1 when they are not text that way: a control
    /// character, half a surrogate pair, a code point that is not assigned, or under 5 % ASCII (the spaces and line
    /// breaks of any text; the wrong byte order turns ASCII into rare CJK characters).
    /// </summary>
    private static int Utf16Score(ReadOnlySpan<byte> b, bool bigEndian)
    {
        var units = b.Length / 2;
        var ascii = 0;
        char At(ReadOnlySpan<byte> s, int i) => (char)(bigEndian ? (s[2 * i] << 8) | s[2 * i + 1] : s[2 * i] | (s[2 * i + 1] << 8));
        for (var i = 0; i < units; i++)
        {
            var c = At(b, i);
            if (c is '\t' or '\n' or '\r' or '\f' or '\x1b' or (>= ' ' and <= '~')) { ascii++; continue; }
            UnicodeCategory category;
            if (char.IsSurrogate(c))
            {
                // A pair the sample's end went through says nothing.
                if (char.IsHighSurrogate(c) && i == units - 1) break;
                if (!char.IsHighSurrogate(c) || !char.IsLowSurrogate(At(b, i + 1))) return -1;
                category = CharUnicodeInfo.GetUnicodeCategory(char.ConvertToUtf32(c, At(b, ++i)));
            }
            else category = CharUnicodeInfo.GetUnicodeCategory(c);
            if (category is UnicodeCategory.Control or UnicodeCategory.OtherNotAssigned) return -1;
        }
        return ascii > 0 && ascii * 20 >= units ? ascii : -1;
    }
}
