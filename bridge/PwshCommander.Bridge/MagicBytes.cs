// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Bridge;

/// <summary>
/// What a file is from its first bytes (the explain viewer's generic facts, #174): the common signatures of images,
/// media, archives, documents and executables. Untrusted input: only reads within the given bytes.
/// </summary>
internal static class MagicBytes
{
    private sealed record Sig(int Offset, byte[] Bytes, string Name);

    private static Sig S(int offset, string hex, string name) => new(offset, Convert.FromHexString(hex.Replace(" ", "")), name);
    private static Sig A(int offset, string ascii, string name) => new(offset, System.Text.Encoding.Latin1.GetBytes(ascii), name);

    // Longer (more specific) signatures first where they share a prefix.
    private static readonly Sig[] Signatures =
    [
        S(0, "89 50 4E 47 0D 0A 1A 0A", "PNG image"),
        S(0, "FF D8 FF", "JPEG image"),
        A(0, "GIF87a", "GIF image"),
        A(0, "GIF89a", "GIF image"),
        A(0, "II*\0", "TIFF image (or a TIFF-based camera raw)"),
        A(0, "MM\0*", "TIFF image (or a TIFF-based camera raw)"),
        A(0, "FUJIFILMCCD-RAW", "Fujifilm RAF camera raw"),
        A(0, "8BPS", "Photoshop document"),
        S(0, "FF 0A", "JPEG XL image"),
        S(0, "00 00 00 0C 4A 58 4C 20 0D 0A 87 0A", "JPEG XL image"),
        S(0, "00 00 01 00", "Windows icon"),
        A(0, "DDS ", "DirectDraw surface"),
        A(0, "%PDF-", "PDF document"),
        A(0, "%!PS", "PostScript document"),
        A(0, "{\\rtf", "Rich Text document"),
        A(0, "<?xml", "XML document"),
        S(0, "D0 CF 11 E0 A1 B1 1A E1", "Compound File (legacy Office document, MSI or Outlook message)"),
        S(0, "50 4B 03 04", "ZIP archive (or a ZIP-based document)"),
        S(0, "50 4B 05 06", "ZIP archive (empty)"),
        S(0, "37 7A BC AF 27 1C", "7-Zip archive"),
        A(0, "Rar!\u001A\u0007", "RAR archive"),
        S(0, "1F 8B", "gzip archive"),
        A(0, "BZh", "bzip2 archive"),
        S(0, "FD 37 7A 58 5A 00", "xz archive"),
        S(0, "28 B5 2F FD", "Zstandard archive"),
        A(0, "MSCF", "Cabinet archive"),
        A(257, "ustar", "tar archive"),
        A(0x8001, "CD001", "ISO 9660 disc image"),
        A(0, "vhdxfile", "Hyper-V virtual disk (VHDX)"),
        A(0, "conectix", "Virtual PC virtual disk (VHD)"),
        A(0, "MZ", "Windows executable (PE)"),
        S(0, "7F 45 4C 46", "ELF executable"),
        S(0, "CF FA ED FE", "Mach-O executable"),
        S(0, "CA FE BA BE", "Java class or Mach-O universal binary"),
        S(0, "00 61 73 6D", "WebAssembly module"),
        S(0, "4C 00 00 00 01 14 02 00", "Windows shortcut"),
        A(0, "SQLite format 3\0", "SQLite database"),
        S(0, "03 D9 A2 9A", "KeePass database"),
        A(0, "regf", "Windows registry hive"),
        A(0, "ElfFile\0", "Windows event log (EVTX)"),
        A(0, "MDMP", "Windows minidump"),
        A(0, "ID3", "MP3 audio"),
        S(0, "FF FB", "MP3 audio"),
        A(0, "fLaC", "FLAC audio"),
        A(0, "OggS", "Ogg media"),
        S(0, "1A 45 DF A3", "Matroska / WebM video"),
        A(0, "wOFF", "WOFF font"),
        A(0, "wOF2", "WOFF2 font"),
        A(0, "OTTO", "OpenType font"),
        S(0, "00 01 00 00 00", "TrueType font"),
        A(0, "-----BEGIN ", "PEM text (keys or certificates)"),
    ];

    /// <summary>The format's name, or null when no signature matches.</summary>
    public static string? Detect(ReadOnlySpan<byte> head)
    {
        // RIFF and ISO base media containers name their content further in.
        if (head.Length >= 12 && head[..4].SequenceEqual("RIFF"u8))
        {
            var form = head.Slice(8, 4);
            if (form.SequenceEqual("WEBP"u8)) return "WebP image";
            if (form.SequenceEqual("WAVE"u8)) return "WAV audio";
            if (form.SequenceEqual("AVI "u8)) return "AVI video";
            return "RIFF container";
        }
        if (head.Length >= 12 && head.Slice(4, 4).SequenceEqual("ftyp"u8))
        {
            var brand = System.Text.Encoding.Latin1.GetString(head.Slice(8, 4)).Trim();
            return brand switch
            {
                "heic" or "heix" or "hevc" or "heim" or "heis" => "HEIF image (HEVC)",
                "mif1" or "msf1" => "HEIF image",
                "avif" or "avis" => "AVIF image",
                "crx" => "Canon CR3 camera raw",
                "qt" => "QuickTime video",
                "M4A" or "M4B" => "MPEG-4 audio",
                "3gp4" or "3gp5" or "3g2a" => "3GPP video",
                _ => "MPEG-4 media",
            };
        }
        foreach (var s in Signatures)
        {
            if (head.Length >= s.Offset + s.Bytes.Length && head.Slice(s.Offset, s.Bytes.Length).SequenceEqual(s.Bytes))
                return s.Name;
        }
        return null;
    }

    /// <summary>How many bytes <see cref="Detect"/> may look at (ISO 9660's signature is at 0x8001).</summary>
    public const int HeadLength = 0x8001 + 5;
}
