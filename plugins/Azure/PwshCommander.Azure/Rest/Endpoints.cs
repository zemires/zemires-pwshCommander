// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Collections;

namespace PwshCommander.Azure.Rest;

/// <summary>Where Azure is. The test overrides apply only on loopback: <c>PWSHCMD_AZURE_ARM_URL</c> (http(s) on
/// 127.0.0.1, localhost or [::1]) and, only with it, <c>PWSHCMD_AZURE_TEST_TOKEN</c> and
/// <c>PWSHCMD_AZURE_TEST_EMULATOR_PORT</c> (the emulator's default port).</summary>
public static class Endpoints
{
    public static readonly Uri DefaultArm = new("https://management.azure.com/");

    internal sealed record Settings(Uri Arm, bool TestMode, string? TestToken, int? EmulatorPort = Connections.Emulator.StandardPort);

    static readonly Lazy<Settings> current = new(() => From(Environment()));

    public static Uri Arm => current.Value.Arm;
    public static bool TestMode => current.Value.TestMode;
    public static string? TestToken => current.Value.TestToken;
    /// <summary>The port of <c>#emulator</c>; null in test mode when none is set, so tests never look for a real one.</summary>
    internal static int? EmulatorPort => current.Value.EmulatorPort;

    internal static IReadOnlyDictionary<string, string?> Environment()
    {
        var env = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry e in System.Environment.GetEnvironmentVariables())
            env[(string)e.Key] = e.Value as string;
        return env;
    }

    internal static Settings From(IReadOnlyDictionary<string, string?> env)
    {
        var url = env.GetValueOrDefault("PWSHCMD_AZURE_ARM_URL");
        if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url, UriKind.Absolute, out var uri) || !IsLoopback(uri))
            return new Settings(DefaultArm, false, null);
        var token = env.GetValueOrDefault("PWSHCMD_AZURE_TEST_TOKEN");
        int? emulator = int.TryParse(env.GetValueOrDefault("PWSHCMD_AZURE_TEST_EMULATOR_PORT"), out var port) ? port : null;
        return new Settings(uri, true, string.IsNullOrEmpty(token) ? null : token, emulator);
    }

    internal static bool IsLoopback(Uri uri) =>
        (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) &&
        (uri.Host == "127.0.0.1" || uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || uri.Host == "[::1]");
}
