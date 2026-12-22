// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

namespace PwshCommander.Bridge;

/// <summary>
/// Windows shortcuts (.lnk): where one points, so Enter on a shortcut to a folder opens that folder in the panel
/// instead of Explorer (#134). IShellLinkW reads the file only; the link is never resolved (no search, no UI).
/// </summary>
public static class Shortcut
{
    /// <summary>
    /// The shortcut's target and what it is: <c>folder</c>, <c>file</c>, <c>missing</c> (a path that does not
    /// exist) or <c>other</c> (no file-system path: a virtual folder such as This PC, a URL, an MSI advertised link).
    /// </summary>
    public sealed record Info(string? Target, string Kind);

    public static Info Read(string path)
    {
        if (!File.Exists(path)) throw new FileNotFoundException($"Cannot find '{path}'.");
        var target = TargetPath(path);
        if (string.IsNullOrEmpty(target)) return new Info(null, "other");
        target = Environment.ExpandEnvironmentVariables(target);
        if (Directory.Exists(target)) return new Info(target, "folder");
        if (File.Exists(target)) return new Info(target, "file");
        return new Info(target, "missing");
    }

    /// <summary>The target's file-system path, null when it has none.</summary>
    public static string? TargetPath(string path)
    {
        var link = (IShellLinkW)new ShellLink();
        try
        {
            ((IPersistFile)link).Load(path, 0); // STGM_READ
            var buf = new StringBuilder(32768);
            // S_FALSE (no path) leaves the buffer empty. A mapped drive stays a drive letter, as the user made it.
            link.GetPath(buf, buf.Capacity, IntPtr.Zero, 0);
            var target = buf.ToString();
            return target.Length == 0 ? null : target;
        }
        finally
        {
            Marshal.FinalReleaseComObject(link);
        }
    }

    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    private class ShellLink { }

    [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellLinkW
    {
        [PreserveSig] int GetPath([MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszFile, int cch, IntPtr pfd, uint fFlags);
        void GetIDList(out IntPtr ppidl);
        void SetIDList(IntPtr pidl);
        void GetDescription([MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszName, int cch);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszDir, int cch);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string pszDir);
        void GetArguments([MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszArgs, int cch);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string pszArgs);
        void GetHotkey(out short pwHotkey);
        void SetHotkey(short wHotkey);
        void GetShowCmd(out int piShowCmd);
        void SetShowCmd(int iShowCmd);
        void GetIconLocation([MarshalAs(UnmanagedType.LPWStr)] StringBuilder pszIconPath, int cch, out int piIcon);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string pszIconPath, int iIcon);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string pszPathRel, uint dwReserved);
        void Resolve(IntPtr hwnd, uint fFlags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string pszFile);
    }
}
