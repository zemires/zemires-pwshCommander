// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Bridge;

internal static class Paths
{
    private const string Qualified = @"Microsoft.PowerShell.Core\FileSystem::";
    private const string Short = "FileSystem::";

    /// <summary>
    /// A file-system path without its provider prefix. pwsh reports a location on a share without a drive
    /// letter as <c>Microsoft.PowerShell.Core\FileSystem::\\server\share</c>; the app works with
    /// <c>\\server\share</c>, which every cmdlet and .NET API accepts. Other paths are returned as they are.
    /// </summary>
    public static string Plain(string path)
    {
        if (string.IsNullOrEmpty(path)) return path;
        if (path.StartsWith(Qualified, StringComparison.OrdinalIgnoreCase)) return path[Qualified.Length..];
        if (path.StartsWith(Short, StringComparison.OrdinalIgnoreCase)) return path[Short.Length..];
        // The Network provider without its drive, as pwsh reports it after `cd \\server\share` typed while on
        // Network: (a path starting with \ is relative to the current provider): back on the drive.
        foreach (var prefix in NetworkPrefixes)
            if (path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                return NetworkProvider.ProviderName + @":\" + path[prefix.Length..].TrimStart('\\');
        // A plugin drive's provider path (its root is the drive's name): PcScript::Demo\sub is Demo:\sub.
        foreach (var prefix in ScriptPrefixes)
            if (path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                var parts = ScriptDriveProvider.Split(path[prefix.Length..]);
                if (parts.Length > 0) return parts[0] + @":\" + string.Join('\\', parts.Skip(1));
            }
        return path;
    }

    private static readonly string[] ScriptPrefixes =
        { @"PwshCommander.Bridge\" + ScriptDriveProvider.ProviderName + "::", ScriptDriveProvider.ProviderName + "::" };

    private static readonly string[] NetworkPrefixes =
        { @"PwshCommander.Bridge\" + NetworkProvider.ProviderName + "::", NetworkProvider.ProviderName + "::" };

    /// <summary>
    /// A path for Set-Location: a UNC path is pinned to the FileSystem provider, since in another provider
    /// (Network:, HKCU:) a path starting with \ is taken as relative to that provider's root.
    /// </summary>
    public static string ForCd(string path) =>
        path.StartsWith(@"\\", StringComparison.Ordinal) ? Short + path : path;
}
