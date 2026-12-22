// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.S3.Config;
using PwshCommander.S3.Rest;
using Xunit;

namespace PwshCommander.S3.Tests;

public class ConfigTests
{
    [Fact]
    public void ReadsProfilesInOrderWithTheirKinds()
    {
        var (cfg, _) = Fakes.Config("""
            [default]
            region = eu-north-1
            [profile sso-dev]
            sso_session = corp ; a comment
            sso_account_id = 111122223333
            sso_role_name = Dev
            [sso-session corp]
            sso_region = eu-central-1
            sso_start_url = https://corp.awsapps.com/start
            [profile admin]
            role_arn = arn:aws:iam::111122223333:role/Admin
            source_profile = default
            [profile web]
            login_session = arn:aws:iam::111122223333:user/me
            [profile tool]
            credential_process = tool.exe --json
            """, """
            [default]
            aws_access_key_id = AKIDEXAMPLE
            aws_secret_access_key = secret
            [keysonly]
            aws_access_key_id = AKIDEXAMPLE2
            aws_secret_access_key = secret2
            """);
        Assert.Equal(["default", "admin", "keysonly", "sso-dev", "tool", "web"], cfg.Profiles.Select(p => p.Name));
        Assert.Equal(ProfileKind.Keys, cfg.ByName("default")!.Kind);
        Assert.Equal(ProfileKind.Role, cfg.ByName("admin")!.Kind);
        Assert.Equal(ProfileKind.Sso, cfg.ByName("sso-dev")!.Kind);
        Assert.Equal("corp", cfg.ByName("sso-dev")!.Get("sso_session"));
        Assert.Equal(ProfileKind.Login, cfg.ByName("web")!.Kind);
        Assert.Equal(ProfileKind.Process, cfg.ByName("tool")!.Kind);
        Assert.Equal("eu-central-1", cfg.SsoSession("corp")!["sso_region"]);
        Assert.Equal("eu-north-1", cfg.ByName("default")!.Region);
    }

    [Fact]
    public void EnvironmentCredentialsComeFirst()
    {
        var (cfg, _) = Fakes.Config("[default]\nregion = eu-north-1\n", "", new()
        {
            ["AWS_ACCESS_KEY_ID"] = "AKIDENV", ["AWS_SECRET_ACCESS_KEY"] = "s", ["AWS_PROFILE"] = "default",
        });
        Assert.Equal(AwsProfile.EnvironmentName, cfg.Profiles[0].DisplayName);
        Assert.Equal("eu-north-1", cfg.Profiles[0].Region);
        Assert.Equal("default", cfg.DefaultProfile);
    }

    [Fact]
    public void NamesBecomeOnePathSegment()
    {
        var (cfg, _) = Fakes.Config("[profile a/b]\nregion = x\n[profile a:b]\nregion = y\n");
        Assert.Equal(["a_b", "a_b (2)"], cfg.Profiles.Select(p => p.DisplayName));
        Assert.Equal("a/b", cfg.Find("A_B")!.Name);
    }

    [Fact]
    public void EndpointMustBeHttpsOrLoopback()
    {
        var (cfg, _) = Fakes.Config("""
            [profile minio]
            endpoint_url = http://127.0.0.1:9000
            [profile bad]
            endpoint_url = http://example.com
            [profile svc]
            services = local
            [services local]
            s3 =
              endpoint_url = https://s3.local.test
            """);
        Assert.Equal(new Uri("http://127.0.0.1:9000"), cfg.ByName("minio")!.EndpointUrl);
        Assert.NotNull(cfg.ByName("bad")!.EndpointError);
        Assert.Equal("https://s3.local.test/", cfg.ByName("svc")!.EndpointUrl!.AbsoluteUri);
        var ex = Assert.Throws<S3Exception>(() => Endpoints.Bucket(cfg.ByName("bad")!, "b", "us-east-1", null));
        Assert.Equal("BadEndpoint", ex.Code);
    }

    [Fact]
    public void StampChangesWithTheFiles()
    {
        var (cfg, env) = Fakes.Config("[default]\nregion = a\n");
        File.AppendAllText(env["AWS_CONFIG_FILE"]!, "[profile x]\nregion = b\n");
        File.SetLastWriteTimeUtc(env["AWS_CONFIG_FILE"]!, DateTime.UtcNow.AddMinutes(1));
        Assert.NotEqual(cfg.Stamp, AwsConfig.Load(env).Stamp);
    }

    [Theory]
    [InlineData("my-bucket", "eu-north-1", "https://my-bucket.s3.eu-north-1.amazonaws.com", false)]
    [InlineData("my.bucket", "eu-north-1", "https://s3.eu-north-1.amazonaws.com/my.bucket", true)]
    [InlineData("b", "cn-north-1", "https://b.s3.cn-north-1.amazonaws.com.cn", false)]
    public void BucketUrls(string bucket, string region, string expected, bool pathStyle)
    {
        var (url, style) = Endpoints.Bucket(Fakes.Profile(), bucket, region, null);
        Assert.Equal(expected, url);
        Assert.Equal(pathStyle, style);
    }

    [Fact]
    public void TestUrlOnlyOnLoopback()
    {
        Assert.NotNull(Endpoints.TestUrlFrom("http://127.0.0.1:5555/x"));
        Assert.Null(Endpoints.TestUrlFrom("https://example.com/"));
    }
}
