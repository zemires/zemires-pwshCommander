// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.S3;

public enum S3Level { Root, Profile, Bucket, Key }

/// <summary>A path on the S3: drive: <c>profile\bucket\key\segments</c> (the key's segments joined with <c>/</c>).</summary>
public sealed record S3Path(string Profile, string Bucket, string Key)
{
    public static S3Path Parse(string providerPath)
    {
        var parts = (providerPath ?? "").Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        string At(int i) => i < parts.Length ? parts[i] : "";
        return new S3Path(At(0), At(1), parts.Length > 2 ? string.Join('/', parts.Skip(2)) : "");
    }

    public S3Level Level =>
        Profile.Length == 0 ? S3Level.Root :
        Bucket.Length == 0 ? S3Level.Profile :
        Key.Length == 0 ? S3Level.Bucket :
        S3Level.Key;

    public S3Path Parent => Level switch
    {
        S3Level.Root or S3Level.Profile => new S3Path("", "", ""),
        S3Level.Bucket => this with { Bucket = "" },
        _ => this with { Key = Key.LastIndexOf('/') is var i and >= 0 ? Key[..i] : "" },
    };

    public S3Path Child(string name) => Level switch
    {
        S3Level.Root => this with { Profile = name },
        S3Level.Profile => this with { Bucket = name },
        S3Level.Bucket => this with { Key = name },
        _ => this with { Key = Key + "/" + name },
    };

    /// <summary>The last name of the path.</summary>
    public string Name => Level switch
    {
        S3Level.Root => "",
        S3Level.Profile => Profile,
        S3Level.Bucket => Bucket,
        _ => Key[(Key.LastIndexOf('/') + 1)..],
    };

    public string ToProviderPath() => string.Join('\\', new[] { Profile, Bucket }
        .Concat(Key.Length == 0 ? [] : Key.Split('/'))
        .TakeWhile(s => s.Length > 0));

    /// <summary>The key prefix of the folder at this path ("" at a bucket).</summary>
    public string KeyPrefix => Key.Length == 0 ? "" : Key + "/";

    public string Display => "S3:\\" + ToProviderPath();

    /// <summary>Whether an object's name (the part of its key below a folder) can be one path segment: not empty,
    /// not <c>.</c> or <c>..</c>, without <c>\</c> or <c>/</c>.</summary>
    public static bool Addressable(string name) =>
        name.Length > 0 && name is not "." and not ".." && name.IndexOf('\\') < 0 && name.IndexOf('/') < 0;
}
