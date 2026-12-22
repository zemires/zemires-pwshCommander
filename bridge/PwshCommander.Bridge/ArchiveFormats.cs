// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.IO.Compression;

namespace PwshCommander.Bridge;

internal enum ArchiveKind { Zip, Tar, TarGz, TarBz2, TarXz, TarZst, SevenZip, Rar, Gz, Bz2, Xz, Zst }

/// <summary>
/// One archive format: its names and what can be done with it. SingleFile: a compressed file without a container,
/// shown as an archive with one entry.
/// </summary>
internal sealed record ArchiveFormat(ArchiveKind Kind, string Name, string[] Extensions, bool CanCreate = false, bool CanChange = false, bool SingleFile = false);

/// <summary>
/// The archive formats that open like folders. A file's name says that it is an archive (Enter, unpack, Find); its
/// first bytes say which format it is, so a renamed archive opens too. src/shared/archives.ts has the same extensions
/// (an integration test compares them).
/// </summary>
public static class ArchiveFormats
{
    internal static readonly ArchiveFormat[] All =
    [
        new(ArchiveKind.Zip, "zip", [".zip"], CanCreate: true, CanChange: true),
        new(ArchiveKind.Tar, "tar", [".tar"], CanCreate: true, CanChange: true),
        new(ArchiveKind.TarGz, "tar.gz", [".tar.gz", ".tgz"], CanCreate: true, CanChange: true),
        new(ArchiveKind.TarBz2, "tar.bz2", [".tar.bz2", ".tbz2", ".tbz"], CanCreate: true, CanChange: true),
        new(ArchiveKind.TarZst, "tar.zst", [".tar.zst", ".tzst"], CanCreate: true, CanChange: true),
        // SharpCompress has no xz encoder.
        new(ArchiveKind.TarXz, "tar.xz", [".tar.xz", ".txz"]),
        // Written archives are not solid: rewriting a solid one would make it grow, so 7z is only created.
        new(ArchiveKind.SevenZip, "7z", [".7z"], CanCreate: true),
        new(ArchiveKind.Rar, "rar", [".rar"]),
        new(ArchiveKind.Gz, "gz", [".gz"], CanCreate: true, SingleFile: true),
        new(ArchiveKind.Bz2, "bz2", [".bz2"], CanCreate: true, SingleFile: true),
        new(ArchiveKind.Zst, "zst", [".zst"], CanCreate: true, SingleFile: true),
        new(ArchiveKind.Xz, "xz", [".xz"], SingleFile: true),
    ];

    /// <summary>Every extension, longest first (".tar.gz" before ".gz").</summary>
    public static string[] Extensions { get; } =
        All.SelectMany(f => f.Extensions).OrderByDescending(e => e.Length).ThenBy(e => e, StringComparer.Ordinal).ToArray();

    internal static ArchiveFormat Of(ArchiveKind kind) => All.First(f => f.Kind == kind);

    private static string? ExtensionOf(string name)
    {
        foreach (var e in Extensions)
            if (name.EndsWith(e, StringComparison.OrdinalIgnoreCase)) return e;
        return null;
    }

    /// <summary>The format a file name stands for, or null.</summary>
    internal static ArchiveFormat? ByName(string fileName) =>
        ExtensionOf(fileName) is { } e ? All.First(f => f.Extensions.Contains(e)) : null;

    /// <summary>A name that is an archive's by its extension.</summary>
    internal static bool IsArchiveName(string fileName) => ExtensionOf(fileName) is not null;

    /// <summary>The file name without its (compound) archive extension: backup.tar.gz → backup.</summary>
    internal static string BaseName(string fileName)
    {
        var name = Path.GetFileName(fileName);
        return ExtensionOf(name) is { } e ? name[..^e.Length] : Path.GetFileNameWithoutExtension(name);
    }

