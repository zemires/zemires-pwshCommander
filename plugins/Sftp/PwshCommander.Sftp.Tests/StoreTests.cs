// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Text;
using Microsoft.Extensions.Time.Testing;
using PwshCommander.Sftp.Config;
using PwshCommander.Sftp.Ssh;
using Xunit;

namespace PwshCommander.Sftp.Tests;

public sealed class StoreTests : IDisposable
{
    static readonly DateTime Time = new(2021, 2, 3, 4, 5, 6, DateTimeKind.Utc);

    readonly TempDir ssh = new();
    readonly FakeLink link = new();
    readonly FakeLink other = new();
    readonly SftpConnections pool;
    readonly SftpCatalog catalog;
    readonly SftpStore store;
    int connects;

    public StoreTests()
    {
        ssh.File("config", "Host web01\n HostName 10.0.0.1\n User me\nHost web02\n HostName 10.0.0.2\n User me\n");
        var clock = new FakeTimeProvider();
        pool = new SftpConnections((host, _, _) =>
        {
            connects++;
            var l = host.HostName == "10.0.0.1" ? link : other;
            l.IsConnected = true;
            return l;
        }, clock);
        catalog = new SftpCatalog(new SftpHosts(Path.Combine(ssh.Path, "hosts.json"), () => SshConfig.Load(ssh.Path)), pool, clock);
        store = new SftpStore(catalog);
        link.Folder("/", FakeLink.Dir("d"), FakeLink.File("a", 3)).Folder("/d");
        link.Files["/a"] = "old";
    }

    public void Dispose()
    {
        pool.Dispose();
        ssh.Dispose();
    }

    void Write(string path, string text, CancellationToken ct = default) =>
        store.Write(path, new MemoryStream(Encoding.UTF8.GetBytes(text)), text.Length, Time, _ => { }, ct);

    RemoteEntry? Entry(string folder, string name) => link.Folders[folder].FirstOrDefault(e => e.Name == name);

    void NoParts() => Assert.DoesNotContain(link.Folders.Values.SelectMany(f => f), e => e.Name.Contains(".pc"));

    [Fact]
    public void A_new_file_appears_whole_with_its_time()
    {
        Write(@"web01\d\n", "text");
        Assert.Equal("text", link.Files["/d/n"]);
        Assert.Equal((Time, 4), (Entry("/d", "n")!.LastWriteUtc, Entry("/d", "n")!.Length));
        Assert.Matches(@"^rename /d/n\.pcpart-[0-9a-f]{8} /d/n$", link.Log[^1]);
        NoParts();
    }

    [Fact]
    public void A_replaced_file_keeps_its_permissions_which_apply_before_the_content_comes()
    {
        link.Folder("/", FakeLink.File("a", 3) with { Mode = "r-x------" });
        Write(@"web01\a", "new");
        Assert.Equal(("new", "r-x------"), (link.Files["/a"], Entry("/", "a")!.Mode));
        Assert.Equal(["create", "set", "write", "set", "rename"], link.Log.Select(l => l.Split(' ')[0]));
        Assert.EndsWith("rwx------", link.Log[1]);
        Assert.EndsWith("replacing", link.Log[^1]);
    }

    [Fact]
    public void Writing_to_a_link_replaces_its_target()
    {
        link.Folder("/", FakeLink.File("l") with { IsLink = true, Target = "/d/t" }).Folder("/d", FakeLink.File("t"));
        Write(@"web01\l", "new");
        Assert.Equal("new", link.Files["/d/t"]);
        Assert.True(Entry("/", "l")!.IsLink);
    }

    [Fact]
    public void A_failed_or_stopped_write_leaves_the_old_file_and_no_part()
    {
        Assert.Throws<EndOfStreamException>(() => store.Write(@"web01\a", new MemoryStream(new byte[2]), 5, null, _ => { }, default));
        Assert.Throws<InvalidOperationException>(() => store.Write(@"web01\a", new MemoryStream(new byte[2]), 2, null, _ => throw new InvalidOperationException(), default));
        using var stop = new CancellationTokenSource();
        link.OnChange = what =>
        {
            if (what.StartsWith("write")) stop.Cancel();
        };
        Assert.Throws<OperationCanceledException>(() => Write(@"web01\a", "new", stop.Token));
        Assert.Equal("old", link.Files["/a"]);
        NoParts();
    }

