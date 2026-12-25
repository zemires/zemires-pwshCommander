// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.ComponentModel;
using System.Runtime.InteropServices;

namespace PwshCommander.Azure.Auth;

/// <summary>Named secrets of the Windows user. Names compare without case.</summary>
internal interface ICredentialVault
{
    /// <summary>The entries whose name starts with <paramref name="prefix"/>.</summary>
    IReadOnlyList<(string Target, byte[] Secret)> Enumerate(string prefix);

    void Write(string target, string user, byte[] secret);

    /// <summary>False when there was no such entry.</summary>
    bool Delete(string target);
}

/// <summary>Generic credentials in Windows Credential Manager, kept on this PC only (they do not roam). Knows
/// nothing of Azure, so other plugins can take it over as it is.</summary>
internal sealed class WindowsCredentialVault : ICredentialVault
{
    /// <summary>CRED_MAX_CREDENTIAL_BLOB_SIZE.</summary>
    public const int MaxSecret = 5 * 512;

    const uint Generic = 1;
    const uint PersistLocalMachine = 2;
    const int NotFound = 1168;
    const int NoSuchLogonSession = 1312;

    [StructLayout(LayoutKind.Sequential)]
    struct Credential
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public long LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredEnumerateW", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr credentials);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", SetLastError = true)]
    static extern bool CredWrite(in Credential credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr buffer);

    public IReadOnlyList<(string Target, byte[] Secret)> Enumerate(string prefix)
    {
        if (!CredEnumerate(prefix + "*", 0, out var count, out var list))
        {
            var error = Marshal.GetLastPInvokeError();
            // A network logon has no credentials at all.
            if (error is NotFound or NoSuchLogonSession) return [];
            throw new IOException("Windows Credential Manager cannot be read: " + new Win32Exception(error).Message);
        }
        try
        {
            var found = new List<(string, byte[])>((int)count);
            for (var i = 0; i < count; i++)
            {
                var c = Marshal.PtrToStructure<Credential>(Marshal.ReadIntPtr(list, i * IntPtr.Size));
                if (c.Type != Generic) continue;
                var secret = new byte[c.BlobSize];
                if (secret.Length > 0) Marshal.Copy(c.Blob, secret, 0, secret.Length);
                found.Add((Marshal.PtrToStringUni(c.TargetName) ?? "", secret));
            }
            return found;
        }
        finally { CredFree(list); }
    }

    public void Write(string target, string user, byte[] secret)
    {
        if (secret.Length > MaxSecret) throw new ArgumentException($"At most {MaxSecret} bytes fit into an entry of Windows Credential Manager.", nameof(secret));
        var t = Marshal.StringToCoTaskMemUni(target);
        var u = Marshal.StringToCoTaskMemUni(user);
        var pinned = GCHandle.Alloc(secret, GCHandleType.Pinned);
        try
        {
            var c = new Credential
            {
                Type = Generic, TargetName = t, UserName = u, Persist = PersistLocalMachine,
                BlobSize = (uint)secret.Length, Blob = pinned.AddrOfPinnedObject(),
            };
            if (!CredWrite(c, 0))
                throw new IOException("Windows Credential Manager refused the entry: " + new Win32Exception(Marshal.GetLastPInvokeError()).Message);
        }
        finally
        {
            pinned.Free();
            Marshal.FreeCoTaskMem(t);
            Marshal.FreeCoTaskMem(u);
        }
    }

    public bool Delete(string target)
    {
        if (CredDelete(target, Generic, 0)) return true;
        var error = Marshal.GetLastPInvokeError();
        if (error is NotFound or NoSuchLogonSession) return false;
        throw new IOException("Windows Credential Manager cannot remove the entry: " + new Win32Exception(error).Message);
    }
}
