// Test fixture (not shipped): a tiny binary-module provider "PcMem" with an in-memory tree, drive Mem:.
// Integration tests compile it with Add-Type -OutputAssembly against resources/bridge/PwshCommander.Bridge.dll
// (session.int.test.ts, buildMemStore). The tree is static: every runspace of the process shares it, like a
// provider in a module imported in several runspaces. A folder maps to null, a file to its bytes.
using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Linq;
using System.Management.Automation;
using System.Management.Automation.Provider;

namespace PcMemTest
{
    public sealed class MemItem
    {
        public string Name { get; set; }
        public bool IsContainer { get; set; }
        public long Length { get; set; }
    }

    [CmdletProvider("PcMem", ProviderCapabilities.None)]
    public class PcMemProvider : NavigationCmdletProvider
    {
        private static readonly object Gate = new object();
        private static readonly Dictionary<string, byte[]> Tree = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase)
        {
            { "docs", null },
            { "docs\\a.txt", new byte[] { 1, 2, 3 } },
            { "hello.txt", new byte[] { 72, 105 } },
        };

        private static string Norm(string path) => (path ?? "").Replace('/', '\\').Trim('\\');

        protected override Collection<PSDriveInfo> InitializeDefaultDrives() =>
            new Collection<PSDriveInfo> { new PSDriveInfo("Mem", ProviderInfo, "", "In-memory test store", null) };

        protected override bool IsValidPath(string path) => true;

        protected override bool ItemExists(string path)
        {
            var p = Norm(path);
            lock (Gate) return p.Length == 0 || Tree.ContainsKey(p);
        }

        protected override bool IsItemContainer(string path)
        {
            var p = Norm(path);
            lock (Gate) return p.Length == 0 || (Tree.TryGetValue(p, out var v) && v == null);
        }

        protected override bool HasChildItems(string path) => IsItemContainer(path) && Children(path).Count > 0;

        protected override void GetItem(string path)
        {
            var p = Norm(path);
            lock (Gate)
            {
                if (p.Length == 0) WriteItemObject(new MemItem { Name = "", IsContainer = true }, path, true);
                else if (Tree.TryGetValue(p, out var v)) WriteItemObject(Make(p, v), path, v == null);
                else WriteError(new ErrorRecord(new ItemNotFoundException(path), "NotFound", ErrorCategory.ObjectNotFound, path));
            }
        }

        protected override void GetChildItems(string path, bool recurse)
        {
            foreach (var kv in Children(path))
            {
                WriteItemObject(Make(kv.Key, kv.Value), kv.Key, kv.Value == null);
                if (recurse && kv.Value == null) GetChildItems(kv.Key, true);
            }
        }

        protected override void GetChildNames(string path, ReturnContainers returnContainers)
        {
            foreach (var kv in Children(path))
                WriteItemObject(kv.Key.Substring(kv.Key.LastIndexOf('\\') + 1), kv.Key, kv.Value == null);
        }

        private static MemItem Make(string p, byte[] v) =>
            new MemItem { Name = p.Substring(p.LastIndexOf('\\') + 1), IsContainer = v == null, Length = v?.Length ?? 0 };

        private static List<KeyValuePair<string, byte[]>> Children(string path)
        {
            var p = Norm(path);
            var prefix = p.Length == 0 ? "" : p + "\\";
            lock (Gate)
                return Tree.Where(kv => kv.Key.Length > prefix.Length && kv.Key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) && kv.Key.IndexOf('\\', prefix.Length) < 0)
                    .OrderBy(kv => kv.Key, StringComparer.OrdinalIgnoreCase)
                    .ToList();
        }
    }
}
