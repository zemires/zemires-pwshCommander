// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure.Connections;

/// <summary>
/// The <c>#…</c> folders of <c>Az:\</c>: saved connections, each one generic credential <c>pwshCommander:azure:&lt;name&gt;</c>
/// in Windows Credential Manager holding everything about it, and the local emulators. The vault is asked again for
/// each listing, since every terminal tab is a process of its own; a lookup by name is remembered for a second.
/// <c>PWSHCMD_AZURE_CREDENTIAL_PREFIX</c> (it must start with <c>pwshCommander-test:</c>) keeps tests off the user's.
/// </summary>
public sealed class AzureConnections
{
    internal const string Prefix = "pwshCommander:azure:";
    const string TestPrefix = "pwshCommander-test:";
    static readonly TimeSpan Remembered = TimeSpan.FromSeconds(1);

    static readonly Lazy<AzureConnections> shared = new(() =>
    {
        var prefix = Environment.GetEnvironmentVariable("PWSHCMD_AZURE_CREDENTIAL_PREFIX");
        return new AzureConnections(new WindowsCredentialVault(),
            prefix?.StartsWith(TestPrefix, StringComparison.Ordinal) == true ? prefix : Prefix, Endpoints.EmulatorPort, TimeProvider.System);
    });

    /// <summary>Replaces <see cref="Shared"/> in a unit test's own flow.</summary>
    internal static readonly AsyncLocal<AzureConnections?> Override = new();

    public static AzureConnections Shared => Override.Value ?? shared.Value;

    readonly ICredentialVault vault;
    readonly string prefix;
    readonly int? emulatorPort;
    readonly TimeProvider clock;
    readonly object gate = new();
    (DateTimeOffset At, IReadOnlyList<Saved> All)? last;

    /// <summary>An entry of the vault; <see cref="Error"/> instead of a connection when it is damaged.</summary>
    internal sealed record Saved(string Name, AzureConnection? Connection, string? Error);

    internal AzureConnections(ICredentialVault vault, string prefix, int? emulatorPort, TimeProvider clock)
    {
        this.vault = vault;
        this.prefix = prefix;
        this.emulatorPort = emulatorPort;
        this.clock = clock;
    }

    // ---- saved connections

    internal IReadOnlyList<Saved> Read()
    {
        var all = vault.Enumerate(prefix).Select(e =>
        {
            var name = e.Target[prefix.Length..];
            try { return new Saved(name, AzureConnection.Deserialize(name, e.Secret), null); }
            catch (InvalidDataException ex) { return new Saved(name, null, ex.Message); }
        }).OrderBy(s => s.Name, StringComparer.OrdinalIgnoreCase).ToList();
        lock (gate) last = (clock.GetUtcNow(), all);
        return all;
    }