    [Fact]
    public void A_connection_lost_while_writing_is_an_error_and_the_part_goes_on_the_next_one()
    {
        link.OnChange = what =>
        {
            if (!what.StartsWith("write")) return;
            link.OnChange = null;
            throw new SftpDroppedException("gone");
        };
        Assert.IsType<SftpConnectException>(Assert.ThrowsAny<IOException>(() => Write(@"web01\d\n", "text")));
        Assert.Equal(2, connects);
        Assert.Empty(link.Folders["/d"]);
        NoParts();
    }

    [Fact]
    public void A_server_that_sets_no_attributes_still_gets_the_file()
    {
        link.OnChange = what =>
        {
            if (what.StartsWith("set")) throw new SftpRefusedException("unsupported");
        };
        Write(@"web01\a", "new");
        Assert.Equal("new", link.Files["/a"]);
    }

    [Fact]
    public void Hosts_are_no_targets()
    {
        Assert.Throws<NotSupportedException>(() => Write("a.txt", ""));
        Assert.Throws<NotSupportedException>(() => store.Delete("web01", true, default));
        Assert.Throws<NotSupportedException>(() => store.TryMoveWithin("web01", @"web02\x", default));
        Assert.Throws<NotSupportedException>(() => store.CreateFolder("nohost", default));
        store.CreateFolder("web01", default);
        Assert.Empty(link.Log);
    }

    [Fact]
    public void Folders_are_made_with_those_above()
    {
        store.CreateFolder(@"web01\d\x\y", default);
        store.CreateFolder(@"web01\d\x\y", default);
        Assert.Equal(["mkdir /d/x", "mkdir /d/x/y"], link.Log);
        Assert.Throws<IOException>(() => store.CreateFolder(@"web01\a", default));
    }

    [Fact]
    public void Deleting_follows_no_link()
    {
        link.Folder("/", FakeLink.Dir("d"), FakeLink.Dir("l") with { IsLink = true, Target = "/k" }, FakeLink.Dir("k")).Folder("/k", FakeLink.File("keep")).Folder("/l", FakeLink.File("keep"))
            .Folder("/d", FakeLink.Dir("up") with { IsLink = true, Target = "/k" }, FakeLink.File(@"od\d"), FakeLink.Dir("s")).Folder("/d/s", FakeLink.File("1")).Folder("/d/up", FakeLink.File("keep"));
        store.Delete(@"web01\l", true, default);
        Assert.Contains("not empty", Assert.Throws<IOException>(() => store.Delete(@"web01\d", false, default)).Message);
        store.Delete(@"web01\d", true, default);
        Assert.Equal(["delete /l", "rmdir /d", "delete /d/up", @"delete /d/od\d", "delete /d/s/1", "rmdir /d/s", "rmdir /d"],
            link.Log);
        Assert.Single(link.Folders["/k"]);
    }

    [Fact]
    public void Moves_within_a_host_are_renames()
    {
        Assert.True(store.TryMoveWithin(@"web01\a", @"web01\d\b", default));
        Assert.Equal("old", link.Files["/d/b"]);
        Assert.False(store.TryMoveWithin(@"web01\d\b", @"web02\b", default));
        link.RefuseRename = true;
        Assert.False(store.TryMoveWithin(@"web01\d\b", @"web01\b", default));
        Assert.Equal("old", link.Files["/d/b"]);
    }

    [Fact]
    public void A_file_is_not_moved_onto_a_link_to_itself()
    {
        link.Folder("/", FakeLink.File("a"), FakeLink.File("l") with { IsLink = true, Target = "/a" });
        Assert.Contains("link", Assert.Throws<IOException>(() => store.TryMoveWithin(@"web01\a", @"web01\l", default)).Message);
        Assert.Empty(link.Log);
    }

