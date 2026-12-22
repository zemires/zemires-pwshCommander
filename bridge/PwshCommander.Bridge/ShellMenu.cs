// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Management.Automation;
using System.Runtime.InteropServices;

namespace PwshCommander.Bridge;

/// <summary>
/// <c>Show-PcProperties [-LiteralPath] &lt;string[]&gt;</c>: opens the Windows Properties sheet of files and folders
/// on disk, as Alt+Enter does in a panel. Items of one folder share one sheet. Returns once the sheets are open.
/// </summary>
[Cmdlet(VerbsCommon.Show, "PcProperties")]
public sealed class ShowPropertiesCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName", "Path")]
    public string[] LiteralPath { get; set; } = [];

    private readonly List<string> _paths = [];

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            if (string.IsNullOrWhiteSpace(p)) continue;
            string full;
            try
            {
                full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out var provider, out _);
                if (provider.Name != "FileSystem") throw new ArgumentException($"{p} is not a file or folder on disk.");
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex is ArgumentException ? ex : new ArgumentException(ex.Message, ex), "PcPropertiesPath", ErrorCategory.InvalidArgument, p));
                continue;
            }
            full = Paths.Plain(full);
            if (!File.Exists(full) && !Directory.Exists(full))
            {
                WriteError(new ErrorRecord(new ItemNotFoundException($"Cannot find path '{full}' because it does not exist."), "PathNotFound", ErrorCategory.ObjectNotFound, p));
                continue;
            }
            _paths.Add(full);
        }
    }

    protected override void EndProcessing()
    {
        // The shell takes the items of one folder per sheet.
        foreach (var group in _paths.GroupBy(p => Path.GetDirectoryName(p.TrimEnd('\\')) ?? p, StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                var task = Engine.Shell.Show(group.Distinct(StringComparer.OrdinalIgnoreCase).ToArray(), 0, 0, IntPtr.Zero, false, "properties");
                if (!task.Wait(TimeSpan.FromSeconds(15))) WriteWarning($"The Properties sheet for {group.Key} did not open in time.");
            }
            catch (Exception ex)
            {
                var inner = ex is AggregateException { InnerException: { } ie } ? ie : ex;
                WriteError(new ErrorRecord(inner, "PcProperties", ErrorCategory.InvalidOperation, group.Key));
            }
        }
    }
}

/// <summary>
/// The Windows (Explorer) context menu of files and folders: IContextMenu from the items' parent
/// IShellFolder, shown with TrackPopupMenuEx.
/// Runs on one dedicated STA thread with a message loop and a hidden owner window. Shell extensions need
/// both: submenus (Send to, Open with) are drawn through IContextMenu2/3 messages to the owner, and
/// some verbs (Properties) show their UI after InvokeCommand returns. Never touches the runspace.
/// </summary>
internal sealed class ShellMenu
{
    public sealed record Result(string? verb, bool invoked);

    private sealed record Request(string[] Paths, int X, int Y, IntPtr Owner, bool Extended, string? Verb, TaskCompletionSource<Result> Done);

    private readonly ConcurrentQueue<Request> _queue = new();
    private readonly ManualResetEventSlim _ready = new();
    private IntPtr _hwnd;
    private WndProc? _wndProc; // kept alive: the window class holds a pointer to it
    private IContextMenu2? _cm2;
    private IContextMenu3? _cm3;

    public ShellMenu()
    {
        var t = new Thread(Loop) { IsBackground = true, Name = "pwshCommander shell menu" };
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
    }

    /// <summary>
    /// Shows the menu at (x, y) in physical screen pixels; owner = the app window (foreground afterwards).
    /// With a verb ("properties", "openas"…) the menu is not shown: that verb is invoked directly.
    /// </summary>
    public Task<Result> Show(string[] paths, int x, int y, IntPtr owner, bool extended, string? verb = null)
    {
        var tcs = new TaskCompletionSource<Result>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (paths.Length == 0) { tcs.SetException(new ArgumentException("No items.")); return tcs.Task; }
        _queue.Enqueue(new Request(paths, x, y, owner, extended, string.IsNullOrEmpty(verb) ? null : verb, tcs));
        _ready.Wait();
        PostMessage(_hwnd, WM_APP, IntPtr.Zero, IntPtr.Zero);
        return tcs.Task;
    }

