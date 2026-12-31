// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// Get-PcSkill: the agent skill for writing plugins in the folders of the agents we know, a row per folder with its
/// state. Reads files only, so it works in the listing runspaces too (the dialog's preview).
/// </summary>
[Cmdlet(VerbsCommon.Get, "PcSkill")]
[OutputType(typeof(PcSkillInfo))]
public sealed class GetSkillCmdlet : PSCmdlet
{
    /// <summary>The first agent of each folder whose agents seem to be installed: what the dialog ticks.</summary>
    public static string[] FoundAgents() => AgentSkill.KnownTargets().Where(AgentSkill.Found).Select(t => t.Agents[0]).ToArray();

    protected override void EndProcessing()
    {
        foreach (var t in AgentSkill.KnownTargets())
        {
            try
            {
                var (state, version) = AgentSkill.Inspect(t);
                WriteObject(new PcSkillInfo(t.Agents, t.Copy, state.ToString(), version, "None"));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                WriteError(new ErrorRecord(ex, "PcSkillRead", ErrorCategory.ReadError, t.Copy));
            }
        }
    }
}

/// <summary>What Install-PcSkill and Uninstall-PcSkill share: the folders to work on, and refusals as errors.</summary>
public abstract class SkillCommand : PSCmdlet
{
    /// <summary>Agents by name. Codex, Copilot and Gemini share a folder, so one of them stands for all three.</summary>
    [Parameter(Position = 0)]
    [ValidateSet("Claude", "Codex", "Copilot", "Gemini")]
    public string[] Agent { get; set; } = [];

    /// <summary>The skills folder of another agent or of a project; the skill gets a folder in it.</summary>
    [Parameter]
    [ValidateNotNullOrEmpty]
    public string? Path { get; set; }

    /// <summary>Takes edited copies too; they go to the Recycle Bin. Never a folder that is not ours.</summary>
    [Parameter]
    public SwitchParameter Force { get; set; }

    /// <summary>The folders when neither -Agent nor -Path is given.</summary>
    private protected abstract AgentSkill.Target[] Default();

    private protected abstract string What { get; }

    private protected abstract PcSkillInfo Work(AgentSkill.Target target);

    protected override void BeginProcessing()
    {
        // The listing runspaces, Test-PcPlugin and the administrator helper have every cmdlet of the bridge, and load
        // plugins: a plugin's top level must not write to the user's home folder from there.
        if (!Engine.InMainRunspace)
            ThrowTerminatingError(new ErrorRecord(new InvalidOperationException($"{MyInvocation.MyCommand.Name} works only in the app's terminal."),
                "PcSkillNotInTerminal", ErrorCategory.InvalidOperation, null));
    }

    protected override void EndProcessing()
    {
        var targets = AgentSkill.KnownTargets().Where(t => t.Agents.Intersect(Agent, StringComparer.OrdinalIgnoreCase).Any()).ToList();
        if (Path is not null)
        {
            var folder = System.IO.Path.TrimEndingDirectorySeparator(SessionState.Path.GetUnresolvedProviderPathFromPSPath(Path, out var provider, out _));
            string? wrong = null;
            if (provider.Name != "FileSystem") wrong = $"{Path} is not a folder on disk.";
            else if (System.IO.Path.GetFileName(folder).Equals(AgentSkill.FolderName, StringComparison.OrdinalIgnoreCase))
                wrong = $"-Path is the folder that holds the skills: leave out \\{AgentSkill.FolderName}.";
            if (wrong is not null) ThrowTerminatingError(new ErrorRecord(new ArgumentException(wrong), "PcSkillPath", ErrorCategory.InvalidArgument, Path));
            var known = AgentSkill.KnownTargets().FirstOrDefault(t => t.SkillsFolder.Equals(folder, StringComparison.OrdinalIgnoreCase));
            var target = known ?? new AgentSkill.Target([], folder);
            if (!targets.Exists(t => t.SkillsFolder == target.SkillsFolder)) targets.Add(target);
        }
        else if (Agent.Length == 0) targets.AddRange(Default());

        foreach (var t in targets)
        {
            if (Stopping) return;
            if (!ShouldProcess(t.Copy, What)) continue;
            PcSkillInfo r;
            try { r = Work(t); }
            catch (IOException ex)
            {
                WriteError(new ErrorRecord(ex, "PcSkillFailed", ErrorCategory.WriteError, t.Copy));
                continue;
            }
            WriteObject(r);
            if (r.Action == "Refused")
                WriteError(new ErrorRecord(new InvalidOperationException(r.State == nameof(SkillState.Edited)
                        ? $"{r.Path} was edited. -Force takes it anyway; the edited copy goes to the Recycle Bin."
                        : $"{r.Path} is a link or was not installed by pwshCommander, so it is left alone. Move it away first."),
                    "PcSkill" + r.State, ErrorCategory.ResourceExists, r.Path));
            else Done(r);
        }
    }

    private protected virtual void Done(PcSkillInfo r) { }
}

/// <summary>
/// Install-PcSkill [-Agent] [-Path] [-Force] [-WhatIf]: installs or updates the agent skill for writing plugins, by
/// default for the agents found on this computer.
/// </summary>
[Cmdlet(VerbsLifecycle.Install, "PcSkill", SupportsShouldProcess = true)]
[OutputType(typeof(PcSkillInfo))]
public sealed class InstallSkillCmdlet : SkillCommand
{
    private bool _written;

    private protected override string What => "Install the agent skill for writing plugins";

    private protected override AgentSkill.Target[] Default()
    {
        var found = AgentSkill.KnownTargets().Where(AgentSkill.Found).ToArray();
        if (found.Length == 0)
            WriteError(new ErrorRecord(new InvalidOperationException(
                "No agent was found (Claude Code, Codex, Copilot, Gemini CLI). Name one with -Agent, or a skills folder with -Path."),
                "PcSkillNoAgent", ErrorCategory.ObjectNotFound, null));
        return found;
    }

    private protected override PcSkillInfo Work(AgentSkill.Target target) => AgentSkill.Install(target, Force);

    private protected override void Done(PcSkillInfo r) => _written |= r.Action != "None";

    protected override void EndProcessing()
    {
        base.EndProcessing();
        if (_written)
            WriteInformation(new HostInformationMessage { Message = "Start a new agent session if the skill does not show up." }, ["PSHOST"]);
    }
}

/// <summary>Uninstall-PcSkill [-Agent] [-Path] [-Force] [-WhatIf]: removes our copies, by default from all known folders.</summary>
[Cmdlet(VerbsLifecycle.Uninstall, "PcSkill", SupportsShouldProcess = true)]
[OutputType(typeof(PcSkillInfo))]
public sealed class UninstallSkillCmdlet : SkillCommand
{
    private protected override string What => "Remove the agent skill for writing plugins";

    private protected override AgentSkill.Target[] Default() => AgentSkill.KnownTargets();

    private protected override PcSkillInfo Work(AgentSkill.Target target) => AgentSkill.Uninstall(target, Force);
}
