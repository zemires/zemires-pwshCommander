// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Azure;

/// <summary>
/// An item of the Az: drive (PSTypeName <see cref="TypeName"/>): a saved connection, the local emulator, a tenant, subscription, storage account,
/// container, folder (a blob name prefix, a directory of a hierarchical-namespace account, or a virtual folder) or
/// blob. Properties that do not apply to the kind are null. <see cref="LastWriteTime"/> is local time.
/// <see cref="Url"/> (containers and blobs) never carries a query.
/// </summary>
public sealed class AzureItem
{
    public const string TypeName = "PwshCommander.Azure.Item";

    public string Name { get; init; } = "";
    public bool PSIsContainer { get; init; }
    /// <summary>Connection, Emulator, Tenant, Subscription, StorageAccount, Container, Folder or Blob.</summary>
    public string Kind { get; init; } = "";
    public long? Length { get; init; }
    public DateTime? LastWriteTime { get; init; }

    // Tenant
    public string? DisplayName { get; init; }
    public string? TenantId { get; init; }

    // Subscription
    public string? SubscriptionId { get; init; }
    public string? State { get; init; }

    // Storage account
    public string? Location { get; init; }
    public string? Sku { get; init; }
    /// <summary>The account's kind (StorageV2, BlobStorage…); <see cref="Kind"/> is the item's.</summary>
    public string? AccountKind { get; init; }
    public bool? HnsEnabled { get; init; }
    public string? BlobEndpoint { get; init; }

    // Saved connection
    /// <summary>Sas, AccountKey, SignIn or Anonymous.</summary>
    public string? Access { get; init; }
    /// <summary>When its SAS ends (local time).</summary>
    public DateTime? Expires { get; init; }

    // Container
    public string? PublicAccess { get; init; }
    public string? LeaseState { get; init; }

    // Blob
    public string? ContentType { get; init; }
    public string? AccessTier { get; init; }
    public string? BlobType { get; init; }
    public string? ETag { get; init; }
    public string? Url { get; init; }

    public override string ToString() => Name;

    internal static DateTime? Local(DateTime utc) => utc == default ? null : DateTime.SpecifyKind(utc, DateTimeKind.Utc).ToLocalTime();

    internal static AzureItem Folder(string name, DateTime? lastWrite = null) =>
        new() { Name = name, PSIsContainer = true, Kind = "Folder", LastWriteTime = lastWrite };
}
