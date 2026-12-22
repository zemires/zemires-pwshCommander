// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// New-PcSession -Command &lt;string&gt; [-Title] [-Path]: opens a terminal tab in the app and types the command
/// there once its session is ready, echoed and in its history like any command (a container's shell, ssh,
/// docker logs -f). Returns at once. The tab starts in -Path, else in this session's folder when it is on disk.
/// </summary>
[Cmdlet(VerbsCommon.New, "PcSession")]
public sealed class NewSessionCmdlet : PSCmdlet
{
    [Parameter(Mandatory = true, Position = 0)]
    [AllowEmptyString]
    public string Command { get; set; } = "";

    /// <summary>The tab's title instead of its location.</summary>
    [Parameter]
    public string Title { get; set; } = "";

    /// <summary>The folder the new session starts in.</summary>
    [Parameter]
    public string? Path { get; set; }

    protected override void EndProcessing()
    {
        // Listing runspaces load the plugins too: there it would open a tab per runspace, or one per listing.
        if (LanguagePrimitives.IsTrue(SessionState.PSVariable.GetValue("__pcPool")))
            ThrowTerminatingError(new ErrorRecord(new InvalidOperationException(
                "New-PcSession is not available in listing runspaces (a plugin's top level, a column or a drive): call it from a command."),
                "PcSessionInPool", ErrorCategory.InvalidOperation, null));
        if (string.IsNullOrWhiteSpace(Command))
            ThrowTerminatingError(new ErrorRecord(new ArgumentException("New-PcSession: -Command is empty."), "PcSessionCommand", ErrorCategory.InvalidArgument, null));
        string cwd;
        if (!string.IsNullOrEmpty(Path)) cwd = Paths.Plain(GetUnresolvedProviderPathFromPSPath(Path));
        else
        {
            var loc = SessionState.Path.CurrentLocation;
            cwd = loc.Provider.Name == "FileSystem" ? Paths.Plain(loc.ProviderPath) : "";
        }
        Engine.Send(new { t = "newSession", command = Command, title = Title, cwd });
    }
}
