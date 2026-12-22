// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

namespace PwshCommander.Azure;

public enum AzureLevel { Root, Tenant, Subscription, Account, Container, Blob }

/// <summary>A path on the Az: drive: tenant\subscription\account\container\blob/path.</summary>
public sealed record AzurePath(string Tenant, string Subscription, string Account, string Container, string BlobPath)
{
    public static AzurePath Parse(string providerPath)
    {
        var parts = (providerPath ?? "").Split(new[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
        string At(int i) => i < parts.Length ? parts[i] : "";
        var blob = parts.Length > 4 ? string.Join("/", parts.Skip(4)) : "";
        return new AzurePath(At(0), At(1), At(2), At(3), blob);
    }

    public AzureLevel Level =>
        Tenant.Length == 0 ? AzureLevel.Root :
        Subscription.Length == 0 ? AzureLevel.Tenant :
        Account.Length == 0 ? AzureLevel.Subscription :
        Container.Length == 0 ? AzureLevel.Account :
        BlobPath.Length == 0 ? AzureLevel.Container :
        AzureLevel.Blob;

    public AzurePath Parent
    {
        get
        {
            switch (Level)
            {
                case AzureLevel.Root:
                case AzureLevel.Tenant: return Parse("");
                case AzureLevel.Subscription: return this with { Subscription = "" };
                case AzureLevel.Account: return this with { Account = "" };
                case AzureLevel.Container: return this with { Container = "" };
                default:
                    var i = BlobPath.LastIndexOf('/');
                    return this with { BlobPath = i < 0 ? "" : BlobPath[..i] };
            }
        }
    }

    public AzurePath Child(string name) => Level switch
    {
        AzureLevel.Root => this with { Tenant = name },
        AzureLevel.Tenant => this with { Subscription = name },
        AzureLevel.Subscription => this with { Account = name },
        AzureLevel.Account => this with { Container = name },
        AzureLevel.Container => this with { BlobPath = name },
        _ => this with { BlobPath = BlobPath + "/" + name },
    };

    public string ToProviderPath() => string.Join("\\", new[] { Tenant, Subscription, Account, Container }
        .Concat(BlobPath.Length == 0 ? Array.Empty<string>() : BlobPath.Split('/'))
        .TakeWhile(s => s.Length > 0));

    public string BlobPrefix => BlobPath.Length == 0 ? "" : BlobPath + "/";
}

public static class AzureNames
{
    static readonly char[] Unsafe = { '\\', '/', ':', '*', '?' };

    public static bool IsSafe(string name) => name.IndexOfAny(Unsafe) < 0;

    static readonly char[] Separators = { '\\', '/', ':' };

    /// <summary>A label taken from a display name as one path segment: <c>\</c>, <c>/</c> and <c>:</c> become <c>_</c>.</summary>
    public static string PathSafe(string name) =>
        name.IndexOfAny(Separators) < 0 ? name : string.Concat(name.Select(c => Array.IndexOf(Separators, c) >= 0 ? '_' : c));

    /// <summary>A subscription's folder: its display name made path-safe, with <c> (&lt;first 8 of the id&gt;)</c>
    /// when that changed it, when it has <c>*</c> or <c>?</c>, or when another subscription of the tenant has the same
    /// name. No name at all: the id.</summary>
    public static string SubscriptionFolder(string displayName, string id, bool duplicate)
    {
        if (string.IsNullOrEmpty(displayName)) return id;
        var safe = PathSafe(displayName);
        return duplicate || !IsSafe(displayName) ? $"{safe} ({(id.Length > 8 ? id[..8] : id)})" : safe;
    }
}
