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
        return path;
    }
}
