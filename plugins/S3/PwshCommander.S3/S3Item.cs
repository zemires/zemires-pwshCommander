// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.S3;

/// <summary>
/// An item of the S3: drive (PSTypeName <see cref="TypeName"/>): a profile, a bucket, a folder (a key prefix, with or
/// without a <c>folder/</c> marker object) or an object. Properties that do not apply to the kind are null.
/// <see cref="LastWriteTime"/> is local time. <see cref="Url"/> never carries a query. No item holds a credential.
/// </summary>
public sealed class S3Item
{
    public const string TypeName = "PwshCommander.S3.Item";

    public string Name { get; init; } = "";
    public bool PSIsContainer { get; init; }
    /// <summary>Profile, Bucket, Folder or Object.</summary>
    public string Kind { get; init; } = "";
    public long? Length { get; init; }
    public DateTime? LastWriteTime { get; init; }

    // Profile
    /// <summary>The profile's name in the config (Name is the folder shown: "(environment)", or with " (2)" when two
    /// profiles would share a folder).</summary>
    public string? Profile { get; init; }
    /// <summary>How the profile signs in: keys, sso, login, process, role, web identity, environment, unknown.</summary>
    public string? CredentialKind { get; init; }
    public string? Endpoint { get; init; }
    public bool? IsDefault { get; init; }

    // Profile and bucket
    public string? Region { get; init; }

    // Bucket
    public DateTime? CreationDate { get; init; }
    /// <summary>Opened by path, not listed by ListBuckets (kept in s3-buckets.json).</summary>
    public bool? Remembered { get; init; }

    // Object
    public string? Bucket { get; init; }
    public string? Key { get; init; }
    public string? StorageClass { get; init; }
    public string? ETag { get; init; }
    /// <summary><c>s3://bucket/key</c>.</summary>
    public string? Uri { get; init; }
    public string? Url { get; init; }

    public override string ToString() => Name;

    internal static DateTime? Local(DateTime utc) => utc == default ? null : DateTime.SpecifyKind(utc, DateTimeKind.Utc).ToLocalTime();

    internal static S3Item Folder(string name) => new() { Name = name, PSIsContainer = true, Kind = "Folder" };
}
