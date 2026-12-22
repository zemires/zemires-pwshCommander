// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.ObjectModel;
using System.Management.Automation;
using System.Management.Automation.Host;
using System.Reflection;
using System.Security;

namespace PwshCommander.Bridge;

/// <summary>
/// Progress of commands in the main session (Write-Progress, Invoke-WebRequest, Copy-Item...) is shown
/// by the app instead of the terminal.
/// Cmdlets report progress straight to the host (no stream to subscribe to), so we wrap the console
/// host's UI object: every member is forwarded unchanged except WriteProgress. The wrapper goes into
/// InternalHostUserInterface._externalUI, a private field; if a pwsh version renames it, Install
/// reports that and the terminal keeps drawing progress as before.
/// </summary>
public static class Progress
{
    private sealed class Bar
    {
        public required long Source;
        public required int Id;
        public required int Parent;
        public required long Seq;
        public required ProgressRecord Record;
    }

    private static readonly object Lock = new();
    private static readonly Dictionary<(long, int), Bar> Bars = new();
    private static long _seq;
    private static bool _dirty;
    private static Timer? _timer;
    private static Action<object>? _send;

    /// <summary>Set in the administrator helper: its progress goes back over its pipe instead.</summary>
    internal static Action<long, ProgressRecord>? Forward;

    internal static void Init(Action<object> send)
    {
        _send = send;
        _timer = new Timer(_ => Flush(), null, Timeout.Infinite, Timeout.Infinite);
    }

    /// <summary>Called from init.ps1 with $Host. Returns "ok" or why progress stays in the terminal.</summary>
    public static string Install(PSHost host)
    {
        var ui = host.UI;
        var field = ui.GetType().GetField("_externalUI", BindingFlags.Instance | BindingFlags.NonPublic);
        if (field?.GetValue(ui) is not PSHostUserInterface inner) return "unsupported host: " + ui.GetType().FullName;
        if (inner is ProgressUI) return "ok";
        field.SetValue(ui, new ProgressUI(inner));
        return "ok";
    }

    internal static void Report(long source, ProgressRecord r)
    {
        lock (Lock)
        {
            var key = (source, r.ActivityId);
            if (r.RecordType == ProgressRecordType.Completed) Remove(key);
            else if (Bars.TryGetValue(key, out var b)) b.Record = r;
            else Bars[key] = new Bar { Source = source, Id = r.ActivityId, Parent = r.ParentActivityId, Seq = _seq++, Record = r };
            Schedule(120);
        }
    }

    /// <summary>At the prompt nothing runs any more: drop bars whose command ended without completing them.</summary>
    internal static void Clear()
    {
        lock (Lock)
        {
            if (Bars.Count == 0) return;
            Bars.Clear();
            Schedule(0);
        }
    }

    private static void Remove((long Source, int Id) key)
    {
        if (!Bars.Remove(key)) return;
        foreach (var child in Bars.Values.Where(b => b.Source == key.Source && b.Parent == key.Id).ToList())
            Remove((child.Source, child.Id));
    }

    /// <summary>Coalesce: cmdlets can report thousands of records a second.</summary>
    private static void Schedule(int ms)
    {
        if (_dirty && ms > 0) return;
        _dirty = true;
        _timer?.Change(ms, Timeout.Infinite);
    }

    private static void Flush()
    {
        List<object> bars;
        lock (Lock)
        {
            _dirty = false;
            bars = new List<object>(Bars.Count);
            // Parents first, each followed by its children (depth-first, in order of appearance).
            var ordered = Bars.Values.OrderBy(b => b.Seq).ToList();
            var roots = ordered.Where(b => b.Parent < 0 || !Bars.ContainsKey((b.Source, b.Parent)));
            void Add(Bar b, int depth)
            {
                var r = b.Record;
                bars.Add(new
                {
                    key = $"{b.Source}:{b.Id}",
                    depth,
                    activity = r.Activity,
                    status = r.StatusDescription == "Processing" ? "" : r.StatusDescription,
                    operation = r.CurrentOperation,
                    percent = r.PercentComplete,
                    seconds = r.SecondsRemaining,
                });
                foreach (var c in ordered.Where(c => c.Source == b.Source && c.Parent == b.Id)) Add(c, depth + 1);
            }
            foreach (var root in roots) Add(root, 0);
        }
        _send?.Invoke(new { t = "progress", bars });
    }
}

/// <summary>Forwards everything to the console host's UI except progress, which goes to the app.</summary>
internal sealed class ProgressUI(PSHostUserInterface inner) : PSHostUserInterface, IHostUISupportsMultipleChoiceSelection
{
    public override void WriteProgress(long sourceId, ProgressRecord record)
    {
        if (Progress.Forward is { } forward) forward(sourceId, record); // the administrator helper
        else if (Engine.Connected) Progress.Report(sourceId, record);
        else inner.WriteProgress(sourceId, record);
    }

    public override PSHostRawUserInterface RawUI => inner.RawUI;
    public override bool SupportsVirtualTerminal => inner.SupportsVirtualTerminal;
    public override string ReadLine() => inner.ReadLine();
    public override SecureString ReadLineAsSecureString() => inner.ReadLineAsSecureString();
    public override void Write(string value) => inner.Write(value);
    public override void Write(ConsoleColor foregroundColor, ConsoleColor backgroundColor, string value) => inner.Write(foregroundColor, backgroundColor, value);
    public override void WriteLine() => inner.WriteLine();
    public override void WriteLine(string value) => inner.WriteLine(value);
    public override void WriteLine(ConsoleColor foregroundColor, ConsoleColor backgroundColor, string value) => inner.WriteLine(foregroundColor, backgroundColor, value);
    public override void WriteErrorLine(string value) => inner.WriteErrorLine(value);
    public override void WriteDebugLine(string message) => inner.WriteDebugLine(message);
    public override void WriteVerboseLine(string message) => inner.WriteVerboseLine(message);
    public override void WriteWarningLine(string message) => inner.WriteWarningLine(message);
    public override void WriteInformation(InformationRecord record) => inner.WriteInformation(record);

    public override Dictionary<string, PSObject> Prompt(string caption, string message, Collection<FieldDescription> descriptions) =>
        inner.Prompt(caption, message, descriptions);

    public override PSCredential PromptForCredential(string caption, string message, string userName, string targetName) =>
        inner.PromptForCredential(caption, message, userName, targetName);

    public override PSCredential PromptForCredential(string caption, string message, string userName, string targetName,
        PSCredentialTypes allowedCredentialTypes, PSCredentialUIOptions options) =>
        inner.PromptForCredential(caption, message, userName, targetName, allowedCredentialTypes, options);

    public override int PromptForChoice(string caption, string message, Collection<ChoiceDescription> choices, int defaultChoice) =>
        inner.PromptForChoice(caption, message, choices, defaultChoice);

    public Collection<int> PromptForChoice(string? caption, string? message, Collection<ChoiceDescription> choices, IEnumerable<int>? defaultChoices)
    {
        if (inner is IHostUISupportsMultipleChoiceSelection multi) return multi.PromptForChoice(caption, message, choices, defaultChoices);
        return [inner.PromptForChoice(caption ?? "", message ?? "", choices, defaultChoices?.FirstOrDefault(-1) ?? -1)];
    }
}
