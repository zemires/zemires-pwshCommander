// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using PwshCommander.S3.Auth;
using PwshCommander.S3.Rest;
using Xunit;

namespace PwshCommander.S3.Tests;

/// <summary>AWS's published Signature Version 4 examples (the aws-sig-v4 test suite and the S3 documentation).</summary>
public class SigV4Tests
{
    static readonly AwsCredentials Suite = new("AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", null, null, "test");
    static readonly AwsCredentials S3Doc = new("AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", null, null, "test");

    static DateTimeOffset T(string s) => DateTimeOffset.ParseExact(s, "yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal);

    [Fact]
    public void GetVanilla()
    {
        var sig = SigV4.Compute("GET", new Uri("https://example.amazonaws.com/"),
            new Dictionary<string, string> { ["host"] = "example.amazonaws.com", ["x-amz-date"] = "20150830T123600Z" },
            SigV4.EmptySha256, Suite, "us-east-1", "service", T("20150830T123600Z"), false);
        Assert.Equal("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31", sig.Signature);
        Assert.Equal("host;x-amz-date", sig.SignedHeaders);
    }

    [Fact]
    public void QueryIsSortedByName()
    {
        var sig = SigV4.Compute("GET", AwsHttp.Exact("https://example.amazonaws.com/?Param2=value2&Param1=value1"),
            new Dictionary<string, string> { ["host"] = "example.amazonaws.com", ["x-amz-date"] = "20150830T123600Z" },
            SigV4.EmptySha256, Suite, "us-east-1", "service", T("20150830T123600Z"), false);
        Assert.Equal("b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500", sig.Signature);
    }

    [Fact]
    public void S3GetObjectWithRange()
    {
        var sig = SigV4.Compute("GET", new Uri("https://examplebucket.s3.amazonaws.com/test.txt"),
            new Dictionary<string, string>
            {
                ["host"] = "examplebucket.s3.amazonaws.com", ["range"] = "bytes=0-9",
                ["x-amz-content-sha256"] = SigV4.EmptySha256, ["x-amz-date"] = "20130524T000000Z",
            },
            SigV4.EmptySha256, S3Doc, "us-east-1", "s3", T("20130524T000000Z"), true);
        Assert.Equal("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41", sig.Signature);
    }

    [Fact]
    public void PresignedUrl()
    {
        var url = SigV4.Presign(new Uri("https://examplebucket.s3.amazonaws.com/test.txt"), "GET", S3Doc, "us-east-1",
            TimeSpan.FromSeconds(86400), T("20130524T000000Z"));
        Assert.EndsWith("&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404", url.AbsoluteUri);
        Assert.Contains("X-Amz-Expires=86400", url.AbsoluteUri);
    }

    [Fact]
    public void PresignAddsTheSessionTokenAndCapsTheExpiry()
    {
        var creds = S3Doc with { SessionToken = "tok/en+=" };
        var url = SigV4.Presign(new Uri("https://b.s3.amazonaws.com/k"), "GET", creds, "eu-north-1", TimeSpan.FromDays(30), T("20130524T000000Z"));
        Assert.Contains("X-Amz-Security-Token=tok%2Fen%2B%3D", url.AbsoluteUri);
        Assert.Contains("X-Amz-Expires=604800", url.AbsoluteUri);
    }

    [Theory]
    [InlineData("a b/c~d", "a%20b/c~d")]
    [InlineData("ä+=", "%C3%A4%2B%3D")]
    [InlineData("x//y", "x//y")]
    public void EncodesPaths(string key, string expected) => Assert.Equal(expected, SigV4.EncodePath(key));

    [Fact]
    public void CredentialsNeverPrintTheirSecret()
    {
        var text = (S3Doc with { SessionToken = "SESSIONTOKENVALUE" }).ToString();
        Assert.DoesNotContain("wJalr", text);
        Assert.DoesNotContain("SESSIONTOKEN", text);
        Assert.DoesNotContain("AKIAIOSFODNN7EXAMPLE", text);
    }
}
