// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// macOS spike only (prepare.ts): stands in for the WPF files left out of the portable bridge build.
namespace PwshCommander.Bridge;

internal sealed class Media
{
    public const int VisionSide = 1568;
    public Task<object> Get(string path, bool decode, string? raw = null) => throw new PlatformNotSupportedException();
    internal static string Local(string path, TimeSpan? wait = null, long limit = long.MaxValue) => throw new PlatformNotSupportedException();
    public Task<object> Info(string path) => throw new PlatformNotSupportedException();
    public Task<(string Data, int Bytes)> VisionJpeg(string path) => throw new PlatformNotSupportedException();
}

internal static class FileClipboard
{
    public static Task<object?> Get() => throw new PlatformNotSupportedException();
    public static Task<object?> Clear() => throw new PlatformNotSupportedException();
    public static Task<bool> Set(IReadOnlyList<string> paths, bool cut) => throw new PlatformNotSupportedException();
}