    private void Loop()
    {
        // Coordinates are physical pixels (the app converts from its DIPs), on any monitor's DPI.
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { /* before Windows 10 1607 */ }

        _wndProc = WindowProc;
        var wc = new WNDCLASSEX
        {
            cbSize = Marshal.SizeOf<WNDCLASSEX>(),
            lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc),
            hInstance = GetModuleHandle(null),
            lpszClassName = "PwshCommanderShellMenu",
        };
        RegisterClassEx(ref wc);
        _hwnd = CreateWindowEx(WS_EX_TOOLWINDOW, wc.lpszClassName, "", WS_POPUP, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
        _ready.Set();

        while (GetMessage(out var msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }

    private IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_APP)
        {
            while (_queue.TryDequeue(out var r))
            {
                try { r.Done.SetResult(Run(r)); }
                catch (Exception ex) { r.Done.SetException(ex); }
            }
            return IntPtr.Zero;
        }
        if (msg == WM_GIVEBACK)
        {
            if (GetForegroundWindow() == _hwnd) GiveBack(wParam);
            return IntPtr.Zero;
        }
        if (msg is WM_INITMENUPOPUP or WM_DRAWITEM or WM_MEASUREITEM or WM_MENUCHAR)
        {
            try
            {
                if (_cm3 is not null && _cm3.HandleMenuMsg2(msg, wParam, lParam, out var res) == 0) return res;
                if (_cm2 is not null && _cm2.HandleMenuMsg(msg, wParam, lParam) == 0) return IntPtr.Zero;
            }
            catch { /* a broken shell extension must not take the menu down */ }
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    private Result Run(Request r)
    {
        var pidls = new List<IntPtr>();
        IntPtr folderPtr = IntPtr.Zero, cmPtr = IntPtr.Zero, menu = IntPtr.Zero;
        IShellFolder? folder = null;
        IContextMenu? cm = null;
        IntPtr verbA = IntPtr.Zero, verbW = IntPtr.Zero;
        var ownsVerb = false;
        try
        {
            // All items share the first one's parent folder (they come from one panel).
            var children = new IntPtr[r.Paths.Length];
            for (var i = 0; i < r.Paths.Length; i++)
            {
                var hr = SHParseDisplayName(r.Paths[i], IntPtr.Zero, out var pidl, 0, out _);
                if (hr != 0) throw new InvalidOperationException($"Not a shell item: {r.Paths[i]}");
                pidls.Add(pidl);
                children[i] = ILFindLastID(pidl);
            }
            var iidFolder = typeof(IShellFolder).GUID;
            Check(SHBindToParent(pidls[0], ref iidFolder, out folderPtr, out _));
            folder = (IShellFolder)Marshal.GetObjectForIUnknown(folderPtr);
            var iidMenu = typeof(IContextMenu).GUID;
            Check(folder.GetUIObjectOf(_hwnd, (uint)children.Length, children, ref iidMenu, IntPtr.Zero, out cmPtr));
            cm = (IContextMenu)Marshal.GetObjectForIUnknown(cmPtr);
            _cm2 = cm as IContextMenu2;
            _cm3 = cm as IContextMenu3;

            menu = CreatePopupMenu();
            var flags = CMF_NORMAL | CMF_CANRENAME | (r.Extended ? CMF_EXTENDEDVERBS : 0);
            Check(cm.QueryContextMenu(menu, 0, ID_FIRST, ID_LAST, flags));

            // The menu needs our window in the foreground, or it won't close when clicking elsewhere; a
            // directly invoked verb needs it so that its window (Properties) may take the foreground.
            ForceForeground(_hwnd);
            string? verb = r.Verb;
            if (verb is null)
            {
                var cmd = TrackPopupMenuEx(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, r.X, r.Y, _hwnd, IntPtr.Zero);
                PostMessage(_hwnd, WM_NULL, IntPtr.Zero, IntPtr.Zero);
                if (cmd < ID_FIRST)
                {
                    GiveBack(r.Owner);
                    return new Result(null, false);
                }
                verb = Verb(cm, (uint)(cmd - ID_FIRST));
                // Renaming needs an Explorer view; the app renames in place instead.
                if (string.Equals(verb, "rename", StringComparison.OrdinalIgnoreCase))
                {
                    GiveBack(r.Owner);
                    return new Result("rename", false);
                }
                verbA = new IntPtr(cmd - ID_FIRST);
                verbW = verbA;
            }
            else
            {
                verbA = Marshal.StringToHGlobalAnsi(verb);
                verbW = Marshal.StringToHGlobalUni(verb);
                ownsVerb = true;
            }
            var info = new CMINVOKECOMMANDINFOEX
            {
                cbSize = Marshal.SizeOf<CMINVOKECOMMANDINFOEX>(),
                // Synchronous (no CMIC_MASK_ASYNCOK): the app rereads its panels once the verb is done.
                fMask = CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE,
                hwnd = _hwnd,
                lpVerb = verbA,
                lpVerbW = verbW,
                lpDirectoryW = Path.GetDirectoryName(r.Paths[0]),
                nShow = SW_SHOWNORMAL,
                ptInvoke = new POINT { X = r.X, Y = r.Y },
            };
            Check(cm.InvokeCommand(ref info));
            // Some verbs (Properties) open their window on another thread after returning. Unless a window
            // of their own took the foreground by then, the app gets the keyboard back.
            if (GetForegroundWindow() == _hwnd)
            {
                var owner = r.Owner;
                _ = Task.Delay(r.Verb is null ? 0 : 1500).ContinueWith(_ => PostMessage(_hwnd, WM_GIVEBACK, owner, IntPtr.Zero));
            }
            return new Result(verb, true);
        }
        finally
        {
            if (ownsVerb)
            {
                Marshal.FreeHGlobal(verbA);
                Marshal.FreeHGlobal(verbW);
            }
            _cm2 = null;
            _cm3 = null;
            if (menu != IntPtr.Zero) DestroyMenu(menu);
            if (cm is not null) Marshal.ReleaseComObject(cm);
            if (cmPtr != IntPtr.Zero) Marshal.Release(cmPtr);
            if (folder is not null) Marshal.ReleaseComObject(folder);
            if (folderPtr != IntPtr.Zero) Marshal.Release(folderPtr);
            foreach (var p in pidls) Marshal.FreeCoTaskMem(p);
        }
    }

    private static string? Verb(IContextMenu cm, uint id)
    {
        var buf = Marshal.AllocHGlobal(1024);
        try
        {
            return cm.GetCommandString(new UIntPtr(id), GCS_VERBW, IntPtr.Zero, buf, 512) == 0 ? Marshal.PtrToStringUni(buf) : null;
        }
        catch { return null; }
        finally { Marshal.FreeHGlobal(buf); }
    }

    /// <summary>SetForegroundWindow from a background process: borrow the foreground thread's input state.</summary>
    private static void ForceForeground(IntPtr hwnd)
    {
        var fg = GetForegroundWindow();
        var fgThread = GetWindowThreadProcessId(fg, out _);
        var me = GetCurrentThreadId();
        var attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
        SetForegroundWindow(hwnd);
        if (attached) AttachThreadInput(me, fgThread, false);
    }

    private static void GiveBack(IntPtr owner)
    {
        if (owner != IntPtr.Zero) SetForegroundWindow(owner);
    }

    private static void Check(int hr)
    {
        if (hr < 0) Marshal.ThrowExceptionForHR(hr);
    }

    // ---------------------------------------------------------------- Win32 / COM

    private const uint WM_NULL = 0, WM_DRAWITEM = 0x2B, WM_MEASUREITEM = 0x2C, WM_INITMENUPOPUP = 0x117, WM_MENUCHAR = 0x120, WM_APP = 0x8000, WM_GIVEBACK = 0x8001;
    private const uint WS_POPUP = 0x80000000, WS_EX_TOOLWINDOW = 0x80;
    private const uint TPM_RETURNCMD = 0x100, TPM_RIGHTBUTTON = 0x2;
    private const uint CMF_NORMAL = 0, CMF_CANRENAME = 0x10, CMF_EXTENDEDVERBS = 0x100;
    private const uint CMIC_MASK_UNICODE = 0x4000, CMIC_MASK_PTINVOKE = 0x20000000;
    private const uint GCS_VERBW = 4;
    private const int SW_SHOWNORMAL = 1;
    private const uint ID_FIRST = 1, ID_LAST = 0x7FFF;

    private delegate IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WNDCLASSEX
    {
        public int cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra, cbWndExtra;
        public IntPtr hInstance, hIcon, hCursor, hbrBackground;
        public string? lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam, lParam;
        public uint time;
        public POINT pt;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CMINVOKECOMMANDINFOEX
    {
        public int cbSize;
        public uint fMask;
        public IntPtr hwnd;
        public IntPtr lpVerb;
        [MarshalAs(UnmanagedType.LPStr)] public string? lpParameters;
        [MarshalAs(UnmanagedType.LPStr)] public string? lpDirectory;
        public int nShow;
        public uint dwHotKey;
        public IntPtr hIcon;
        [MarshalAs(UnmanagedType.LPStr)] public string? lpTitle;
        public IntPtr lpVerbW;
        [MarshalAs(UnmanagedType.LPWStr)] public string? lpParametersW;
        [MarshalAs(UnmanagedType.LPWStr)] public string? lpDirectoryW;
        [MarshalAs(UnmanagedType.LPWStr)] public string? lpTitleW;
        public POINT ptInvoke;
    }

    [ComImport, Guid("000214E6-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellFolder
    {
        [PreserveSig] int ParseDisplayName(IntPtr hwnd, IntPtr pbc, [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr pchEaten, out IntPtr ppidl, IntPtr pdwAttributes);
        [PreserveSig] int EnumObjects(IntPtr hwnd, uint flags, out IntPtr ppenum);
        [PreserveSig] int BindToObject(IntPtr pidl, IntPtr pbc, ref Guid riid, out IntPtr ppv);
        [PreserveSig] int BindToStorage(IntPtr pidl, IntPtr pbc, ref Guid riid, out IntPtr ppv);
        [PreserveSig] int CompareIDs(IntPtr lParam, IntPtr pidl1, IntPtr pidl2);
        [PreserveSig] int CreateViewObject(IntPtr hwndOwner, ref Guid riid, out IntPtr ppv);
        [PreserveSig] int GetAttributesOf(uint cidl, [MarshalAs(UnmanagedType.LPArray)] IntPtr[] apidl, ref uint rgfInOut);
        [PreserveSig] int GetUIObjectOf(IntPtr hwndOwner, uint cidl, [MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 1)] IntPtr[] apidl, ref Guid riid, IntPtr rgfReserved, out IntPtr ppv);
        [PreserveSig] int GetDisplayNameOf(IntPtr pidl, uint flags, IntPtr pName);
        [PreserveSig] int SetNameOf(IntPtr hwnd, IntPtr pidl, [MarshalAs(UnmanagedType.LPWStr)] string name, uint flags, out IntPtr ppidlOut);
    }

    [ComImport, Guid("000214E4-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IContextMenu
    {
        [PreserveSig] int QueryContextMenu(IntPtr hmenu, uint indexMenu, uint idCmdFirst, uint idCmdLast, uint uFlags);
        [PreserveSig] int InvokeCommand(ref CMINVOKECOMMANDINFOEX pici);
        [PreserveSig] int GetCommandString(UIntPtr idCmd, uint uType, IntPtr pReserved, IntPtr pszName, uint cchMax);
    }

    [ComImport, Guid("000214F4-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IContextMenu2
    {
        [PreserveSig] int QueryContextMenu(IntPtr hmenu, uint indexMenu, uint idCmdFirst, uint idCmdLast, uint uFlags);
        [PreserveSig] int InvokeCommand(ref CMINVOKECOMMANDINFOEX pici);
        [PreserveSig] int GetCommandString(UIntPtr idCmd, uint uType, IntPtr pReserved, IntPtr pszName, uint cchMax);
        [PreserveSig] int HandleMenuMsg(uint uMsg, IntPtr wParam, IntPtr lParam);
    }

    [ComImport, Guid("BCFCE0A0-EC17-11D0-8D10-00A0C90F2719"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IContextMenu3
    {
        [PreserveSig] int QueryContextMenu(IntPtr hmenu, uint indexMenu, uint idCmdFirst, uint idCmdLast, uint uFlags);
        [PreserveSig] int InvokeCommand(ref CMINVOKECOMMANDINFOEX pici);
        [PreserveSig] int GetCommandString(UIntPtr idCmd, uint uType, IntPtr pReserved, IntPtr pszName, uint cchMax);
        [PreserveSig] int HandleMenuMsg(uint uMsg, IntPtr wParam, IntPtr lParam);
        [PreserveSig] int HandleMenuMsg2(uint uMsg, IntPtr wParam, IntPtr lParam, out IntPtr plResult);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHParseDisplayName(string name, IntPtr pbc, out IntPtr ppidl, uint sfgaoIn, out uint psfgaoOut);

    [DllImport("shell32.dll")]
    private static extern int SHBindToParent(IntPtr pidl, ref Guid riid, out IntPtr ppv, out IntPtr ppidlLast);

    [DllImport("shell32.dll")]
    private static extern IntPtr ILFindLastID(IntPtr pidl);

    [DllImport("user32.dll")] private static extern IntPtr CreatePopupMenu();
    [DllImport("user32.dll")] private static extern bool DestroyMenu(IntPtr hMenu);
    [DllImport("user32.dll")] private static extern int TrackPopupMenuEx(IntPtr hmenu, uint flags, int x, int y, IntPtr hwnd, IntPtr lptpm);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateWindowEx(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
    [DllImport("user32.dll")] private static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] private static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll")] private static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string? name);
    [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
}
