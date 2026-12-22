// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Net;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.Time.Testing;
using PwshCommander.S3.Auth;
using PwshCommander.S3.Config;
using PwshCommander.S3.Rest;
using Xunit;

namespace PwshCommander.S3.Tests;

public class ResolverTests
{
    sealed class Handler(Func<HttpRequestMessage, string, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<string> Seen { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content == null ? "" : await request.Content.ReadAsStringAsync(ct);
            Seen.Add($"{request.Method} {request.RequestUri!.AbsolutePath} {body}");
            return answer(request, body);
        }
    }

    static (Resolver Resolver, Handler Handler, FakeTimeProvider Clock) Make(Dictionary<string, string?> env,
        Func<HttpRequestMessage, string, HttpResponseMessage>? answer = null, string? cli = null)
    {
        var handler = new Handler(answer ?? ((_, _) => new HttpResponseMessage(HttpStatusCode.InternalServerError)));
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 17, 10, 0, 0, TimeSpan.Zero));
        var sts = new StsClient(new AwsHttp(handler), FakeS3.Url, clock);
        return (new Resolver(sts, clock, () => env) { FindCli = () => cli }, handler, clock);
    }

    [Fact]
    public void KeysFromTheCredentialsFile()
    {
        var (cfg, env) = Fakes.Config("[default]\n", "[default]\naws_access_key_id = AKID1\naws_secret_access_key = s1\naws_session_token = t1\n");
        var (r, _, _) = Make(env);
        var c = r.Resolve(cfg.ByName("default")!, cfg, CancellationToken.None);
        Assert.Equal(("AKID1", "s1", "t1"), (c.AccessKeyId, c.SecretAccessKey, c.SessionToken));
    }

    [Fact]
    public void EnvironmentCredentials()
    {
        var (cfg, env) = Fakes.Config("", "", new() { ["AWS_ACCESS_KEY_ID"] = "AKIDENV", ["AWS_SECRET_ACCESS_KEY"] = "se" });
        var (r, _, _) = Make(env);
        Assert.Equal("AKIDENV", r.Resolve(cfg.Profiles[0], cfg, CancellationToken.None).AccessKeyId);
    }

    [Fact]
    public void LoginCacheWhileValid()
    {
        var (cfg, env) = Fakes.Config("[profile web]\nlogin_session = arn:aws:iam::1:user/me\n");
        var dir = Path.Combine(env["USERPROFILE"]!, ".aws", "login", "cache");
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("arn:aws:iam::1:user/me"))).ToLowerInvariant() + ".json");
        File.WriteAllText(file, """{"accessToken":{"accessKeyId":"ASIA1","secretAccessKey":"s","sessionToken":"t","accountId":"1","expiresAt":"2026-12-17T11:00:00Z"}}""");
        var (r, _, clock) = Make(env);
        var c = r.Resolve(cfg.ByName("web")!, cfg, CancellationToken.None);
        Assert.Equal("ASIA1", c.AccessKeyId);
        Assert.Equal(new DateTimeOffset(2026, 12, 17, 11, 0, 0, TimeSpan.Zero), c.Expiration);

        clock.Advance(TimeSpan.FromMinutes(59.5));
        var ex = Assert.Throws<AwsSignInException>(() => r.Resolve(cfg.ByName("web")!, cfg, CancellationToken.None));
        Assert.Contains("aws login --profile web", ex.Message);
        Assert.Contains("winget install Amazon.AWSCLI", ex.Message);
    }

    [Fact]
    public void SsoGetsRoleCredentialsWithTheCachedToken()
    {
        var (cfg, env) = Fakes.Config("""
            [profile dev]
            sso_session = corp
            sso_account_id = 111122223333
            sso_role_name = Dev
            [sso-session corp]
            sso_region = eu-central-1
            sso_start_url = https://corp.awsapps.com/start
            """);
        var dir = Path.Combine(env["USERPROFILE"]!, ".aws", "sso", "cache");
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes("corp"))).ToLowerInvariant() + ".json"),
            """{"accessToken":"BEARER","expiresAt":"2026-12-17T18:00:00Z"}""");
        string? bearer = null;
        var (r, h, _) = Make(env, (req, _) =>
        {
            bearer = req.Headers.GetValues("x-amz-sso_bearer_token").First();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"roleCredentials":{"accessKeyId":"ASIASSO","secretAccessKey":"s","sessionToken":"t","expiration":1797530400000}}"""),
            };
        });
        var c = r.Resolve(cfg.ByName("dev")!, cfg, CancellationToken.None);
        Assert.Equal("ASIASSO", c.AccessKeyId);
        Assert.Equal("BEARER", bearer);
        Assert.Contains("/__sso/federation/credentials", h.Seen[0]);
    }

    [Fact]
    public void ExpiredSsoWithoutCliNamesTheLoginCommand()
    {
        var (cfg, env) = Fakes.Config("[profile dev]\nsso_session = corp\nsso_account_id = 1\nsso_role_name = R\n[sso-session corp]\nsso_region = eu-central-1\n");
        var (r, _, _) = Make(env);
        var ex = Assert.Throws<AwsSignInException>(() => r.Resolve(cfg.ByName("dev")!, cfg, CancellationToken.None));
        Assert.StartsWith("AWS sign-in for profile dev has expired or is missing: run aws sso login --profile dev, then Ctrl+R.", ex.Message);
    }

    [Fact]
    public void AssumesARoleWithTheSourceProfilesKeys()
    {
        var (cfg, env) = Fakes.Config("[profile admin]\nrole_arn = arn:aws:iam::1:role/Admin\nsource_profile = base\nregion = eu-north-1\n",
            "[base]\naws_access_key_id = AKIDBASE\naws_secret_access_key = sb\n");
        string? auth = null;
        var (r, h, _) = Make(env, (req, _) =>
        {
            auth = req.Headers.GetValues("Authorization").First();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""
                    <AssumeRoleResponse><AssumeRoleResult><Credentials>
                    <AccessKeyId>ASIAROLE</AccessKeyId><SecretAccessKey>sr</SecretAccessKey><SessionToken>tr</SessionToken>
                    <Expiration>2026-12-17T11:00:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>
                    """),
            };
        });
        var c = r.Resolve(cfg.ByName("admin")!, cfg, CancellationToken.None);
        Assert.Equal("ASIAROLE", c.AccessKeyId);
        Assert.Contains("Credential=AKIDBASE/20261217/eu-north-1/sts/aws4_request", auth);
        Assert.Contains("Action=AssumeRole", h.Seen[0]);
        Assert.Contains("RoleSessionName=pwshCommander-", h.Seen[0]);
    }

    [Fact]
    public void SourceProfileLoopsAreRefused()
    {
        var (cfg, env) = Fakes.Config("[profile a]\nrole_arn = arn:aws:iam::1:role/A\nsource_profile = b\n[profile b]\nrole_arn = arn:aws:iam::1:role/B\nsource_profile = a\n");
        var (r, _, _) = Make(env);
        var ex = Assert.Throws<AwsSignInException>(() => r.Resolve(cfg.ByName("a")!, cfg, CancellationToken.None));
        Assert.Contains(ex.Reasons, m => m.Contains("loops"));
    }

    [Fact]
    public void CredentialProcess()
    {
        var dir = Fakes.TempDir();
        var script = Path.Combine(dir, "creds.cmd");
        File.WriteAllText(script, "@echo {\"Version\": 1, \"AccessKeyId\": \"AKIDPROC\", \"SecretAccessKey\": \"sp\"}\r\n");
        var (cfg, env) = Fakes.Config($"[profile tool]\ncredential_process = \"{script}\"\n");
        var (r, _, _) = Make(env);
        Assert.Equal("AKIDPROC", r.Resolve(cfg.ByName("tool")!, cfg, CancellationToken.None).AccessKeyId);
    }

    [Fact]
    public void FailingCredentialProcessShowsItsErrorWithoutSecrets()
    {
        var dir = Fakes.TempDir();
        var script = Path.Combine(dir, "bad.cmd");
        File.WriteAllText(script, "@echo token AKIAABCDEFGHIJKLMNOP is wrong 1>&2\r\n@exit /b 3\r\n");
        var (cfg, env) = Fakes.Config($"[profile tool]\ncredential_process = \"{script}\"\n");
        var (r, _, _) = Make(env);
        var ex = Assert.Throws<AwsSignInException>(() => r.Resolve(cfg.ByName("tool")!, cfg, CancellationToken.None));
        Assert.Contains("exited with code 3", ex.Message);
        Assert.DoesNotContain("AKIAABCDEFGHIJKLMNOP", ex.Message);
    }

    [Fact]
    public void FallsBackToTheCli()
    {
        var dir = Fakes.TempDir();
        var cli = Path.Combine(dir, "aws.cmd");
        File.WriteAllText(cli, "@echo {\"Version\": 1, \"AccessKeyId\": \"ASIACLI\", \"SecretAccessKey\": \"sc\", \"SessionToken\": \"tc\", \"Expiration\": \"2026-12-17T12:00:00Z\"}\r\n");
        var (cfg, env) = Fakes.Config("[profile web]\nlogin_session = x\n");
        var (r, _, _) = Make(env, cli: cli);
        var c = r.Resolve(cfg.ByName("web")!, cfg, CancellationToken.None);
        Assert.Equal("ASIACLI", c.AccessKeyId);
        Assert.Equal("aws configure export-credentials", c.Source);
    }

    [Fact]
    public void CmdCliGetsOnlyPlainProfileNames()
    {
        var dir = Fakes.TempDir();
        var cli = Path.Combine(dir, "aws.cmd");
        File.WriteAllText(cli, "@echo {}\r\n");
        var (cfg, env) = Fakes.Config("[profile we&b]\nlogin_session = x\n");
        var (r, _, _) = Make(env, cli: cli);
        var ex = Assert.Throws<AwsSignInException>(() => r.Resolve(cfg.ByName("we&b")!, cfg, CancellationToken.None));
        Assert.Contains("--profile 'we&b'", ex.Message);
    }

    [Theory]
    [InlineData("""{"Version": 2, "AccessKeyId": "a", "SecretAccessKey": "b"}""")]
    [InlineData("""{"Version": 1, "AccessKeyId": "a"}""")]
    [InlineData("not json")]
    public void ProcessJsonIsChecked(string json) =>
        Assert.Throws<CredentialUnavailableException>(() => Resolver.ParseProcessJson(json, "x"));
}
