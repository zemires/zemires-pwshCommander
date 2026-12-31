// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

// Test fixture (not shipped): a tiny binary-module provider "PcMem" with an in-memory tree, drive Mem:, and its
// content store (PcMemStore, registered in Start). Built with `dotnet build` of PcMem.csproj by the integration tests, once, before
// the test files start (tests/int/globalSetup.ts, buildMemStoreProject in tests/int/helpers.ts). The tree is static: every runspace of the process shares it, like a provider in a module
// imported in several runspaces. A folder has no bytes, a file its bytes; both have a time (UTC).
using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.IO;
using System.Linq;
using System.Management.Automation;
using System.Management.Automation.Provider;
using System.Text;
using System.Threading;
using PwshCommander.Bridge;

namespace PcMemTest
{
    public sealed class MemItem
    {
        public string Name { get; set; }
        public bool IsContainer { get; set; }
        public long Length { get; set; }
        public DateTime LastWriteTime { get; set; }
    }

    internal sealed class Node
    {
        public byte[] Data;
        public DateTime Time;
        public bool IsFolder => Data == null;
    }

    /// <summary>The tree and its content store. Static helpers let tests put, read and inspect items.</summary>
    public sealed class PcMemStore : IPcContentStore
    {
        internal static readonly object Gate = new object();
        internal static readonly Dictionary<string, Node> Tree = new Dictionary<string, Node>(StringComparer.OrdinalIgnoreCase)
        {
            { "docs", new Node { Time = new DateTime(2024, 1, 1, 0, 0, 0, DateTimeKind.Utc) } },
            { "docs\\a.txt", new Node { Data = new byte[] { 1, 2, 3 }, Time = new DateTime(2024, 1, 2, 0, 0, 0, DateTimeKind.Utc) } },
            { "hello.txt", new Node { Data = new byte[] { 72, 105 }, Time = new DateTime(2024, 1, 3, 0, 0, 0, DateTimeKind.Utc) } },
        };

        /// <summary>Calls of TryCopyWithin that copied.</summary>
        public static int CopiesWithin;

        /// <summary>Each Write waits this long first (so progress shows), stopping early when cancelled.</summary>
        public static int WriteDelayMs;

        /// <summary>The length each Write was given, by path (tests: a file that grew after planning).</summary>
        public static readonly Dictionary<string, long> Lengths = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        public static long Length(string path)
        {
            lock (Gate) return Lengths.TryGetValue(Norm(path), out var n) ? n : -1;
        }

        /// <summary>A stream that gives its bytes, then fails as a broken connection does (files named broken.bin).</summary>
        private sealed class Breaking : MemoryStream
        {
            public Breaking(byte[] data) : base(data, false) { }

            public override int Read(byte[] buffer, int offset, int count)
            {
                var n = base.Read(buffer, offset, count);
                return n > 0 ? n : throw new IOException("Mem read failed midway");
            }

            public override int Read(Span<byte> buffer)
            {
                var n = base.Read(buffer);
                return n > 0 ? n : throw new IOException("Mem read failed midway");
            }
        }

        internal static string Norm(string path) => (path ?? "").Replace('/', '\\').Trim('\\');

        private static string Parent(string p)
        {
            var i = p.LastIndexOf('\\');
            return i < 0 ? "" : p.Substring(0, i);
        }

        private static string Leaf(string p) => p.Substring(p.LastIndexOf('\\') + 1);

        private static void EnsureParents(string p)
        {
            for (var parent = Parent(p); parent.Length > 0; parent = Parent(parent))
            {
                if (Tree.TryGetValue(parent, out var n))
                {
                    if (!n.IsFolder) throw new IOException("A file of that name exists: " + parent);
                    continue;
                }
                Tree[parent] = new Node { Time = DateTime.UtcNow };
            }
        }

        internal static List<KeyValuePair<string, Node>> ChildNodes(string path)
        {
            var p = Norm(path);
            var prefix = p.Length == 0 ? "" : p + "\\";
            lock (Gate)
                return Tree.Where(kv => kv.Key.Length > prefix.Length && kv.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && kv.Key.IndexOf('\\', prefix.Length) < 0)
                    .OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)
                    .ToList();
        }