    [Fact]
    public void The_server_copies_when_it_can()
    {
        Assert.False(store.TryCopyWithin(@"web01\a", @"web01\b", default));
        link.CanCopyData = true;
        link.Folder("/", FakeLink.File("a", 3) with { Mode = "rwx------", LastWriteUtc = Time }, FakeLink.Dir("d"));
        Assert.True(store.TryCopyWithin(@"web01\a", @"web01\b", default));
        Assert.Equal(("old", "rwx------", Time), (link.Files["/b"], Entry("/", "b")!.Mode, Entry("/", "b")!.LastWriteUtc));
        Assert.False(store.TryCopyWithin(@"web01\a", @"web02\b", default));
        Assert.False(store.TryCopyWithin(@"web01\d", @"web01\e", default));
        NoParts();
    }

    [Fact]
    public void A_move_between_hosts_deletes_what_it_copied()
    {
        link.Folder("/d", FakeLink.File("x", 1)).Files["/d/x"] = "1";
        store.Move(SftpPath.Parse(@"web01\d"), SftpPath.Parse(@"web02\d"), default);
        Assert.Equal("1", other.Files["/d/x"]);
        Assert.False(link.Folders.ContainsKey("/d"));
    }

    [Fact]
    public void Renaming_only_the_case_works_where_names_have_none()
    {
        store.Rename(SftpPath.Parse(@"web01\a"), "A", default);
        Assert.Equal("old", link.Files["/A"]);
        link.Folders["/"].Add(FakeLink.File("a"));
        Assert.Throws<IOException>(() => store.Rename(SftpPath.Parse(@"web01\a"), "A", default));
        Assert.Throws<IOException>(() => store.Rename(SftpPath.Parse(@"web01\a"), "d", default));
    }

    [Fact]
    public void What_somebody_else_just_made_is_found_despite_a_fresh_listing()
    {
        catalog.List(SftpPath.Parse("web01"), default);
        link.Folders["/"].Add(FakeLink.File("new", 5));
        Assert.Equal(5, store.Stat(@"web01\new", default)?.Length);
    }

    [Fact]
    public void A_change_is_seen_at_once()
    {
        catalog.List(SftpPath.Parse("web01"), default);
        catalog.List(SftpPath.Parse(@"web01\d"), default);
        Write(@"web01\d\n", "text");
        Assert.NotNull(store.Stat(@"web01\d\n", default));
        store.Delete(@"web01\d", true, default);
        Assert.Null(store.Stat(@"web01\d", default));
        Assert.Null(store.Stat(@"web01\d\n", default));
    }

    [Theory]
    [InlineData("rwxr-x---", 750)]
    [InlineData("rw-r--r--", 644)]
    [InlineData("rwsr-Sr-t", 745)]
    public void Permissions_as_a_number(string mode, short digits) => Assert.Equal(digits, SshNetLink.Digits(mode));

    [Fact]
    public void Temporary_names_fit()
    {
        Assert.Matches(@"^/d/a\.pcpart-[0-9a-f]{8}$", SftpPath.Beside("/d/a", "pcpart"));
        var name = SftpPath.Beside("/" + string.Concat(Enumerable.Repeat("😀", 63)), "pcpart")[1..];
        Assert.InRange(Encoding.UTF8.GetByteCount(name), 240, 255);
        Assert.DoesNotContain('\uFFFD', Encoding.UTF8.GetString(Encoding.UTF8.GetBytes(name)));
    }
}

/// <summary>SSH.NET's internals are as <see cref="RawSftp"/> needs them. An update that changes them fails here.</summary>
public sealed class RawSftpTests
{
    [Fact]
    public void Binds_to_the_session_of_this_version()
    {
        var type = typeof(Renci.SshNet.SftpClient).Assembly.GetType("Renci.SshNet.Sftp.SftpSession")!;
        var raw = new RawSftp(System.Runtime.CompilerServices.RuntimeHelpers.GetUninitializedObject(type));
        Assert.False(raw.CanCopyData);
        Assert.False(raw.CanReplace);
    }
}
