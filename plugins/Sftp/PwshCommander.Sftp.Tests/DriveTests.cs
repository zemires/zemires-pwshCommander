// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using Microsoft.Extensions.Time.Testing;
using PwshCommander.Sftp.Config;
using PwshCommander.Sftp.Ssh;
using Xunit;

namespace PwshCommander.Sftp.Tests;

public sealed class ConnectionsTests : IDisposable
{
    readonly FakeTimeProvider clock = new();
    readonly List<FakeLink> links = [];
    readonly SftpConnections pool;
    Func<ISignInPrompts?, FakeLink> connect = _ => new FakeLink();
    int connects;

    public ConnectionsTests() => pool = new SftpConnections((_, prompts, _) =>
    {
        Interlocked.Increment(ref connects);
        var link = connect(prompts);
        lock (links) links.Add(link);
        return link;
    }, clock);

    public void Dispose() => pool.Dispose();

    static readonly SftpHost Host = Hosts.Make();

    int List(SftpHost? host = null) => pool.Use(host ?? Host, l => l.List("/", default).Count, default);

    [Fact]
    public async Task Callers_share_one_connection()
    {
        connect = _ =>
        {
            Thread.Sleep(50);
            return new FakeLink();
        };
        await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Task.Run(() => List())));
        Assert.Equal(1, connects);
        List(Hosts.Make("web02"));
        Assert.Equal(2, connects);
    }

    [Fact]
    public void A_dropped_connection_is_opened_again_once()
    {
        List();
        links[0].Fail = () => new SftpDroppedException("gone");
        List();
        Assert.Equal(2, connects);
        Assert.True(links[0].Disposed);

        connect = _ => new FakeLink { Fail = () => new SftpDroppedException("gone") };
        links[1].Fail = connect(null).Fail;
        Assert.Throws<SftpDroppedException>(() => List());
        Assert.Equal(3, connects);
    }

    [Fact]
    public void Other_errors_are_not_tried_again()
    {
        List();
        links[0].Fail = () => new SftpDeniedException("no");
        Assert.Throws<SftpDeniedException>(() => List());
        Assert.Equal(1, connects);
    }

    [Fact]
    public void Failure_is_remembered()
    {
        connect = _ => throw new SftpSignInException("sign in");
        Assert.Throws<SftpSignInException>(() => List());
        Assert.Throws<SftpSignInException>(() => List());
        Assert.Equal(1, connects);
        clock.Advance(SftpConnections.FailureMemory);
        Assert.Throws<SftpSignInException>(() => List());
        Assert.Equal(2, connects);
        // The user's own sign-in does not wait, and clears it.
        connect = p => p == null ? throw new SftpSignInException("sign in") : new FakeLink();
        Assert.Equal("/home/me", pool.SignIn(Host, new NoPrompts(), default));
        List();
        Assert.Equal(3, connects);
    }

    [Fact]
    public void A_stop_is_not_remembered()
    {
        connect = _ => throw new OperationCanceledException();
        Assert.Throws<OperationCanceledException>(() => List());
        connect = _ => new FakeLink();
        List();
    }

    [Fact]
    public void Idle_connections_are_closed_but_not_under_a_stream()
    {
        connect = _ => new FakeLink { Files = { ["/a"] = "text" } };
        var stream = pool.OpenRead(Host, "/a", default);
        clock.Advance(SftpConnections.IdleLimit * 2);
        Assert.True(pool.IsConnected(Host));
        stream.Dispose();
        stream.Dispose();
        clock.Advance(SftpConnections.IdleLimit / 2);
        Assert.True(pool.IsConnected(Host));
        clock.Advance(SftpConnections.IdleLimit);
        Assert.False(pool.IsConnected(Host));
        Assert.True(links[0].Disposed);
    }

    [Fact]
    public void Signing_in_replaces_the_connection()
    {
        List();
        pool.SignIn(Host, new NoPrompts(), default);
        Assert.True(links[0].Disposed);
        List();
        Assert.Equal(2, connects);
    }
}

public sealed class CatalogTests : IDisposable
{
    readonly TempDir ssh = new();
    readonly FakeTimeProvider clock = new();
    readonly FakeLink link = new();
    readonly SftpConnections pool;
    readonly SftpCatalog catalog;
    readonly SftpStore store;
    int connects;

    public CatalogTests()
    {
        ssh.File("config", "Host web01\n HostName 10.0.0.1\n User me\n Port 2222\n");
        pool = new SftpConnections((_, _, _) =>
        {
            connects++;
            return link;
        }, clock);
        catalog = new SftpCatalog(new SftpHosts(Path.Combine(ssh.Path, "hosts.json"), () => SshConfig.Load(ssh.Path)), pool, clock);
        store = new SftpStore(catalog);
        link.Folder("/", FakeLink.File("z", 3), FakeLink.Dir("var"), FakeLink.Dir("Etc"));
    }

