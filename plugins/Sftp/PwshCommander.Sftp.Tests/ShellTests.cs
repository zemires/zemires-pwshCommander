// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using PwshCommander.Sftp.Config;
using Xunit;

namespace PwshCommander.Sftp.Tests;

public class ShellTests
{
    static SftpHost Host(HostSource source, string alias = "web01", string user = "me", int port = 22) =>
        new(alias, alias, "10.0.0.1", user, port, source, new SshSettings());

    [Fact]
    public void A_config_host_is_named_by_its_alias_only() =>
        Assert.Equal("ssh web01", SshCommand.For(Host(HostSource.Config, port: 2222), null));

    [Theory]
    [InlineData(HostSource.Remembered)]
    [InlineData(HostSource.Typed)]
    public void Other_hosts_get_user_and_port(HostSource source) =>
        Assert.Equal("ssh -p 2222 me@web01", SshCommand.For(Host(source, port: 2222), null));

    [Theory]
    [InlineData("/var/log", "ssh -t web01 'cd ''/var/log'' && exec $SHELL -l'")]
    [InlineData("/a b/$(x);`y`", "ssh -t web01 'cd ''/a b/$(x);`y`'' && exec $SHELL -l'")]
    // For the server 'it'\''s', with every quote doubled for PowerShell.
    [InlineData("/it's", @"ssh -t web01 'cd ''/it''\''''s'' && exec $SHELL -l'")]
    [InlineData("/C:/Users/me", "ssh web01")]
    public void Starts_in_the_folder(string folder, string expected) =>
        Assert.Equal(expected, SshCommand.For(Host(HostSource.Config), folder));

    [Fact]
    public void An_odd_user_is_quoted() =>
        Assert.Equal("ssh -p 22 'a;b@web01'", SshCommand.For(Host(HostSource.Typed, user: "a;b"), null));

    [Fact]
    public void Refuses_options_and_line_breaks()
    {
        Assert.Throws<ArgumentException>(() => SshCommand.For(Host(HostSource.Config, "-oProxyCommand=x"), null));
        Assert.Throws<ArgumentException>(() => SshCommand.For(Host(HostSource.Config), "/a\nb"));
    }
}