        /// <summary>Puts a folder (PowerShell passes $null for a string as '', so Put cannot make one).</summary>
        public static void Folder(string path) => Put(path, null);

        /// <summary>Puts a file (text) or, with null, a folder.</summary>
        public static void Put(string path, string text, DateTime? timeUtc = null)
        {
            var p = Norm(path);
            lock (Gate)
            {
                EnsureParents(p);
                Tree[p] = new Node { Data = text == null ? null : Encoding.UTF8.GetBytes(text), Time = timeUtc ?? DateTime.UtcNow };
            }
        }

        /// <summary>A file's text, or null when there is no such file.</summary>
        public static string Text(string path)
        {
            lock (Gate) return Tree.TryGetValue(Norm(path), out var n) && !n.IsFolder ? Encoding.UTF8.GetString(n.Data) : null;
        }

        public static bool Exists(string path)
        {
            lock (Gate) return Tree.ContainsKey(Norm(path));
        }

        public static DateTime? Time(string path)
        {
            lock (Gate) return Tree.TryGetValue(Norm(path), out var n) ? n.Time : (DateTime?)null;
        }

        public PcEntry Stat(string path, CancellationToken ct)
        {
            var p = Norm(path);
            lock (Gate)
            {
                if (p.Length == 0) return new PcEntry("", true, 0, null);
                return Tree.TryGetValue(p, out var n) ? new PcEntry(Leaf(p), n.IsFolder, n.Data?.Length ?? 0, n.Time) : null;
            }
        }

        public IEnumerable<PcEntry> Children(string path, CancellationToken ct) =>
            ChildNodes(path).Select(kv => new PcEntry(Leaf(kv.Key), kv.Value.IsFolder, kv.Value.Data?.Length ?? 0, kv.Value.Time)).ToList();

        public Stream OpenRead(string path, CancellationToken ct)
        {
            lock (Gate)
            {
                if (!Tree.TryGetValue(Norm(path), out var n) || n.IsFolder) throw new ItemNotFoundException("Not found: " + path);
                return Norm(path).EndsWith("broken.bin", StringComparison.OrdinalIgnoreCase) ? new Breaking(n.Data) : new MemoryStream(n.Data, false);
            }
        }

        public void Write(string path, Stream source, long length, DateTime? lastWriteUtc, Action<long> progress, CancellationToken ct)
        {
            if (WriteDelayMs > 0) ct.WaitHandle.WaitOne(WriteDelayMs);
            ct.ThrowIfCancellationRequested();
            var buffer = new MemoryStream();
            source.CopyTo(buffer);
            progress(buffer.Length);
            var p = Norm(path);
            lock (Gate)
            {
                Lengths[p] = length;
                if (Tree.TryGetValue(p, out var n) && n.IsFolder) throw new IOException("A folder of that name exists: " + path);
                EnsureParents(p);
                Tree[p] = new Node { Data = buffer.ToArray(), Time = lastWriteUtc ?? DateTime.UtcNow };
            }
        }

        public void CreateFolder(string path, CancellationToken ct)
        {
            var p = Norm(path);
            if (p.Length == 0) return;
            lock (Gate)
            {
                if (Tree.TryGetValue(p, out var n))
                {
                    if (!n.IsFolder) throw new IOException("A file of that name exists: " + path);
                    return;
                }
                EnsureParents(p);
                Tree[p] = new Node { Time = DateTime.UtcNow };
            }
        }

        public void Delete(string path, bool recurse, CancellationToken ct)
        {
            var p = Norm(path);
            lock (Gate)
            {
                var below = Tree.Keys.Where(k => k.StartsWith(p + "\\", StringComparison.OrdinalIgnoreCase)).ToList();
                if (below.Count > 0 && !recurse) throw new IOException("The folder is not empty: " + path);
                foreach (var k in below) Tree.Remove(k);
                Tree.Remove(p);
            }
        }

        public bool TryCopyWithin(string source, string destination, CancellationToken ct)
        {
            var s = Norm(source);
            var d = Norm(destination);
            lock (Gate)
            {
                if (!Tree.TryGetValue(s, out var n) || n.IsFolder) return false;
                EnsureParents(d);
                Tree[d] = new Node { Data = (byte[])n.Data.Clone(), Time = n.Time };
            }
            Interlocked.Increment(ref CopiesWithin);
            return true;
        }

