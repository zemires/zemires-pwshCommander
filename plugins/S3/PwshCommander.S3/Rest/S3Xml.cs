// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Xml;

namespace PwshCommander.S3.Rest;

public sealed record BucketInfo(string Name, string? Region, DateTime CreationDateUtc);

public sealed record BucketPage(IReadOnlyList<BucketInfo> Buckets, string? ContinuationToken);

public sealed record ObjectInfo(string Key, long Size, DateTime LastModifiedUtc, string? ETag, string? StorageClass, string? ContentType = null);

/// <summary>One page of ListObjectsV2: common prefixes (folders, with their trailing delimiter) and objects, names
/// already URL-decoded when the answer was encoded.</summary>
public sealed record ObjectPage(IReadOnlyList<string> Prefixes, IReadOnlyList<ObjectInfo> Objects, string? NextToken);

public sealed record DeleteError(string Key, string Code, string Message);

/// <summary>The XML answers of S3 and STS, read with <see cref="XmlReader"/> (no DTD, no resolver).</summary>
public static class S3Xml
{
    public static readonly XmlReaderSettings Settings = new()
    {
        DtdProcessing = DtdProcessing.Prohibit,
        XmlResolver = null,
        IgnoreComments = true,
        IgnoreWhitespace = true,
    };

    static XmlReader Open(Stream s) => XmlReader.Create(s, Settings);

