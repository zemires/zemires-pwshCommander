// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text.RegularExpressions;
using System.Xml;

namespace PwshCommander.S3.Rest;

/// <summary>
/// A request AWS refused or that did not reach it. The message is for the user: the error code, AWS's message, the
/// bucket and key, and for a refusal the permission that is missing. It never holds a URL query, a header, a signature
/// or a credential. <see cref="Status"/> is 0 when there was no answer (timeout, connection failure).
/// </summary>
public sealed partial class S3Exception : Exception
{
    public S3Exception(int status, string? code, string message) : base(Sanitize(message))
    {
        Status = status;
        Code = code;
    }

    public int Status { get; }

    /// <summary>S3's error code (<c>NoSuchKey</c>, <c>AccessDenied</c>…), if any.</summary>
    public string? Code { get; }

    /// <summary>The region AWS named for the bucket (header <c>x-amz-bucket-region</c> or <c>&lt;Region&gt;</c>).</summary>
    public string? Region { get; init; }

    /// <summary>AWS's clock (the answer's Date header), to correct a clock that is off.</summary>
    public DateTimeOffset? ServerTime { get; init; }

    [GeneratedRegex(@"(https?://[^\s?""'<>]*)\?[^\s""'<>]*", RegexOptions.IgnoreCase)]
    private static partial Regex UrlWithQuery();

    [GeneratedRegex(@"\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b|X-Amz-[A-Za-z-]+=[^\s&""'<>]*|Signature=[0-9a-f]{16,}", RegexOptions.IgnoreCase)]
    private static partial Regex SecretLike();

    /// <summary>Text with every URL's query removed, and key ids, signatures and X-Amz- parameters masked.</summary>
    public static string Sanitize(string text) => SecretLike().Replace(UrlWithQuery().Replace(text, "$1"), "****");

    /// <summary>The URL without its query (a presigned URL's signature is there).</summary>
    public static string WithoutQuery(Uri uri) => uri.GetLeftPart(UriPartial.Path);

    /// <summary>Code, message and region from an S3 or STS error body (<c>&lt;Error&gt;</c>, possibly inside
    /// <c>&lt;ErrorResponse&gt;</c>); nulls when it is not one.</summary>
    internal static (string? Code, string? Message, string? Region) ParseBody(string body)
    {
        string? code = null, message = null, region = null;
        if (!body.TrimStart().StartsWith('<')) return (null, null, null);
        try
        {
            using var reader = XmlReader.Create(new StringReader(body), S3Xml.Settings);
            string? element = null;
            var depth = -1;
            while (reader.Read())
            {
                if (reader.NodeType == XmlNodeType.Element)
                {
                    if (reader.LocalName == "Error") depth = reader.Depth;
                    element = reader.LocalName;
                }
                else if (reader.NodeType is XmlNodeType.Text or XmlNodeType.CDATA && depth >= 0)
                {
                    switch (element)
                    {
                        case "Code": code ??= reader.Value; break;
                        case "Message": message ??= reader.Value; break;
                        case "Region": region ??= reader.Value; break;
                    }
                }
            }
        }
        catch (XmlException) { }
        return (code, message, region);
    }
}
