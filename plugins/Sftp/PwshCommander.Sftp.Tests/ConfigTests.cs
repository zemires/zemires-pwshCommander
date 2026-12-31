// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Sftp.Config;
using Xunit;

namespace PwshCommander.Sftp.Tests;

public class PathTests
{
    [Theory]
    [InlineData("", "", "/")]
    [InlineData(@"SFTP:\", "", "/")]
    [InlineData(@"SFTP:\web01", "web01", "/")]
    [InlineData(@"SFTP:\web01\var\log\", "web01", "/var/log")]
    [InlineData("sftp:/web01/var", "web01", "/var")]
    [InlineData(@"PwshCommander.Sftp\SFTP::web01\etc", "web01", "/etc")]
    [InlineData(@"web01\a\.\b\..\c", "web01", "/a/c")]
    [InlineData(@"web01\..\..\x", "web01", "/x")]
    [InlineData(@"web01\Foo::Bar", "web01", "/Foo::Bar")]
    [InlineData(@"me@web01#2222\a:b", "me@web01#2222", "/a:b")]
    public void Parses(string path, string host, string remote)
    {
        var p = SftpPath.Parse(path);
        Assert.Equal((host, remote), (p.Host, p.Remote));
    }

    [Fact]
    public void Walks_up_and_down()
    {
        var p = SftpPath.Root.Child("web01").Child("var").Child("log");
        Assert.Equal(@"web01\var\log", p.ToProviderPath());
        Assert.Equal(@"SFTP:\web01\var\log", p.Display);
        Assert.Equal("log", p.Name);
        Assert.Equal("/var", p.Parent.Remote);
        Assert.True(p.Parent.Parent.IsHost);
        Assert.Equal("web01", p.Parent.Parent.Name);
        Assert.True(p.Parent.Parent.Parent.IsRoot);
    }

    [Theory]
    [InlineData("a b", true)]
    [InlineData("a:b", true)]
    [InlineData(@"a\b", false)]
    [InlineData("..", false)]
    [InlineData("", false)]
    public void Addressable(string name, bool expected) => Assert.Equal(expected, SftpPath.Addressable(name));
}

public class HostSpecTests
{
    [Theory]
    [InlineData("web01", null, "web01", null, "web01")]
    [InlineData("me@web01", "me", "web01", null, "me@web01")]
    [InlineData("me@web01:22", "me", "web01", 22, "me@web01")]
    [InlineData("me@web01:2222", "me", "web01", 2222, "me@web01#2222")]
    [InlineData("me@web01#2222", "me", "web01", 2222, "me@web01#2222")]
    public void Parses(string text, string? user, string host, int? port, string folder)
    {
        Assert.True(HostSpec.TryParse(text, out var s));
        Assert.Equal(new HostSpec(user, host, port), s);
        Assert.Equal(folder, s.Folder);
    }

    [Theory]
    [InlineData("")]
    [InlineData("-oProxyCommand=calc")]
    [InlineData("-x@web01")]
    [InlineData("me@-web01")]
    [InlineData("me@web01:0")]
    [InlineData("me@web01:70000")]
    [InlineData("me@web01;calc")]
    [InlineData("a b@web01")]
    [InlineData("me@fe80::1")]
    public void Refuses(string text) => Assert.False(HostSpec.TryParse(text, out _));
}

public sealed class SshConfigTests : IDisposable
{
    readonly TempDir ssh = new();

    public void Dispose() => ssh.Dispose();

    SshConfig Load(string text)
    {
        ssh.File("config", text);
        return SshConfig.Load(ssh.Path);
    }

    [Fact]
    public void Lists_names_not_patterns() =>
        Assert.Equal(["web01", "web02", "db"], Load("Host web01 web02 *.lan\nHost !x db WEB01\nHost *\n").Hosts);

    [Fact]
    public void First_value_wins_and_identities_add_up()
    {
        var s = Load("""
            # comment
            Host web01
                HostName = web01.example.test
                User deploy
                Port 2222
                IdentityFile "~/.ssh/my key"
                IdentitiesOnly yes
            Host web*
                User other
                IdentityFile C:\keys\%r_%n
                ServerAliveInterval 15
            Host *
                ProxyJump none
            """).Lookup("web01");
        Assert.Equal("web01.example.test", s.HostName);
        Assert.Equal("deploy", s.User);
        Assert.Equal(2222, s.Port);
        Assert.Equal([Path.Combine(ssh.Path, "my key"), @"C:\keys\deploy_web01"], s.IdentityFiles);
        Assert.True(s.IdentitiesOnly);
        Assert.Equal(15, s.ServerAliveInterval);
        Assert.Null(s.ProxyJump);
    }

    [Fact]
    public void Includes_files_and_wildcards_within_their_block()
    {
        ssh.File("conf.d/a.conf", "Host a\n User ua\n");
        ssh.File("conf.d/b.conf", "Host b\n User ub\n");
        ssh.File("jump", "ProxyJump bastion\n");
        var c = Load("Include conf.d/*.conf\nHost inner\n Include jump\nHost *\n User all\n");
        Assert.Equal(["a", "b", "inner"], c.Hosts);
        Assert.Equal("ua", c.Lookup("a").User);
        Assert.Equal("all", c.Lookup("inner").User);
        Assert.Equal("bastion", c.Lookup("inner").ProxyJump);
        Assert.Null(c.Lookup("a").ProxyJump);
    }

    [Fact]
    public void Identity_none_is_no_file_and_nothing_the_default_ones()
    {
        var c = Load("Host a\n IdentityFile none\nHost b\n");
        Assert.Empty(c.Lookup("a").IdentityFiles!);
        Assert.Null(c.Lookup("b").IdentityFiles);
    }

    [Fact]
    public void An_include_of_itself_ends() => Assert.Equal("u", Load("Include config\nHost a\n User u\n").Lookup("a").User);

    [Fact]
    public void Match_applies_only_when_understood()
    {
        var c = Load("Match originalhost web01 user me\n Port 2200\nMatch exec \"calc.exe\"\n Port 1\nMatch all\n Port 3\n");
        Assert.Equal(2200, c.Lookup("web01", "me").Port);
        Assert.Equal(3, c.Lookup("web01", "you").Port);
    }

    [Theory]
    [InlineData("web01", true)]
    [InlineData("web99", false)]
    [InlineData("db", false)]
    public void Negated_patterns(string host, bool hit) => Assert.Equal(hit, SshConfig.Matches(["web*", "!web9?"], host));

    [Fact]
    public void No_config_is_empty() => Assert.Empty(SshConfig.Load(Path.Combine(ssh.Path, "none")).Hosts);

    [Fact]
    public void Splits_tabs_quotes_and_comments() =>
        Assert.Equal(["a b", "c"], SshConfig.Split("\tHost\t\"a b\"\tc # d").Args);
}

public sealed class HostsTests : IDisposable
{
    readonly TempDir ssh = new();
    readonly SftpHosts hosts;

    public HostsTests()
    {
        ssh.File("config", "Host web01\n HostName 10.0.0.1\n User deploy\n Port 2222\nHost *.lan\n User lan\n");
        hosts = new SftpHosts(Path.Combine(ssh.Path, "sub", "hosts.json"), () => SshConfig.Load(ssh.Path));
    }

    public void Dispose() => ssh.Dispose();

    [Fact]
    public void Config_hosts_have_their_settings()
    {
        var h = Assert.Single(hosts.List());
        Assert.Equal(("web01", "10.0.0.1", "deploy", 2222, HostSource.Config), (h.Folder, h.HostName, h.User, h.Port, h.Source));
    }

    [Fact]
    public void Added_hosts_are_remembered_once()
    {
        Assert.Equal("me@db#2200", hosts.Add("me@db:2200"));
        hosts.Add("me@DB:2200");
        Assert.Equal("lan@x.lan", hosts.Add("x.lan"));
        Assert.Equal(["lan@x.lan", "me@db#2200", "web01"], hosts.List().Select(h => h.Folder));
        Assert.Contains("me@db:2200", File.ReadAllText(Path.Combine(ssh.Path, "sub", "hosts.json")));
        Assert.True(hosts.Remove("me@db#2200"));
        Assert.False(hosts.Remove("me@db#2200"));
        Assert.False(hosts.Remove("web01"));
    }

    [Fact]
    public void A_typed_host_needs_a_user()
    {
        Assert.Equal(HostSource.Typed, hosts.Find("me@new")!.Source);
        Assert.Null(hosts.Find("desktop.ini"));
        Assert.Equal("desktop.ini", hosts.Named("desktop.ini")!.HostName);
        // A user on a config host: its other settings hold.
        Assert.Equal(("10.0.0.1", "root", 2222), (hosts.Find("root@web01")!.HostName, hosts.Find("root@web01")!.User, hosts.Find("root@web01")!.Port));
    }

    [Fact]
    public void Only_typed_hosts_are_remembered_by_connecting()
    {
        hosts.Remember(hosts.Find("web01")!);
        Assert.Single(hosts.List());
        hosts.Remember(hosts.Find("me@new")!);
        Assert.Equal(HostSource.Remembered, hosts.Find("me@new")!.Source);
    }

    [Fact]
    public void A_broken_file_counts_as_empty()
    {
        ssh.File("sub/hosts.json", "{ \"hosts\": [1, \"-x@y\", \"ok@h\"");
        Assert.Single(hosts.List());
        ssh.File("sub/hosts.json", "{ \"hosts\": [1, \"-x@y\", \"ok@h\"] }");
        Assert.Equal(["ok@h", "web01"], hosts.List().Select(h => h.Folder));
    }

    [Fact]
    public void Refuses_what_is_no_host() => Assert.Throws<ArgumentException>(() => hosts.Add("-oProxyCommand=x"));
}
