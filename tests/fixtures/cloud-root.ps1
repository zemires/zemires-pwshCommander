# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Makes -Path a real cloud folder (Windows Cloud Files API) with -Items (separated by ;, folders end in \, parents
# first): folders are placeholders as OneDrive's are, files are online-only placeholders of 100 bytes.
# No provider runs for it, so listing works while reading such a file fails: a test sees whether something tried to
# download one. -Unregister makes it an ordinary folder again (before deleting it).
param([Parameter(Mandatory)][string]$Path, [string]$Items = '', [switch]$Unregister)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class CloudRoot
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Registration
    {
        public uint StructSize;
        [MarshalAs(UnmanagedType.LPWStr)] public string ProviderName;
        [MarshalAs(UnmanagedType.LPWStr)] public string ProviderVersion;
        public IntPtr SyncRootIdentity; public uint SyncRootIdentityLength;
        public IntPtr FileIdentity; public uint FileIdentityLength;
        public Guid ProviderId;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Policies
    {
        public uint StructSize;
        public ushort Hydration, HydrationModifier, Population, PopulationModifier;
        public uint InSync, HardLink, PlaceholderManagement;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Placeholder
    {
        [MarshalAs(UnmanagedType.LPWStr)] public string Name;
        public long Created, Accessed, Written, Changed;
        public uint Attributes;
        public long Size;
        public IntPtr Identity; public uint IdentityLength;
        public uint Flags;
        public int Result;
        public long Usn;
    }

    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void CfRegisterSyncRoot(string path, in Registration registration, in Policies policies, uint flags);
    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void CfCreatePlaceholders(string folder, [In, Out] Placeholder[] items, uint count, uint flags, out uint processed);
    [DllImport("cldapi.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    public static extern void CfUnregisterSyncRoot(string path);

    public static void Register(string path)
    {
        var r = new Registration { ProviderName = "pwshCommander tests", ProviderVersion = "1", ProviderId = Guid.NewGuid() };
        r.StructSize = (uint)Marshal.SizeOf<Registration>();
        // Full hydration; always full population: a listing never asks the (missing) provider.
        var p = new Policies { Hydration = 2, Population = 3 };
        p.StructSize = (uint)Marshal.SizeOf<Policies>();
        CfRegisterSyncRoot(path, r, p, 0);
    }

    public static void Add(string folder, string name, bool isFolder)
    {
        var id = Marshal.StringToHGlobalUni(name);
        try
        {
            var now = DateTime.UtcNow.ToFileTimeUtc();
            var items = new[] { new Placeholder {
                Name = name, Created = now, Accessed = now, Written = now, Changed = now,
                Attributes = isFolder ? 0x10u : 0x20u, Size = isFolder ? 0 : 100,
                Identity = id, IdentityLength = (uint)name.Length * 2,
                Flags = 3, // no population on demand, in sync
            } };
            CfCreatePlaceholders(folder, items, 1, 0, out _);
            Marshal.ThrowExceptionForHR(items[0].Result);
        }
        finally { Marshal.FreeHGlobal(id); }
    }
}
'@
if ($Unregister) { [CloudRoot]::CfUnregisterSyncRoot($Path); return }
[CloudRoot]::Register($Path)
foreach ($item in $Items.Split(';', [StringSplitOptions]::RemoveEmptyEntries)) {
    $full = Join-Path $Path $item.TrimEnd('\')
    [CloudRoot]::Add((Split-Path $full), (Split-Path $full -Leaf), $item.EndsWith('\'))
}
