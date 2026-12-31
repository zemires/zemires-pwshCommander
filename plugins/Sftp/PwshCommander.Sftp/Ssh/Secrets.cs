// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections.Concurrent;
using System.Text;
using PwshCommander.Azure.Auth;
using PwshCommander.Sftp.Config;
using Renci.SshNet;

namespace PwshCommander.Sftp.Ssh;

/// <summary>
/// What the user unlocked, for this process only: key files and passwords; and the passwords saved in Windows Credential
/// Manager (<c>pwshCommander:sftp:user@host:port</c>). A password the server refused is not given out again until
/// a new one is set, so listings cannot lock the account.
/// </summary>
internal sealed class Secrets(ICredentialVault vault)
{
    public const string Prefix = "pwshCommander:sftp:";

    public static readonly Secrets Shared = new(new WindowsCredentialVault());

    readonly ConcurrentDictionary<string, (DateTime Written, PrivateKeyFile Key)> keys = new(StringComparer.OrdinalIgnoreCase);
    readonly ConcurrentDictionary<string, string> passwords = new(StringComparer.Ordinal);
    readonly ConcurrentDictionary<string, string> refused = new(StringComparer.Ordinal);

    public PrivateKeyFile? Key(string path) =>
        keys.TryGetValue(path, out var k) && k.Written == File.GetLastWriteTimeUtc(path) ? k.Key : null;

    public void Unlocked(string path, PrivateKeyFile key) => keys[path] = (File.GetLastWriteTimeUtc(path), key);

    public string? Password(SftpHost host)
    {
        var account = host.Account;
        var password = passwords.TryGetValue(account, out var p) ? p : Saved(account);
        return password != null && refused.TryGetValue(account, out var r) && r == password ? null : password;
    }

    public void Accepted(SftpHost host, string password)
    {
        refused.TryRemove(host.Account, out _);
        passwords[host.Account] = password;
    }

    public void Refused(SftpHost host, string password)
    {
        refused[host.Account] = password;
        passwords.TryRemove(host.Account, out _);
    }

    string? Saved(string account)
    {
        try
        {
            var target = Prefix + account;
            foreach (var (name, secret) in vault.Enumerate(target))
                if (name.Equals(target, StringComparison.OrdinalIgnoreCase)) return Encoding.UTF8.GetString(secret);
        }
        catch (IOException) { /* as without a saved one */ }
        return null;
    }

    public bool IsSaved(SftpHost host, string password) => Saved(host.Account) == password;

    public void Save(SftpHost host, string password) => vault.Write(Prefix + host.Account, host.User, Encoding.UTF8.GetBytes(password));

    /// <summary>Removes the saved password and forgets the one in memory; false when none was saved.</summary>
    public bool Remove(SftpHost host)
    {
        passwords.TryRemove(host.Account, out _);
        return vault.Delete(Prefix + host.Account);
    }
}
