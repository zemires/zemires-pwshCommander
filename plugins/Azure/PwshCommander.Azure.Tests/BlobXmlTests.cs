// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text;
using PwshCommander.Azure.Rest;
using Xunit;

namespace PwshCommander.Azure.Tests;

public class BlobXmlTests
{
    static MemoryStream Xml(string s) => new(Encoding.UTF8.GetBytes(s));

    [Fact]
    public void ParsesPrefixesBlobsAndMarker()
    {
        var page = BlobXml.ParseBlobs(Xml("""
            <?xml version="1.0" encoding="utf-8"?>
            <EnumerationResults ServiceEndpoint="https://a.blob.core.windows.net/" ContainerName="c">
              <Prefix>d/</Prefix><Delimiter>/</Delimiter>
              <Blobs>
                <BlobPrefix><Name>d/sub1/</Name></BlobPrefix>
                <BlobPrefix><Name>d/sub2/</Name></BlobPrefix>
                <Blob><Name>d/a.txt</Name><Properties>
                  <Last-Modified>Tue, 15 Dec 2026 10:00:00 GMT</Last-Modified><Etag>0x8D1</Etag>
                  <Content-Length>12</Content-Length><Content-Type>text/plain</Content-Type>
                  <BlobType>BlockBlob</BlobType><AccessTier>Hot</AccessTier></Properties></Blob>
                <Blob><Name>d/b.bin</Name><Properties>
                  <Last-Modified>Wed, 16 Dec 2026 11:30:00 GMT</Last-Modified><Etag>0x8D2</Etag>
                  <Content-Length>4096</Content-Length><Content-Type>application/octet-stream</Content-Type>
                  <BlobType>BlockBlob</BlobType></Properties></Blob>
              </Blobs>
              <NextMarker>2!8!abc</NextMarker>
            </EnumerationResults>
            """));
        Assert.Equal(new[] { "d/sub1/", "d/sub2/" }, page.Prefixes);
        Assert.Equal(2, page.Blobs.Count);
        Assert.Equal("2!8!abc", page.NextMarker);
        var a = page.Blobs[0];
        Assert.Equal("d/a.txt", a.Name);
        Assert.Equal(12, a.Length);
        Assert.Equal("text/plain", a.ContentType);
        Assert.Equal("Hot", a.AccessTier);
        Assert.Equal("0x8D1", a.ETag);
        Assert.Equal(new DateTime(2026, 12, 15, 10, 0, 0, DateTimeKind.Utc), a.LastModifiedUtc);
        Assert.False(a.IsDirectoryMarker);
        Assert.Null(page.Blobs[1].AccessTier);
    }

    [Fact]
    public void FoldsDirectoryMarker()
    {
        var page = BlobXml.ParseBlobs(Xml("""
            <EnumerationResults><Blobs>
              <BlobPrefix><Name>d/</Name></BlobPrefix>
              <Blob><Name>d</Name><Properties><Content-Length>0</Content-Length><BlobType>BlockBlob</BlobType></Properties>
                <Metadata><hdi_isfolder>true</hdi_isfolder></Metadata></Blob>
              <Blob><Name>e</Name><Properties><Content-Length>0</Content-Length><BlobType>BlockBlob</BlobType></Properties>
                <Metadata><note>x</note></Metadata></Blob>
            </Blobs><NextMarker /></EnumerationResults>
            """));
        Assert.True(page.Blobs[0].IsDirectoryMarker);
        Assert.False(page.Blobs[1].IsDirectoryMarker);
        Assert.Null(page.NextMarker);
    }

    [Fact]
    public void ParsesContainers()
    {
        var page = BlobXml.ParseContainers(Xml("""
            <EnumerationResults ServiceEndpoint="https://a.blob.core.windows.net/"><Containers>
              <Container><Name>one</Name><Properties><Last-Modified>Tue, 15 Dec 2026 10:00:00 GMT</Last-Modified>
                <LeaseState>available</LeaseState><PublicAccess>blob</PublicAccess></Properties></Container>
              <Container><Name>two</Name><Properties><Last-Modified>Tue, 15 Dec 2026 12:00:00 GMT</Last-Modified></Properties></Container>
            </Containers><NextMarker></NextMarker></EnumerationResults>
            """));
        Assert.Equal(new[] { "one", "two" }, page.Containers.Select(c => c.Name));
        Assert.Equal("blob", page.Containers[0].PublicAccess);
        Assert.Equal("available", page.Containers[0].LeaseState);
        Assert.Null(page.Containers[1].PublicAccess);
        Assert.Null(page.NextMarker);
    }

    [Fact]
    public void ReadsBase64Names()
    {
        var name = Convert.ToBase64String(Encoding.UTF8.GetBytes("a\u0001b"));
        var page = BlobXml.ParseBlobs(Xml($"<EnumerationResults><Blobs><Blob><Name Encoding=\"base64\">{name}</Name><Properties /></Blob></Blobs></EnumerationResults>"));
        Assert.Equal("a\u0001b", page.Blobs[0].Name);
    }
}
