// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using Microsoft.VisualBasic.FileIO;

namespace PwshCommander.Bridge;

/// <summary>
/// -ReplaceOriginal of Convert-PcImage and Invoke-PcFfmpeg (API 1.12): the new file takes the original's place, the
/// original goes to the Recycle Bin, never deleted for good. The caller has written and verified a temporary file in
/// the same folder (so the last step is a rename); this copies the original's dates and attributes, recycles the
/// original, then renames the temporary file to the target.
/// </summary>
public static class MediaReplace
{
    private static readonly object Gate = new();

    /// <summary>Why a file there cannot be replaced (no Recycle Bin: network shares, removable drives…); null when it can.</summary>
    public static string? NoRecycleBin(string path)
    {
        var root = System.IO.Path.GetPathRoot(path);
        if (string.IsNullOrEmpty(root) || root.StartsWith(@"\\", StringComparison.Ordinal))
            return $"{System.IO.Path.GetFileName(path)} is on a network share, which has no Recycle Bin: not replaced (it would be deleted for good). Write the result to another file instead.";
        DriveType type;
        try { type = new DriveInfo(root).DriveType; }
        catch (Exception ex) when (ex is ArgumentException or IOException) { type = DriveType.Unknown; }
        return type == DriveType.Fixed
            ? null
            : $"{System.IO.Path.GetFileName(path)} is on a {Describe(type)} drive ({root.TrimEnd('\\')}), which has no Recycle Bin: not replaced (it would be deleted for good). Write the result to another file instead.";
    }

    private static string Describe(DriveType type) => type switch
    {
        DriveType.Network => "network",
        DriveType.Removable => "removable",
        DriveType.CDRom => "CD/DVD",
        DriveType.Ram => "RAM",
        _ => "kind of",
    };

    /// <summary>
    /// Replaces <paramref name="source"/> by <paramref name="part"/> (a verified temporary file next to it), as
    /// <paramref name="target"/>: the source's dates and attributes, the source to the Recycle Bin, then the rename.
    /// <paramref name="committed"/> runs once the original is in the Recycle Bin: from then on the caller must keep
    /// the temporary file, which is all there is. Throws, with nothing changed, when the original cannot be recycled.
    /// </summary>
    public static void Replace(string part, string source, string target, Action committed)
    {
        var original = new FileInfo(source);
        File.SetCreationTimeUtc(part, original.CreationTimeUtc);
        File.SetLastWriteTimeUtc(part, original.LastWriteTimeUtc);
        var attributes = original.Attributes & (FileAttributes.ReadOnly | FileAttributes.Hidden | FileAttributes.System | FileAttributes.Archive | FileAttributes.NotContentIndexed);
        lock (Gate)
        {
            // A read-only file is recycled as it is; its attributes come back on the new file.
            try { FileSystem.DeleteFile(source, UIOption.OnlyErrorDialogs, RecycleOption.SendToRecycleBin, UICancelOption.ThrowException); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or OperationCanceledException or System.Security.SecurityException)
            {
                throw new IOException($"{original.Name} could not be moved to the Recycle Bin, so it was not replaced: {ex.Message}", ex);
            }
        }
        if (File.Exists(source)) throw new IOException($"{original.Name} is still there after moving it to the Recycle Bin, so it was not replaced.");
        committed();
        try { File.Move(part, target, overwrite: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new IOException($"{original.Name} is in the Recycle Bin, but the new file could not be named {System.IO.Path.GetFileName(target)}: it is {part}. {ex.Message}", ex);
        }
        if (attributes != 0) File.SetAttributes(target, attributes);
    }

    /// <summary>How far a video's or audio's length may be from the expected one: a second, or 2 % when longer.</summary>
    public static bool DurationMatches(double expected, double actual) => Math.Abs(expected - actual) <= Math.Max(1.0, expected * 0.02);
}