    Saved? Lookup(string folder)
    {
        var name = folder.TrimStart('#');
        IReadOnlyList<Saved>? all;
        lock (gate) all = last is { } l && clock.GetUtcNow() - l.At <= Remembered ? l.All : null;
        return (all ?? Read()).FirstOrDefault(s => s.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>The readable connections (all, or the one of that name); <paramref name="warn"/> gets the damaged.</summary>
    public IReadOnlyList<AzureConnection> Get(string? name, Action<string>? warn = null)
    {
        var plain = string.IsNullOrEmpty(name) ? null : AzureConnection.PlainName(name);
        var found = new List<AzureConnection>();
        foreach (var s in Read())
        {
            if (plain != null && !s.Name.Equals(plain, StringComparison.OrdinalIgnoreCase)) continue;
            if (s.Connection != null) found.Add(s.Connection);
            else warn?.Invoke(s.Error!);
        }
        return found;
    }

    public bool Exists(string name)
    {
        var plain = AzureConnection.PlainName(name);
        return Read().Any(s => s.Name.Equals(plain, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>Saves the connection (replacing one of that name).</summary>
    public void Save(AzureConnection connection)
    {
        var entry = connection.Serialize();
        if (entry.Length > WindowsCredentialVault.MaxSecret)
            throw new ArgumentException($"The connection is too long for Windows Credential Manager ({entry.Length} of at most {WindowsCredentialVault.MaxSecret} bytes).");
        vault.Write(prefix + connection.Name, connection.Account, entry);
        lock (gate) last = null;
    }

    /// <summary>Removes the saved entry, damaged ones too; nothing in Azure changes. False when there is none.</summary>
    public bool Remove(string name)
    {
        var plain = AzureConnection.PlainName(name);
        var removed = plain.Length > 0 && vault.Delete(prefix + plain);
        lock (gate) last = null;
        return removed;
    }

    /// <summary>Lists once with the connection: null when that works, else why not.</summary>
    public static string? Test(AzureConnection connection)
    {
        var blobs = new BlobClient();
        var account = connection.ToAccount();
        var tenant = connection.Tenant ?? "";
        try
        {
            if (connection.Container is { } c) _ = blobs.ListBlobs(account, tenant, c, "", maxResults: 1).FirstOrDefault();
            else _ = blobs.ListContainers(account, tenant).FirstOrDefault();
            return null;
        }
        catch (Exception e) when (e is AzureRequestException or AzureSignInException) { return e.Message; }
    }

    // ---- folders of the root

    /// <summary>The container a folder is limited to, or null.</summary>
    internal string? ContainerOf(string folder) => Emulator.IsReserved(folder.TrimStart('#')) ? null : Lookup(folder)?.Connection?.Container;

    /// <summary>The account behind a folder of the root and the tenant whose token it uses; null when there is none.
    /// A damaged entry throws.</summary>
    internal (AccountInfo Account, string Tenant)? Account(string folder)
    {
        if (Emulator.Of(folder, emulatorPort ?? Emulator.StandardPort) is { } e) return (e.ToAccount(), "");
        if (Emulator.IsReserved(folder.TrimStart('#')) || Lookup(folder) is not { } s) return null;
        if (s.Connection is not { } c) throw new AzureRequestException(0, "DamagedConnection", s.Error!);
        return (c.ToAccount(), c.Tenant ?? "");
    }

    /// <summary>The item of one folder, without any request; null when there is none.</summary>
    internal AzureItem? Item(string folder)
    {
        if (Emulator.Of(folder, emulatorPort ?? Emulator.StandardPort) is { } e) return Item(e);
        if (Emulator.IsReserved(folder.TrimStart('#')) || Lookup(folder) is not { } s) return null;
        return s.Connection is { } c ? Item(c) : new AzureItem { Name = "#" + s.Name, PSIsContainer = true, Kind = "Connection", DisplayName = "damaged" };
    }

    static AzureItem Item(Emulator e) => new()
    {
        Name = e.Folder, PSIsContainer = true, Kind = "Emulator", DisplayName = $"Azurite on port {e.Port}", BlobEndpoint = e.Endpoint.AbsoluteUri,
    };

    static AzureItem Item(AzureConnection c) => new()
    {
        Name = "#" + c.Name, PSIsContainer = true, Kind = "Connection", DisplayName = c.Container == null ? c.Account : $"{c.Account}/{c.Container}",
        BlobEndpoint = c.Endpoint.AbsoluteUri, Access = c.Access.ToString(), Expires = c.Expires,
    };

    /// <summary>The folders the root shows: emulators that answer, then the connections (<paramref name="warn"/>
    /// gets one message per damaged entry, which is left out).</summary>
    internal IReadOnlyList<AzureItem> Items(Action<string>? warn, CancellationToken ct)
    {
        var configured = Emulator.Configured(emulatorPort, Environment.GetEnvironmentVariable(Emulator.PortsVariable));
        var items = Emulator.Running(configured, ct).Select(Item).ToList();
        IReadOnlyList<Saved> saved = [];
        try { saved = Read(); }
        catch (IOException e) { warn?.Invoke(e.Message); }
        foreach (var s in saved)
            if (s.Connection is { } c) items.Add(Item(c));
            else warn?.Invoke(s.Error!);
        return items;
    }
}