        /// <summary>Calls of TryMoveWithin that moved; it moves nothing while MovesWithin is negative.</summary>
        public static int MovesWithin = -1;

        public bool TryMoveWithin(string source, string destination, CancellationToken ct)
        {
            var s = Norm(source);
            var d = Norm(destination);
            lock (Gate)
            {
                if (MovesWithin < 0) return false;
                EnsureParents(d);
                foreach (var k in Tree.Keys.Where(k => k.Equals(s, StringComparison.OrdinalIgnoreCase) || k.StartsWith(s + "\\", StringComparison.OrdinalIgnoreCase)).ToList())
                {
                    var n = Tree[k];
                    Tree.Remove(k);
                    Tree[d + k.Substring(s.Length)] = n;
                }
                MovesWithin++;
            }
            return true;
        }

        public long? FolderSize(string path, CancellationToken ct)
        {
            var p = Norm(path);
            var prefix = p.Length == 0 ? "" : p + "\\";
            lock (Gate)
                return Tree.Where(kv => !kv.Value.IsFolder && kv.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)).Sum(kv => (long)kv.Value.Data.Length);
        }
    }

    [CmdletProvider("PcMem", ProviderCapabilities.None)]
    public class PcMemProvider : NavigationCmdletProvider
    {
        private static readonly PcMemStore Store = new PcMemStore();

        protected override ProviderInfo Start(ProviderInfo providerInfo)
        {
            PcContentStores.Register("PcMem", Store, typeof(PcMemProvider).Assembly.Location);
            return base.Start(providerInfo);
        }

        protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
            new Collection<PSDriveInfo> { new PSDriveInfo("Mem", ProviderInfo, "", "In-memory test store", null) };

        protected override bool IsValidPath(string path) => true;

        protected override bool ItemExists(string path)
        {
            var p = PcMemStore.Norm(path);
            lock (PcMemStore.Gate) return p.Length == 0 || p == "fail" || PcMemStore.Tree.ContainsKey(p);
        }

        protected override bool IsItemContainer(string path)
        {
            var p = PcMemStore.Norm(path);
            lock (PcMemStore.Gate) return p.Length == 0 || p == "fail" || (PcMemStore.Tree.TryGetValue(p, out var v) && v.IsFolder);
        }

        protected override bool HasChildItems(string path) => IsItemContainer(path) && PcMemStore.ChildNodes(path).Count > 0;

        protected override void GetItem(string path)
        {
            var p = PcMemStore.Norm(path);
            lock (PcMemStore.Gate)
            {
                if (p.Length == 0) WriteItemObject(new MemItem { Name = "", IsContainer = true }, path, true);
                else if (PcMemStore.Tree.TryGetValue(p, out var v)) WriteItemObject(Make(p, v), path, v.IsFolder);
                else WriteError(new ErrorRecord(new ItemNotFoundException(path), "NotFound", ErrorCategory.ObjectNotFound, path));
            }
        }

        protected override void GetChildItems(string path, bool recurse)
        {
            // The folder "fail" lists with an error (tests: a failing listing is an error, not an empty folder).
            if (PcMemStore.Norm(path).Equals("fail", StringComparison.OrdinalIgnoreCase))
            {
                WriteError(new ErrorRecord(new System.IO.IOException("Mem listing failed: boom"), "MemFail", ErrorCategory.ReadError, path));
                return;
            }
            foreach (var kv in PcMemStore.ChildNodes(path))
            {
                WriteItemObject(Make(kv.Key, kv.Value), kv.Key, kv.Value.IsFolder);
                if (recurse && kv.Value.IsFolder) GetChildItems(kv.Key, true);
            }
        }

        protected override void GetChildNames(string path, ReturnContainers returnContainers)
        {
            foreach (var kv in PcMemStore.ChildNodes(path))
                WriteItemObject(kv.Key.Substring(kv.Key.LastIndexOf('\\') + 1), kv.Key, kv.Value.IsFolder);
        }

        private static MemItem Make(string p, Node v) =>
            new MemItem { Name = p.Substring(p.LastIndexOf('\\') + 1), IsContainer = v.IsFolder, Length = v.Data?.Length ?? 0, LastWriteTime = v.Time };
    }
}
