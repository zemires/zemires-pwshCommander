// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// A drag source's data object with virtual files, as classic Outlook offers attachments: FileGroupDescriptorW and
// FileContents (an IStream, HGLOBAL or a compound file per item), for the Drop: drive's integration test
// (tests/int/drops.int.test.ts). Compiled with Add-Type in a pwsh of its own (dropSource.ps1),
// which marshals it for another process, as the app does with a dropped data object, and prints the marshal data.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Threading;

public sealed class PcTestDropSource : IDataObject
{
    public sealed class Item
    {
        public string Name;
        public byte[] Data;        // null: a folder
        public string Medium;      // stream | hglobal | storage
    }

    private readonly List<Item> _items;
    private static readonly short CfDescriptor = (short)RegisterClipboardFormatW("FileGroupDescriptorW");
    private static readonly short CfContents = (short)RegisterClipboardFormatW("FileContents");

    /// <summary>FileContents requests, "index:medium", for the test to check.</summary>
    public readonly List<string> Calls = new List<string>();

    public PcTestDropSource(List<Item> items) { _items = items; }

    /// <summary>The object <see cref="Serve"/> made.</summary>
    public static PcTestDropSource Current;

    /// <summary>
    /// Makes the source on a thread of the multithreaded apartment (so calls from another process need no message
    /// loop here) and returns its marshal data.
    /// </summary>
    public static string Serve(Item[] items) =>
        System.Threading.Tasks.Task.Run(() =>
        {
            Current = new PcTestDropSource(new List<Item>(items));
            return Current.MarshalForProcess();
        }).GetAwaiter().GetResult();

    public void GetData(ref FORMATETC format, out STGMEDIUM medium)
    {
        medium = new STGMEDIUM();
        if (format.cfFormat == CfDescriptor && (format.tymed & TYMED.TYMED_HGLOBAL) != 0)
        {
            medium.tymed = TYMED.TYMED_HGLOBAL;
            medium.unionmember = HGlobal(Descriptor());
            return;
        }
        if (format.cfFormat == CfContents && format.lindex >= 0 && format.lindex < _items.Count && _items[format.lindex].Data != null)
        {
            var item = _items[format.lindex];
            lock (Calls) Calls.Add(format.lindex + ":" + item.Medium);
            if (item.Medium == "hglobal" && (format.tymed & TYMED.TYMED_HGLOBAL) != 0)
            {
                medium.tymed = TYMED.TYMED_HGLOBAL;
                medium.unionmember = HGlobal(item.Data);
                return;
            }
            if (item.Medium == "storage" && (format.tymed & TYMED.TYMED_ISTORAGE) != 0)
            {
                medium.tymed = TYMED.TYMED_ISTORAGE;
                medium.unionmember = Storage(item.Data);
                return;
            }
            if ((format.tymed & TYMED.TYMED_ISTREAM) != 0)
            {
                IStream s;
                Marshal.ThrowExceptionForHR(CreateStreamOnHGlobal(IntPtr.Zero, true, out s));
                s.Write(item.Data, item.Data.Length, IntPtr.Zero);
                s.Seek(0, 0, IntPtr.Zero);
                medium.tymed = TYMED.TYMED_ISTREAM;
                medium.unionmember = Marshal.GetComInterfaceForObject(s, typeof(IStream));
                Marshal.ReleaseComObject(s);
                return;
            }
        }
        Marshal.ThrowExceptionForHR(unchecked((int)0x80040064)); // DV_E_FORMATETC
    }

    private byte[] Descriptor()
    {
        var bytes = new byte[4 + _items.Count * 592];
        BitConverter.GetBytes(_items.Count).CopyTo(bytes, 0);
        var time = new DateTime(2026, 12, 1, 10, 0, 0, DateTimeKind.Utc).ToFileTimeUtc();
        for (var i = 0; i < _items.Count; i++)
        {
            var o = 4 + i * 592;
            var item = _items[i];
            uint flags = 0x80000000 | 0x4 | 0x20; // FD_UNICODE | FD_ATTRIBUTES | FD_WRITESTIME
            if (item.Data != null) flags |= 0x40; // FD_FILESIZE
            BitConverter.GetBytes(flags).CopyTo(bytes, o);
            BitConverter.GetBytes(item.Data == null ? 0x10u : 0x20u).CopyTo(bytes, o + 36);
            BitConverter.GetBytes(time).CopyTo(bytes, o + 56);
            var size = item.Data == null ? 0L : item.Data.LongLength;
            BitConverter.GetBytes((uint)(size >> 32)).CopyTo(bytes, o + 64);
            BitConverter.GetBytes((uint)size).CopyTo(bytes, o + 68);
            var name = Encoding.Unicode.GetBytes(item.Name);
            Array.Copy(name, 0, bytes, o + 72, Math.Min(name.Length, 518));
        }
        return bytes;
    }

    private static IntPtr HGlobal(byte[] data)
    {
        var h = Marshal.AllocHGlobal(Math.Max(1, data.Length));
        Marshal.Copy(data, 0, h, data.Length);
        return h;
    }