    public void Dispose()
    {
        pool.Dispose();
        ssh.Dispose();
    }

    static SftpPath P(string path) => SftpPath.Parse(path);

    [Fact]
    public void The_root_and_its_hosts_need_no_connection()
    {
        var h = Assert.Single(catalog.List(SftpPath.Root, default));
        Assert.Equal(("web01", "Host", "ssh config", "sftp://me@10.0.0.1:2222/"), (h.Name, h.Kind, h.Source, h.Url));
        Assert.NotNull(catalog.Find(P("web01"), default));
        Assert.Null(catalog.Find(P("nothing"), default));
        Assert.Equal(0, connects);
        ssh.File("config", "");
        Assert.Contains("Add-SftpHost", Assert.Throws<DirectoryNotFoundException>(() => catalog.List(SftpPath.Root, default)).Message);
    }

    [Fact]
    public void Lists_folders_first()
    {
        var items = catalog.List(P("web01"), default);
        Assert.Equal(["Etc", "var", "z"], items.Select(i => i.Name));
        Assert.Equal(3, items[2].Length);
        Assert.Null(items[0].Length);
        Assert.Equal(new DateTime(2026, 1, 2, 3, 4, 5, DateTimeKind.Utc), items[2].LastWriteTime!.Value.ToUniversalTime());
    }

    [Fact]
    public void Find_uses_a_fresh_listing_and_the_exact_case()
    {
        catalog.List(P("web01"), default);
        Assert.NotNull(catalog.Find(P(@"web01\var"), default));
        Assert.Null(catalog.Find(P(@"web01\VAR"), default));
        Assert.Equal(0, link.Stats);
        clock.Advance(SftpCatalog.Fresh + TimeSpan.FromSeconds(1));
        Assert.NotNull(catalog.Find(P(@"web01\var"), default));
        Assert.Equal(1, link.Stats);
    }

    [Fact]
    public void Urls_are_escaped()
    {
        link.Folder("/", FakeLink.File("a b#c"));
        Assert.Equal("sftp://me@10.0.0.1:2222/a%20b%23c", catalog.List(P("web01"), default)[0].Url);
    }

    [Fact]
    public void Names_with_a_backslash_are_counted_not_shown()
    {
        link.Folder("/", FakeLink.File(@"a\b"), FakeLink.File("c"));
        var skipped = 0;
        Assert.Single(catalog.List(P("web01"), default, n => skipped = n));
        Assert.Equal(1, skipped);
        Assert.Throws<IOException>(() => store.Children("web01", default).ToList());
    }

    [Fact]
    public void FolderSize_does_not_follow_links()
    {
        link.Folder("/", FakeLink.File("a", 10), FakeLink.Dir("d"), FakeLink.Dir("up") with { IsLink = true }, FakeLink.File("l", 1000) with { IsLink = true })
            .Folder("/d", FakeLink.File("b", 5), FakeLink.Dir("secret"))
            .Folder("/up", FakeLink.File("huge", 9999));
        link.Denied.Add("/d/secret");
        Assert.Equal(15, store.FolderSize("web01", default));
        link.Denied.Add("/d");
        Assert.Throws<SftpDeniedException>(() => store.FolderSize(@"web01\d", default));
    }

    [Fact]
    public void A_folder_holding_a_link_to_a_folder_is_not_copied()
    {
        link.Folder("/", FakeLink.Dir("up") with { IsLink = true });
        Assert.Contains("link", Assert.Throws<IOException>(() => store.Children("web01", default).ToList()).Message);
    }

    [Fact]
    public void Opens_files_only()
    {
        link.Folder("/", FakeLink.File("a"), FakeLink.Dir("d"), FakeLink.File("fifo") with { Kind = RemoteKind.Other });
        link.Files["/a"] = "text";
        using (var r = new StreamReader(store.OpenRead(@"web01\a", default))) Assert.Equal("text", r.ReadToEnd());
        Assert.Throws<NotSupportedException>(() => store.OpenRead(@"web01\d", default));
        Assert.Throws<NotSupportedException>(() => store.OpenRead(@"web01\fifo", default));
        Assert.Throws<NotSupportedException>(() => store.OpenRead("web01", default));
        Assert.Throws<FileNotFoundException>(() => store.OpenRead(@"web01\none", default));
    }

    [Fact]
    public void Nothing_is_written()
    {
        Assert.Throws<NotSupportedException>(() => store.Write(@"web01\a", Stream.Null, 0, null, _ => { }, default));
        Assert.Throws<NotSupportedException>(() => store.CreateFolder(@"web01\a", default));
        Assert.Throws<NotSupportedException>(() => store.Delete(@"web01\a", true, default));
        Assert.False(store.TryCopyWithin(@"web01\a", @"web01\b", default));
    }
}
