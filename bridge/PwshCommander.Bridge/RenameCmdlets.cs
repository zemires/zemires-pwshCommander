// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Get-PcRenamePlan and Rename-PcItems (#26): the same parameters and planner (Rename.cs). Paths are collected from
/// the arguments and the pipeline in order (the counter's order) and planned at the end.
/// </summary>
public abstract class PcRenameCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0, ValueFromPipeline = true, ValueFromPipelineByPropertyName = true)]
    [Alias("PSPath", "Path", "FullName")]
    public string[] LiteralPath { get; set; } = [];

    [Parameter] public string NameMask { get; set; } = "[N]";
    [Parameter] public string ExtMask { get; set; } = "[E]";
    [Parameter] [AllowEmptyString] public string? Search { get; set; }
    [Parameter] [AllowEmptyString] public string? Replace { get; set; }
    [Parameter] public SwitchParameter Regex { get; set; }
    [Parameter] public RenameCase Case { get; set; } = RenameCase.Keep;
    [Parameter] public long CounterStart { get; set; } = 1;
    [Parameter] public long CounterStep { get; set; } = 1;
    [Parameter] [ValidateRange(1, 18)] public int CounterDigits { get; set; } = 1;

    private readonly List<string> _paths = [];

    protected override void ProcessRecord()
    {
        foreach (var p in LiteralPath)
        {
            if (string.IsNullOrEmpty(p)) continue;
            var full = SessionState.Path.GetUnresolvedProviderPathFromPSPath(p, out var provider, out _);
            if (provider.Name != "FileSystem")
                Stop(new ArgumentException($"{MyInvocation.MyCommand.Name} renames files and folders; for the {provider.Name} provider use Rename-Item: {p}"), "PcRenameProvider", ErrorCategory.InvalidArgument, p);
            if (ArchivePath.IsInside(full))
                Stop(new ArgumentException($"{MyInvocation.MyCommand.Name} does not rename inside zip archives; use Rename-PcArchiveItem: {p}"), "PcRenameArchive", ErrorCategory.InvalidArgument, p);
            _paths.Add(full);
        }
    }

    protected List<RenamePlanItem> MakePlan()
    {
        try
        {
            return RenamePlanner.Plan(_paths, new RenameOptions
            {
                NameMask = NameMask ?? "",
                ExtMask = ExtMask ?? "",
                Search = Search,
                Replace = Replace,
                Regex = Regex.IsPresent,
                Case = Case,
                CounterStart = CounterStart,
                CounterStep = CounterStep,
                CounterDigits = CounterDigits,
            });
        }
        catch (ArgumentException ex)
        {
            Stop(ex, "PcRenameMask", ErrorCategory.InvalidArgument, null);
            return [];
        }
    }

    protected void Stop(Exception ex, string id, ErrorCategory category, object? target) =>
        ThrowTerminatingError(new ErrorRecord(ex, id, category, target));

    /// <summary>Applies a checked plan with progress; a failure keeps its category (PermissionDenied offers admin).</summary>
    internal static List<(string From, string To)> Run(PSCmdlet cmd, List<RenamePlanItem> plan, string activity)
    {
        var count = plan.Count(i => i.Status == RenameStatus.Rename);
        try
        {
            var done = RenamePlanner.Apply(plan, count < 200 ? null : (n, total) =>
            {
                if (n % 50 == 0) cmd.WriteProgress(new ProgressRecord(1, activity, $"{n} of {total}") { PercentComplete = Math.Clamp(n * 100 / Math.Max(total, 1), 0, 100) });
            });
            if (count >= 200) cmd.WriteProgress(new ProgressRecord(1, activity, "Done") { RecordType = ProgressRecordType.Completed });
            return done;
        }
        catch (RenamePlanner.RenameFailedException ex)
        {
            var category = ex.InnerException is UnauthorizedAccessException ? ErrorCategory.PermissionDenied : ErrorCategory.WriteError;
            cmd.ThrowTerminatingError(new ErrorRecord(ex, "PcRenameFailed", category, null));
            return [];
        }
    }

    internal static string Summary(List<RenamePlanItem> todo) =>
        string.Join(", ", todo.Take(10).Select(i => $"{i.Name} → {i.NewName}")) + (todo.Count > 10 ? $", … ({todo.Count} items)" : "");
}

