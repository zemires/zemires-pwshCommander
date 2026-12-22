// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Runtime.InteropServices;

namespace PwshCommander.Bridge;

/// <summary>
/// Free and total size of the volume holding a file-system folder (the panel header's drive space, issue #141).
/// GetDiskFreeSpaceEx takes any folder, so it works for UNC shares too, which DriveInfo refuses.
/// </summary>
internal static class DiskSpace
{
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetDiskFreeSpaceExW(string directory, out ulong freeToCaller, out ulong total, out ulong totalFree);

    /// <summary>
    /// <c>{free, used, total}</c> in bytes for the folder's volume (free: what the user may still write, so quotas
    /// count), or null when it cannot be had (no such folder, not a disk).
    /// </summary>
    public static object? Of(string? folder)
    {
        if (string.IsNullOrEmpty(folder) || !OperatingSystem.IsWindows()) return null;
        // A UNC name needs its trailing backslash.
        var dir = folder.EndsWith('\\') ? folder : folder + "\\";
        if (!GetDiskFreeSpaceExW(dir, out var free, out var total, out var totalFree) || total == 0) return null;
        return new { free = (long)free, used = (long)(total - totalFree), total = (long)total };
    }
}