    /// <summary>A compound file in memory with one stream "body" holding the data.</summary>
    private static IntPtr Storage(byte[] data)
    {
        ILockBytes bytes;
        Marshal.ThrowExceptionForHR(CreateILockBytesOnHGlobal(IntPtr.Zero, true, out bytes));
        IntPtr storage;
        Marshal.ThrowExceptionForHR(StgCreateDocfileOnILockBytes(bytes, 0x1000 | 0x2 | 0x10, 0, out storage));
        var stg = (IStorageMin)Marshal.GetObjectForIUnknown(storage);
        IStream body;
        Marshal.ThrowExceptionForHR(stg.CreateStream("body", 0x1000 | 0x2 | 0x10, 0, 0, out body));
        body.Write(data, data.Length, IntPtr.Zero);
        Marshal.ReleaseComObject(body);
        Marshal.ThrowExceptionForHR(stg.Commit(0));
        Marshal.ReleaseComObject(stg);
        return storage;
    }

    public int QueryGetData(ref FORMATETC format) =>
        format.cfFormat == CfDescriptor || format.cfFormat == CfContents ? 0 : unchecked((int)0x80040064);

    public void GetDataHere(ref FORMATETC format, ref STGMEDIUM medium) => throw new NotImplementedException();
    public int GetCanonicalFormatEtc(ref FORMATETC formatIn, out FORMATETC formatOut) { formatOut = formatIn; return unchecked((int)0x80004001); }
    public void SetData(ref FORMATETC formatIn, ref STGMEDIUM medium, bool release) => throw new NotImplementedException();
    public IEnumFORMATETC EnumFormatEtc(DATADIR direction) => throw new NotImplementedException();
    public int DAdvise(ref FORMATETC pFormatetc, ADVF advf, IAdviseSink adviseSink, out int connection) { connection = 0; return unchecked((int)0x80040003); }
    public void DUnadvise(int connection) => throw new NotImplementedException();
    public int EnumDAdvise(out IEnumSTATDATA enumAdvise) { enumAdvise = null; return unchecked((int)0x80040003); }

    /// <summary>Marshals the object for another process on this machine (MSHCTX_LOCAL, normal): the marshal data, base64.</summary>
    public string MarshalForProcess()
    {
        IStream stream;
        Marshal.ThrowExceptionForHR(CreateStreamOnHGlobal(IntPtr.Zero, true, out stream));
        var unk = Marshal.GetIUnknownForObject(this);
        try
        {
            var iid = new Guid("0000010e-0000-0000-C000-000000000046");
            Marshal.ThrowExceptionForHR(CoMarshalInterface(stream, ref iid, unk, 1 /* MSHCTX_LOCAL */, IntPtr.Zero, 0 /* MSHLFLAGS_NORMAL */));
        }
        finally { Marshal.Release(unk); }
        var pos = Marshal.AllocHGlobal(8);
        try
        {
            stream.Seek(0, 1 /* current */, pos);
            var length = Marshal.ReadInt64(pos);
            stream.Seek(0, 0, IntPtr.Zero);
            var data = new byte[length];
            stream.Read(data, (int)length, IntPtr.Zero);
            return Convert.ToBase64String(data);
        }
        finally { Marshal.FreeHGlobal(pos); }
    }

    [ComImport, Guid("0000000B-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IStorageMin
    {
        [PreserveSig] int CreateStream([MarshalAs(UnmanagedType.LPWStr)] string name, int mode, int r1, int r2, out IStream stream);
        [PreserveSig] int OpenStream(IntPtr name, IntPtr r1, int mode, int r2, out IntPtr stream);
        [PreserveSig] int CreateStorage(IntPtr name, int mode, int r1, int r2, out IntPtr storage);
        [PreserveSig] int OpenStorage(IntPtr name, IntPtr priority, int mode, IntPtr exclude, int r, out IntPtr storage);
        [PreserveSig] int CopyTo(int ciidExclude, IntPtr rgiidExclude, IntPtr snbExclude, IntPtr destination);
        [PreserveSig] int MoveElementTo(IntPtr name, IntPtr destination, IntPtr newName, int flags);
        [PreserveSig] int Commit(int flags);
    }

    [ComImport, Guid("0000000A-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ILockBytes { }

    [DllImport("ole32.dll")] private static extern int CreateStreamOnHGlobal(IntPtr hGlobal, bool deleteOnRelease, out IStream stream);
    [DllImport("ole32.dll")] private static extern int CreateILockBytesOnHGlobal(IntPtr hGlobal, bool deleteOnRelease, out ILockBytes bytes);
    [DllImport("ole32.dll")] private static extern int StgCreateDocfileOnILockBytes(ILockBytes bytes, int mode, int reserved, out IntPtr storage);
    [DllImport("ole32.dll")] private static extern int CoMarshalInterface(IStream stream, ref Guid iid, IntPtr unk, int destContext, IntPtr destContextPtr, int flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormatW(string format);
}