/// <summary>Get-PcRenamePlan: what Rename-PcItems would do, per item (the multi-rename dialog's preview).</summary>
[Cmdlet(VerbsCommon.Get, "PcRenamePlan")]
[OutputType(typeof(RenamePlanItem))]
public sealed class GetPcRenamePlanCommand : PcRenameCmdlet
{
    protected override void EndProcessing()
    {
        foreach (var item in MakePlan()) WriteObject(item);
    }
}

/// <summary>
/// Rename-PcItems: renames files and folders by masks, search and replace, case and a counter, all or nothing; writes
/// an undo log for Undo-PcRename.
/// </summary>
[Cmdlet(VerbsCommon.Rename, "PcItems", SupportsShouldProcess = true)]
[OutputType(typeof(FileSystemInfo))]
public sealed class RenamePcItemsCommand : PcRenameCmdlet
{
    [Parameter] public SwitchParameter PassThru { get; set; }

    protected override void EndProcessing()
    {
        var plan = MakePlan();
        if (RenamePlanner.Problems(plan) is { } problem)
            Stop(new InvalidOperationException(problem), "PcRenameConflict", ErrorCategory.ResourceExists, null);
        var todo = plan.Where(i => i.Status == RenameStatus.Rename).ToList();
        if (todo.Count == 0)
        {
            WriteWarning("Nothing to rename: the new names are the same as the old ones.");
            return;
        }
        if (!ShouldProcess(Summary(todo), "Rename")) return;
        var done = Run(this, plan, "Renaming");
        try { RenameUndo.Write(done); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            WriteWarning($"Renamed, but the undo log could not be written: {ex.Message}");
        }
        if (PassThru)
            foreach (var (_, to) in done)
                WriteObject(Directory.Exists(to) ? new DirectoryInfo(to) : new FileInfo(to));
    }
}

/// <summary>Undo-PcRename: renames the newest Rename-PcItems run back, then forgets it; -List shows the logs.</summary>
[Cmdlet(VerbsCommon.Undo, "PcRename", SupportsShouldProcess = true)]
public sealed class UndoPcRenameCommand : PSCmdlet
{
    [Parameter] public SwitchParameter List { get; set; }

    protected override void EndProcessing()
    {
        var files = RenameUndo.Files();
        if (List)
        {
            foreach (var f in files)
            {
                try
                {
                    var log = RenameUndo.Read(f);
                    var o = new PSObject();
                    o.Properties.Add(new PSNoteProperty("Time", log.Time));
                    o.Properties.Add(new PSNoteProperty("Count", log.Items.Count));
                    o.Properties.Add(new PSNoteProperty("First", log.Items.Count > 0 ? $"{Path.GetFileName(log.Items[0].From)} → {Path.GetFileName(log.Items[0].To)}" : ""));
                    o.Properties.Add(new PSNoteProperty("Log", f));
                    WriteObject(o);
                }
                catch (Exception ex) when (ex is IOException or System.Text.Json.JsonException or InvalidDataException)
                {
                    WriteWarning($"{f}: {ex.Message}");
                }
            }
            return;
        }
        if (files.Count == 0)
        {
            WriteWarning("Nothing to undo: no rename was recorded.");
            return;
        }
        RenameUndo.Log last;
        try { last = RenameUndo.Read(files[0]); }
        catch (Exception ex) when (ex is IOException or System.Text.Json.JsonException or InvalidDataException)
        {
            ThrowTerminatingError(new ErrorRecord(ex, "PcRenameUndoLog", ErrorCategory.ReadError, files[0]));
            return;
        }
        var plan = RenamePlanner.PlanNames(last.Items.Select(i => (i.To, Path.GetFileName(i.From))));
        if (RenamePlanner.Problems(plan) is { } problem)
            ThrowTerminatingError(new ErrorRecord(new InvalidOperationException(problem.Replace("cannot be renamed", "cannot be renamed back")), "PcRenameUndoConflict", ErrorCategory.ResourceExists, files[0]));
        var todo = plan.Where(i => i.Status == RenameStatus.Rename).ToList();
        if (!ShouldProcess(PcRenameCmdlet.Summary(todo), "Undo rename")) return;
        PcRenameCmdlet.Run(this, plan, "Undoing the rename");
        File.Delete(files[0]);
        WriteInformation(new InformationRecord($"Renamed {todo.Count} item{(todo.Count == 1 ? "" : "s")} back (the rename of {last.Time:g}).", "Undo-PcRename"), ["PSHOST"]);
    }
}
