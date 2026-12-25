// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using PwshCommander.Azure.Auth;
using PwshCommander.Azure.Rest;

namespace PwshCommander.Azure.Connections;

/// <summary>
/// The local storage emulator (Azurite): <c>#emulator</c> on the default port, <c>#emulator-&lt;port&gt;</c> on any
/// other, always 127.0.0.1 and the published development account. <c>Az:\</c> shows the default port and those of
/// <c>PWSHCMD_AZURE_EMULATOR_PORTS</c> (<c>10010,10020</c>) while an emulator answers there; a path works anyway.
/// </summary>
internal sealed record Emulator(string Folder, int Port)
{
    public const int StandardPort = 10000;
    public const string PortsVariable = "PWSHCMD_AZURE_EMULATOR_PORTS";
    const string Word = "emulator";
    const string AccountName = "devstoreaccount1";
    // Published by Microsoft for every emulator, no secret: https://learn.microsoft.com/azure/storage/common/storage-connect-azurite
    const string AccountKey = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

    /// <summary>Connection names the emulator keeps for itself.</summary>
    public static bool IsReserved(string name) =>
        name.Equals(Word, StringComparison.OrdinalIgnoreCase) || name.StartsWith(Word + "-", StringComparison.OrdinalIgnoreCase);

    /// <summary>The emulator of a folder name (<c>#emulator-10010</c>), or null when it names none (or no valid port).</summary>
    public static Emulator? Of(string folder, int defaultPort)
    {
        var name = folder.TrimStart('#');
        if (!IsReserved(name)) return null;
        if (name.Length == Word.Length) return new Emulator("#" + Word, defaultPort);
        return ParsePort(name[(Word.Length + 1)..]) is { } port ? new Emulator($"#{Word}-{port}", port) : null;
    }

    static int? ParsePort(string text) =>
        int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var p) && p is >= 1 and <= 65535 ? p : null;

    /// <summary>The emulators the root looks for: the default port (none in tests without one), then the configured.</summary>
    public static IReadOnlyList<Emulator> Configured(int? defaultPort, string? ports) =>
        (defaultPort is { } d ? new[] { new Emulator("#" + Word, d) } : [])
        .Concat((ports ?? "").Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries)
            .Select(ParsePort).OfType<int>().Distinct().Where(p => p != defaultPort).Order()
            .Select(p => new Emulator($"#{Word}-{p}", p)))
        .ToList();

    public Uri Endpoint => new($"http://127.0.0.1:{Port}/{AccountName}");

    public AccountInfo ToAccount() => new(AccountName, "", Endpoint, "", "", "", false)
    {
        Connection = Folder,
        Credential = new SharedKeyCredential(Folder, AccountName, AccountKey, Port),
    };

    // ---- is it running?

    static readonly TimeSpan ConnectLimit = TimeSpan.FromMilliseconds(200);
    static readonly TimeSpan AnswerLimit = TimeSpan.FromSeconds(1);
    static readonly Lazy<HttpClient> probe = new(() =>
        new HttpClient(new SocketsHttpHandler { UseProxy = false, AllowAutoRedirect = false, ConnectTimeout = ConnectLimit }) { Timeout = AnswerLimit });

    /// <summary>Whether a Blob service answers on the port: any answer with a storage header (this request is not
    /// signed, so it is refused). Another program on the port does not count.</summary>
    public async Task<bool> Answers(CancellationToken ct)
    {
        try
        {
            using var r = await probe.Value.GetAsync(new Uri(Endpoint.AbsoluteUri + "?comp=list"), HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            return r.Headers.Contains("x-ms-request-id") || r.Headers.Contains("x-ms-error-code") ||
                   r.Headers.Server.ToString().StartsWith("Azurite", StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException) { return false; }
    }

    /// <summary>Those that answer, asked at the same time.</summary>
    public static IReadOnlyList<Emulator> Running(IReadOnlyList<Emulator> all, CancellationToken ct)
    {
        var up = Task.WhenAll(all.Select(e => Task.Run(() => e.Answers(ct)))).GetAwaiter().GetResult();
        return all.Where((_, i) => up[i]).ToList();
    }
}
