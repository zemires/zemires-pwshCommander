// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Management.Automation;
using System.Net;
using PwshCommander.Sftp.Config;
using PwshCommander.Sftp.Ssh;

namespace PwshCommander.Sftp;

/// <summary>
/// <c>Connect-SftpHost web01</c>: signs in to a host of the SFTP: drive, asking in the terminal for what it needs (the host
/// key, a passphrase, a password, the server's own questions). The connection is then the drive's, in every runspace of
/// the process. SSH.NET connects on a worker thread and asks from others; every question runs here, on the pipeline
/// thread, which alone may use the host.
/// </summary>
[Cmdlet(VerbsCommunications.Connect, "SftpHost")]
public sealed class ConnectSftpHostCommand : PSCmdlet, IDisposable
{
    /// <summary>A host's folder, <c>user@host[:port]</c>, or any path on the SFTP: drive.</summary>
    [Parameter(Mandatory = true, Position = 0)]
    [Alias("LiteralPath")]
    [ValidateNotNullOrEmpty]
    public string Name { get; set; } = "";

    readonly CancellationTokenSource stop = new();

    protected override void StopProcessing() => stop.Cancel();

    public void Dispose() => stop.Dispose();

    protected override void ProcessRecord()
    {
        var folder = SftpPath.Parse(Name).Host;
        var host = SftpHosts.Shared.Named(folder);
        if (host == null)
        {
            WriteError(new ErrorRecord(new ArgumentException($"Not a host: '{Name}'. Type {HostSpec.Expected}."), "SftpArgument", ErrorCategory.InvalidArgument, Name));
            return;
        }
        using var questions = new BlockingCollection<Action>();
        var work = Task.Run(() =>
        {
            try { return SftpConnections.Shared.SignIn(host, new Prompts(this, questions, stop.Token), stop.Token); }
            finally { questions.CompleteAdding(); }
        });
        try
        {
            foreach (var question in questions.GetConsumingEnumerable()) question();
        }
        finally
        {
            // A question the user stopped (Ctrl+C throws out of it) must not leave the worker waiting for its answer.
            if (!work.IsCompleted) stop.Cancel();
            try { work.Wait(TimeSpan.FromSeconds(5)); }
            catch (AggregateException) { }
        }
        try
        {
            var home = work.GetAwaiter().GetResult();
            Host.UI.WriteLine($"Connected to {host.Folder} ({host.User}@{host.HostName}:{host.Port}), home {home}.");
        }
        catch (OperationCanceledException) { throw new PipelineStoppedException(); }
        catch (Exception ex) when (ex is SftpSignInException or SftpHostKeyException or IOException or UnauthorizedAccessException)
        {
            WriteError(SftpProvider.Record(ex, Name));
        }
    }

    /// <summary>Hands each question to the pipeline thread and waits for its answer.</summary>
    sealed class Prompts(ConnectSftpHostCommand cmdlet, BlockingCollection<Action> questions, CancellationToken ct) : ISignInPrompts
    {
        T Ask<T>(Func<System.Management.Automation.Host.PSHostUserInterface, T> question)
        {
            var answer = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
            questions.Add(() =>
            {
                try { answer.SetResult(question(cmdlet.Host.UI)); }
                catch (Exception e)
                {
                    answer.SetException(e);
                    throw;
                }
            }, ct);
            return answer.Task.WaitAsync(ct).GetAwaiter().GetResult();
        }

        static string? Hidden(System.Management.Automation.Host.PSHostUserInterface ui, string prompt)
        {
            ui.Write(prompt);
            using var typed = ui.ReadLineAsSecureString();
            return typed == null ? null : new NetworkCredential("", typed).Password;
        }

        static bool Yes(string? answer) => answer?.Trim().ToLowerInvariant() is "y" or "yes";

        public bool TrustHost(string host, string keyType, string fingerprint, bool otherTypesKnown) => Ask(ui =>
        {
            ui.WriteLine($"The authenticity of host '{Clean(host)}' can't be established.");
            ui.WriteLine($"{Clean(keyType)} key fingerprint is {fingerprint}.");
            if (otherTypesKnown) ui.WriteWarningLine("known_hosts has keys of other types for this host, but the server does not offer them. Make sure that this is expected.");
            ui.Write("Trust this key and add it to known_hosts? [y/N] ");
            return Yes(ui.ReadLine());
        });

        public string? Passphrase(string keyFile) => Ask(ui => Hidden(ui, $"Passphrase for {keyFile} (Enter to skip): "));

        public string? Password(string account) => Ask(ui => Hidden(ui, $"Password for {account}: "));

        public string? Answer(string instruction, string question, bool echo) => Ask(ui =>
        {
            if (!string.IsNullOrWhiteSpace(instruction)) ui.WriteLine(Clean(instruction));
            if (!echo) return Hidden(ui, Clean(question));
            ui.Write(Clean(question));
            return ui.ReadLine();
        });

        public bool SavePassword(string account) => Ask(ui =>
        {
            ui.Write($"Save the password for {account} in Windows Credential Manager? [y/N] ");
            return Yes(ui.ReadLine());
        });

        public void Say(string message) => Ask(ui =>
        {
            ui.WriteLine(message);
            return true;
        });

        /// <summary>The server's text without control characters: it could otherwise rewrite the terminal.</summary>
        static string Clean(string s) => new([.. s.Where(c => !char.IsControl(c) || c is '\n' or '\t')]);
    }
}