    /// <summary>The format of a file by its content (and its name, where the content leaves it open), or null.</summary>
    internal static ArchiveFormat? BySignature(string file)
    {
        var byName = ByName(file);
        var head = new byte[512];
        int n;
        using (var fs = ArchivePath.OpenFile(file)) n = fs.ReadAtLeast(head, head.Length, throwOnEndOfStream: false);
        bool Is(params byte[] sig) => n >= sig.Length && head.AsSpan(0, sig.Length).SequenceEqual(sig);

        if (Is(0x50, 0x4B, 3, 4) || Is(0x50, 0x4B, 5, 6)) return Of(ArchiveKind.Zip);
        if (Is(0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C)) return Of(ArchiveKind.SevenZip);
        if (Is(0x52, 0x61, 0x72, 0x21, 0x1A, 7)) return Of(ArchiveKind.Rar);
        (ArchiveKind Single, ArchiveKind Tar)? packed =
            Is(0x1F, 0x8B) ? (ArchiveKind.Gz, ArchiveKind.TarGz)
            : Is(0x42, 0x5A, 0x68) ? (ArchiveKind.Bz2, ArchiveKind.TarBz2)
            : Is(0xFD, 0x37, 0x7A, 0x58, 0x5A, 0) ? (ArchiveKind.Xz, ArchiveKind.TarXz)
            : Is(0x28, 0xB5, 0x2F, 0xFD) ? (ArchiveKind.Zst, ArchiveKind.TarZst)
            : null;
        if (packed is { } p) return Of(byName?.Kind == p.Tar || HoldsTar(file, p.Single) ? p.Tar : p.Single);
        if (IsTarHeader(head.AsSpan(0, n))) return Of(ArchiveKind.Tar);
        // An empty tar is only zero blocks; a zip may have something before its first entry (self-extracting).
        if (byName?.Kind == ArchiveKind.Tar && n == 512 && head.All(b => b == 0)) return byName;
        return byName?.Kind == ArchiveKind.Zip ? byName : null;
    }

    private static bool HoldsTar(string file, ArchiveKind single)
    {
        try
        {
            using var s = Decompress.Open(ArchivePath.OpenFile(file), single);
            var head = new byte[512];
            return s.ReadAtLeast(head, head.Length, throwOnEndOfStream: false) == 512 && IsTarHeader(head);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { return false; } // reading it reports the damage
    }

    /// <summary>A tar header block by its checksum: old tars have no "ustar" mark.</summary>
    internal static bool IsTarHeader(ReadOnlySpan<byte> h)
    {
        if (h.Length < 512 || h[0] == 0) return false;
        long sum = 0;
        for (var i = 0; i < 512; i++) sum += i is >= 148 and < 156 ? 32 : h[i];
        long stated = 0;
        var digits = 0;
        for (var i = 148; i < 156; i++)
        {
            if (h[i] is >= (byte)'0' and <= (byte)'7') { stated = stated * 8 + (h[i] - '0'); digits++; }
            else if (digits > 0) break;
            else if (h[i] != ' ') return false;
        }
        return digits > 0 && stated == sum;
    }
}

/// <summary>Decompressed content of gzip, bzip2, xz and zstd files. Disposing the stream closes the file.</summary>
internal static class Decompress
{
    /// <summary>Opens the compressed content of source; kind is a single-file or a compressed tar kind.</summary>
    public static Stream Open(Stream source, ArchiveKind kind)
    {
        try
        {
            return kind switch
            {
                ArchiveKind.Gz or ArchiveKind.TarGz => new GzipContent(source),
                ArchiveKind.Bz2 or ArchiveKind.TarBz2 => SharpStreams.ReadBz2(source),
                ArchiveKind.Xz or ArchiveKind.TarXz => SharpStreams.ReadXz(source),
                ArchiveKind.Zst or ArchiveKind.TarZst => SharpStreams.ReadZst(source),
                _ => source,
            };
        }
        catch
        {
            source.Dispose();
            throw;
        }
    }
}
