// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Collections.Specialized;
using System.Management.Automation;
using System.Runtime.InteropServices;
using WpfClipboard = System.Windows.Clipboard;
using WpfDataObject = System.Windows.DataObject;

namespace PwshCommander.Bridge;

/// <summary>
/// Files and folders on the Windows clipboard, as Explorer puts them there: a file drop list (CF_HDROP)
/// plus "Preferred DropEffect" (move = cut, copy|link = copy). OLE's clipboard needs an STA thread with
/// OleInitialize, so all access runs on one such thread; the data is flushed, so it outlives that thread.
/// </summary>
internal static class FileClipboard
{
    private const string DropEffectFormat = "Preferred DropEffect";
    private const int DropEffectCopy = 1, DropEffectMove = 2, DropEffectLink = 4;

    private static readonly BlockingCollection<Action> Work = new();
    private static readonly Lazy<Thread> Worker = new(() =>
    {
        var t = new Thread(() =>
        {
            OleInitialize(IntPtr.Zero);
            foreach (var job in Work.GetConsumingEnumerable()) job();
        })
        { IsBackground = true, Name = "pwshCommander clipboard" };
        t.SetApartmentState(ApartmentState.STA);
        t.Start();
        return t;
    });

    private static Task<T> Run<T>(Func<T> fn)
    {
        _ = Worker.Value;
        var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        Work.Add(() =>
        {
            try { tcs.SetResult(fn()); }
            catch (Exception ex) { tcs.SetException(ex); }
        });
        return tcs.Task;
    }

    /// <summary>Puts full file-system paths on the clipboard; cut = they are moved when pasted.</summary>
    public static Task<bool> Set(IReadOnlyList<string> paths, bool cut) => Run(() =>
    {
        var list = new StringCollection();
        foreach (var p in paths) list.Add(p);
        var data = new WpfDataObject();
        data.SetFileDropList(list);
        var effect = cut ? DropEffectMove : DropEffectCopy | DropEffectLink;
        data.SetData(DropEffectFormat, new MemoryStream(BitConverter.GetBytes(effect)));
        WpfClipboard.SetDataObject(data, true);
        return true;
    });

    /// <summary>The files and folders on the clipboard (none when it holds something else), and whether they were cut.</summary>
    public static Task<object?> Get() => Run<object?>(() =>
    {
        if (!WpfClipboard.ContainsFileDropList()) return new { paths = Array.Empty<string>(), cut = false };
        var paths = WpfClipboard.GetFileDropList().Cast<string>().Where(p => !string.IsNullOrEmpty(p)).ToArray();
        var cut = false;
        try
        {
            if (WpfClipboard.GetData(DropEffectFormat) is MemoryStream ms && ms.Length >= 4)
            {
                var b = new byte[4];
                ms.Position = 0;
                ms.ReadExactly(b);
                cut = (BitConverter.ToInt32(b) & DropEffectMove) != 0;
            }
        }
        catch (COMException) { }
        return new { paths, cut };
    });

    /// <summary>Empties the clipboard (after pasting cut files, as Explorer does).</summary>
    public static Task<object?> Clear() => Run<object?>(() =>
    {
        WpfClipboard.Clear();
        return new { };
    });

    [DllImport("ole32.dll")]
    private static extern int OleInitialize(IntPtr reserved);
}

/// <summary>
/// Puts files and folders on the Windows clipboard, for pasting in Explorer or the other panel (Ctrl+C /
/// Ctrl+X in a panel type this). <c>-Cut</c> marks them to be moved when pasted.
/// <code>Set-PcClipboard -LiteralPath a.txt,sub</code>
/// <code>Get-ChildItem *.log | Set-PcClipboard -Cut</code>
/// </summary>
[Cmdlet(VerbsCommon.Set, "PcClipboard")]
public sealed class SetPcClipboardCommand : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "FullName")]
    public string[] LiteralPath { get; set; } = [];

    /// <summary>Move the items when they are pasted (Explorer's Cut).</summary>
    [Parameter]
    public SwitchParameter Cut { get; set; }

    private readonly List<string> _paths = new();

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            try
            {
                var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out var provider, out _);
                if (provider.Name != "FileSystem") throw new ArgumentException($"Not a file-system path: {p}");
                if (!File.Exists(full) && !Directory.Exists(full)) throw new ItemNotFoundException($"Cannot find path '{full}'.");
                _paths.Add(full);
            }
            catch (Exception ex) when (ex is not PipelineStoppedException)
            {
                WriteError(new ErrorRecord(ex, "PcClipboardPath", ErrorCategory.ObjectNotFound, p));
            }
        }
    }

    protected override void EndProcessing()
    {
        if (_paths.Count == 0) return;
        try { FileClipboard.Set(_paths, Cut).GetAwaiter().GetResult(); }
        catch (Exception ex) { ThrowTerminatingError(new ErrorRecord(ex, "PcClipboard", ErrorCategory.WriteError, null)); }
    }
}
