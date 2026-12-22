// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Text;
using System.Xml;
using System.Xml.Linq;

namespace PwshCommander.Azure.Rest;

public sealed record ContainerInfo(string Name, DateTime LastModifiedUtc, string? PublicAccess, string? LeaseState);

/// <summary>A blob. <see cref="IsDirectoryMarker"/>: a zero-length blob with metadata <c>hdi_isfolder=true</c>, the
/// real directory of a hierarchical-namespace account (the caller folds it into the folder of that name).</summary>
public sealed record BlobInfo(string Name, long Length, DateTime LastModifiedUtc, string? ContentType, string? AccessTier,
    string BlobType, string ETag, bool IsDirectoryMarker);

public sealed record ContainerPage(IReadOnlyList<ContainerInfo> Containers, string? NextMarker);

public sealed record BlobPage(IReadOnlyList<string> Prefixes, IReadOnlyList<BlobInfo> Blobs, string? NextMarker);

/// <summary>Parses the XML of List Containers and List Blobs.</summary>
public static class BlobXml
{
    public static ContainerPage ParseContainers(Stream xml)
    {
        var containers = new List<ContainerInfo>();
        string? next = null;
        foreach (var e in TopLevel(xml))
        {
            if (e.Name.LocalName == "NextMarker") next = NullIfEmpty(e.Value);
            else if (e.Name.LocalName == "Containers")
                foreach (var c in e.Elements("Container"))
                {
                    var p = c.Element("Properties");
                    containers.Add(new ContainerInfo(Name(c), Date(p?.Element("Last-Modified")?.Value),
                        NullIfEmpty(p?.Element("PublicAccess")?.Value), NullIfEmpty(p?.Element("LeaseState")?.Value)));
                }
        }
        return new ContainerPage(containers, next);
    }

    public static BlobPage ParseBlobs(Stream xml)
    {
        var prefixes = new List<string>();
        var blobs = new List<BlobInfo>();
        string? next = null;
        foreach (var e in TopLevel(xml))
        {
            if (e.Name.LocalName == "NextMarker") next = NullIfEmpty(e.Value);
            else if (e.Name.LocalName == "Blobs")
                foreach (var item in e.Elements())
                {
                    if (item.Name.LocalName == "BlobPrefix") prefixes.Add(Name(item));
                    else if (item.Name.LocalName == "Blob") blobs.Add(Blob(item));
                }
        }
        return new BlobPage(prefixes, blobs, next);
    }

    static BlobInfo Blob(XElement b)
    {
        var p = b.Element("Properties");
        var folder = b.Element("Metadata")?.Elements()
            .Any(m => m.Name.LocalName.Equals("hdi_isfolder", StringComparison.OrdinalIgnoreCase) &&
                      m.Value.Equals("true", StringComparison.OrdinalIgnoreCase)) == true;
        long.TryParse(p?.Element("Content-Length")?.Value, NumberStyles.None, CultureInfo.InvariantCulture, out var length);
        return new BlobInfo(Name(b), length, Date(p?.Element("Last-Modified")?.Value), NullIfEmpty(p?.Element("Content-Type")?.Value),
            NullIfEmpty(p?.Element("AccessTier")?.Value), p?.Element("BlobType")?.Value ?? "BlockBlob",
            p?.Element("Etag")?.Value ?? "", folder);
    }

    /// <summary>The children of the root, one at a time, as elements read from the stream (a page never sits in
    /// memory twice).</summary>
    static IEnumerable<XElement> TopLevel(Stream xml)
    {
        using var reader = XmlReader.Create(xml, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
        reader.MoveToContent();
        if (reader.IsEmptyElement) yield break;
        reader.Read();
        while (reader.NodeType != XmlNodeType.EndElement && !reader.EOF)
        {
            if (reader.NodeType == XmlNodeType.Element) yield return (XElement)XNode.ReadFrom(reader);
            else reader.Read();
        }
    }

    /// <summary>The Name element; a name with characters XML cannot carry arrives as base64 (Encoding="base64").</summary>
    static string Name(XElement e)
    {
        var n = e.Element("Name");
        if (n == null) return "";
        return string.Equals((string?)n.Attribute("Encoding"), "base64", StringComparison.OrdinalIgnoreCase)
            ? Encoding.UTF8.GetString(Convert.FromBase64String(n.Value))
            : n.Value;
    }

    static DateTime Date(string? s) =>
        DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var d) ? d.UtcDateTime : default;

    static string? NullIfEmpty(string? s) => string.IsNullOrEmpty(s) ? null : s;
}