    static DateTime Time(string s) =>
        DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var t) ? t : default;

    /// <summary>Reads the text of the current element and moves past it (an element with no text gives "").</summary>
    static string Text(XmlReader r)
    {
        if (!r.IsEmptyElement) return r.ReadElementContentAsString();
        r.Read();
        return "";
    }

    /// <summary>Calls <paramref name="onElement"/> for each child element of the element the reader is on, then moves
    /// past that element. The reader is on the child: the callback must consume it (<see cref="Text"/>,
    /// <see cref="Children"/> or <see cref="XmlReader.Skip"/>).</summary>
    static void Children(XmlReader r, Action<string> onElement)
    {
        if (r.IsEmptyElement) { r.Read(); return; }
        var depth = r.Depth;
        r.Read();
        while (!r.EOF && r.Depth > depth)
        {
            if (r.NodeType == XmlNodeType.Element) onElement(r.LocalName);
            else r.Read();
        }
        if (r.NodeType == XmlNodeType.EndElement && r.Depth == depth) r.Read();
    }

    static XmlReader Root(Stream s, string name)
    {
        var r = Open(s);
        r.MoveToContent();
        if (r.LocalName != name) throw new S3Exception(0, "UnexpectedAnswer", $"UnexpectedAnswer: AWS answered with <{r.LocalName}> instead of <{name}>.");
        return r;
    }

    public static BucketPage ParseBuckets(Stream s)
    {
        using var r = Root(s, "ListAllMyBucketsResult");
        var buckets = new List<BucketInfo>();
        string? token = null;
        Children(r, name =>
        {
            switch (name)
            {
                case "Buckets":
                    Children(r, b =>
                    {
                        if (b != "Bucket") { r.Skip(); return; }
                        string n = "", region = "";
                        DateTime created = default;
                        Children(r, f =>
                        {
                            switch (f)
                            {
                                case "Name": n = Text(r); break;
                                case "BucketRegion": region = Text(r); break;
                                case "CreationDate": created = Time(Text(r)); break;
                                default: r.Skip(); break;
                            }
                        });
                        if (n.Length > 0) buckets.Add(new BucketInfo(n, region.Length > 0 ? region : null, created));
                    });
                    break;
                case "ContinuationToken": token = Text(r); break;
                default: r.Skip(); break;
            }
        });
        return new BucketPage(buckets, string.IsNullOrEmpty(token) ? null : token);
    }

    public static ObjectPage ParseObjects(Stream s)
    {
        using var r = Root(s, "ListBucketResult");
        var prefixes = new List<string>();
        var objects = new List<ObjectInfo>();
        string? next = null;
        var truncated = false;
        var encoded = false;
        Children(r, name =>
        {
            switch (name)
            {
                case "CommonPrefixes":
                    Children(r, p =>
                    {
                        if (p == "Prefix") prefixes.Add(Text(r));
                        else r.Skip();
                    });
                    break;
                case "Contents":
                    string key = "", etag = "", storage = "";
                    long size = 0;
                    DateTime modified = default;
                    Children(r, f =>
                    {
                        switch (f)
                        {
                            case "Key": key = Text(r); break;
                            case "Size": long.TryParse(Text(r), NumberStyles.Integer, CultureInfo.InvariantCulture, out size); break;
                            case "LastModified": modified = Time(Text(r)); break;
                            case "ETag": etag = Text(r); break;
                            case "StorageClass": storage = Text(r); break;
                            default: r.Skip(); break;
                        }
                    });
                    objects.Add(new ObjectInfo(key, size, modified, etag.Length > 0 ? etag : null, storage.Length > 0 ? storage : null));
                    break;
                case "NextContinuationToken": next = Text(r); break;
                case "IsTruncated": truncated = Text(r).Equals("true", StringComparison.OrdinalIgnoreCase); break;
                case "EncodingType": encoded = Text(r).Equals("url", StringComparison.OrdinalIgnoreCase); break;
                default: r.Skip(); break;
            }
        });
        if (encoded)
        {
            for (var i = 0; i < prefixes.Count; i++) prefixes[i] = Decode(prefixes[i]);
            for (var i = 0; i < objects.Count; i++) objects[i] = objects[i] with { Key = Decode(objects[i].Key) };
        }
        return new ObjectPage(prefixes, objects, truncated && !string.IsNullOrEmpty(next) ? next : null);
    }

    /// <summary>S3's <c>encoding-type=url</c>: percent-encoding, with <c>+</c> for a space.</summary>
    static string Decode(string s) => Uri.UnescapeDataString(s.Replace("+", "%20"));

    /// <summary>The text of the first element of that name anywhere in the answer, or null.</summary>
    public static string? Find(Stream s, string element)
    {
        using var r = Open(s);
        while (r.Read())
            if (r.NodeType == XmlNodeType.Element && r.LocalName == element) return Text(r);
        return null;
    }

    public static IReadOnlyList<DeleteError> ParseDeleteErrors(Stream s)
    {
        using var r = Root(s, "DeleteResult");
        var errors = new List<DeleteError>();
        Children(r, name =>
        {
            if (name != "Error") { r.Skip(); return; }
            string key = "", code = "", message = "";
            Children(r, f =>
            {
                switch (f)
                {
                    case "Key": key = Text(r); break;
                    case "Code": code = Text(r); break;
                    case "Message": message = Text(r); break;
                    default: r.Skip(); break;
                }
            });
            errors.Add(new DeleteError(key, code, message));
        });
        return errors;
    }

    /// <summary>STS AssumeRole's credentials: key id, secret, session token and expiry.</summary>
    public static (string Id, string Secret, string Token, DateTimeOffset Expiration) ParseStsCredentials(Stream s)
    {
        using var r = Open(s);
        string id = "", secret = "", token = "", expires = "";
        while (r.Read())
        {
            if (r.NodeType != XmlNodeType.Element || r.LocalName != "Credentials") continue;
            Children(r, f =>
            {
                switch (f)
                {
                    case "AccessKeyId": id = Text(r); break;
                    case "SecretAccessKey": secret = Text(r); break;
                    case "SessionToken": token = Text(r); break;
                    case "Expiration": expires = Text(r); break;
                    default: r.Skip(); break;
                }
            });
            break;
        }
        if (id.Length == 0 || secret.Length == 0)
            throw new S3Exception(0, "UnexpectedAnswer", "UnexpectedAnswer: STS gave no credentials.");
        var exp = DateTimeOffset.TryParse(expires, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var e) ? e : DateTimeOffset.UtcNow.AddMinutes(15);
        return (id, secret, token, exp);
    }
}
