// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;

namespace PwshCommander.Bridge;

/// <summary>
/// The explain viewer's content describers (#174 PR 5, design §3.4): office (docx, xlsx, pptx), data (CSV, JSON, XML,
/// YAML, SQLite), log and code. Their material may come in parts (a workbook's sheets, a long document's sections),
/// which the page explains one by one and then combines (§4.3).
/// </summary>
internal static partial class Describe
{
    private static readonly HashSet<string> OfficeExt = new(["docx", "docm", "xlsx", "xlsm", "pptx", "pptm"], StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> DataExt = new(["csv", "tsv", "tab", "json", "jsonl", "ndjson", "xml", "yaml", "yml", "sqlite", "sqlite3", "db"], StringComparer.OrdinalIgnoreCase);
    internal static readonly HashSet<string> CodeExt = new(
        ["cs", "csx", "vb", "fs", "fsx", "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "pyw", "ps1", "psm1", "psd1", "go", "rs", "java", "kt", "kts",
         "c", "h", "cpp", "cc", "cxx", "hpp", "hh", "swift", "rb", "php", "sh", "bash", "zsh", "lua", "sql", "scala", "dart", "r", "m", "mm", "pl", "pm", "groovy", "vue", "svelte"],
        StringComparer.OrdinalIgnoreCase);

    /// <summary>One part of an Office package is read only up to this size (uncompressed).</summary>
    private const long PartLimit = 64L << 20;
    /// <summary>A part whose uncompressed size is more than this many times its compressed size is refused (zip bombs).</summary>
    private const long RatioLimit = 200;
    /// <summary>Data and log files are scanned up to this size for their counts; past it only their head.</summary>
    private const long ScanLimit = 256L << 20;
    private const int SampleBytes = 20 * 1024;

    private static readonly XmlReaderSettings SafeXml = new()
    {
        DtdProcessing = DtdProcessing.Prohibit,
        XmlResolver = null,
        IgnoreComments = true,
        IgnoreProcessingInstructions = true,
        MaxCharactersFromEntities = 0,
    };

    // ---------------------------------------------------------------- parts

    /// <summary>
    /// The material: one text up to maxBytes, or, when the sections are longer than that together, the sections as
    /// parts (each ≤ maxBytes, all ≤ 4 × maxBytes; small neighbours merged), the text then their head.
    /// </summary>
    private static void SetMaterial(Facts f, List<(string Title, string Text)> sections, int maxBytes)
    {
        var all = string.Join("\n\n", sections.Select(s => s.Text));
        if (all.Length <= maxBytes || sections.Count < 2)
        {
            f.Text = all.Length > maxBytes ? all[..maxBytes] : all;
            return;
        }
        var parts = new List<(string Title, string Text)>();
        foreach (var s in sections)
        {
            var text = s.Text.Length > maxBytes ? s.Text[..maxBytes] + "\n… [cut]" : s.Text;
            // Merge a small section into the one before when both fit.
            if (parts.Count > 0 && parts[^1].Text.Length + text.Length + 2 <= maxBytes / 2)
                parts[^1] = (parts[^1].Title + "; " + s.Title, parts[^1].Text + "\n\n" + text);
            else parts.Add((s.Title, text));
        }
        var budget = 4L * maxBytes;
        var kept = new List<(string Title, string Text)>();
        long used = 0;
        foreach (var p in parts)
        {
            if (used + p.Text.Length > budget) { f.Notes.Add($"Only the first {kept.Count} of {parts.Count} parts go to the model ({Size(budget)} of text at most)."); break; }
            kept.Add(p);
            used += p.Text.Length;
        }
        f.Parts.AddRange(kept);
        f.Text = all[..maxBytes] + "\n… [cut: the parts follow one by one]";
    }

    private static string TableCell(string? s) => (s ?? "").Replace("\\", "\\\\").Replace("|", "\\|").Replace("\r", " ").Replace("\n", " ").Trim();

    private static string MarkdownTable(IReadOnlyList<IReadOnlyList<string>> rows)
    {
        if (rows.Count == 0) return "";
        var width = rows.Max(r => r.Count);
        if (width == 0) return "";
        var sb = new StringBuilder();
        void Line(IReadOnlyList<string> r) => sb.Append("| ").Append(string.Join(" | ", Enumerable.Range(0, width).Select(i => i < r.Count ? TableCell(r[i]) : ""))).Append(" |\n");
        Line(rows[0]);
        sb.Append('|').Append(string.Concat(Enumerable.Repeat(" --- |", width))).Append('\n');
        foreach (var r in rows.Skip(1)) Line(r);
        return sb.ToString();
    }

    // ---------------------------------------------------------------- office

    /// <summary>An entry of the package read as XML, or null when it is missing; too large or too compressed throws.</summary>
    private static XDocument? Xml(ZipArchive za, string name)
    {
        var e = za.GetEntry(name);
        if (e is null) return null;
        CheckEntry(e);
        using var s = e.Open();
        using var r = XmlReader.Create(s, SafeXml);
        return XDocument.Load(r);
    }

    private static void CheckEntry(ZipArchiveEntry e)
    {
        if (e.Length > PartLimit) throw new InvalidDataException($"{e.FullName} is larger than {Size(PartLimit)} unpacked");
        if (e.CompressedLength > 0 && e.Length / e.CompressedLength > RatioLimit)
            throw new InvalidDataException($"{e.FullName} unpacks to {e.Length / e.CompressedLength}× its size (a zip bomb?)");
    }

    private static string Text(XElement? e) => e is null ? "" : string.Concat(e.DescendantNodes().OfType<XText>().Select(t => t.Value)).Trim();

    private static string? Value(XDocument? d, string localName) =>
        d?.Descendants().FirstOrDefault(x => x.Name.LocalName == localName) is { } x && x.Value.Trim().Length > 0 ? x.Value.Trim() : null;

    /// <summary>A relationships part: Id → target (resolved against <paramref name="folder"/>), plus its external count.</summary>
    private static (Dictionary<string, string> Targets, int External) Rels(ZipArchive za, string relsName, string folder)
    {
        var map = new Dictionary<string, string>(StringComparer.Ordinal);
        var external = 0;
        var d = Xml(za, relsName);
        if (d is null) return (map, 0);
        foreach (var r in d.Descendants().Where(x => x.Name.LocalName == "Relationship"))
        {
            var id = (string?)r.Attribute("Id");
            var target = (string?)r.Attribute("Target");
            if (id is null || target is null) continue;
            if (string.Equals((string?)r.Attribute("TargetMode"), "External", StringComparison.OrdinalIgnoreCase)) { external++; continue; }
            map[id] = PackagePath(folder, target);
        }
        return (map, external);
    }

    private static string PackagePath(string folder, string target)
    {
        if (target.StartsWith('/')) return target.TrimStart('/');
        var parts = (folder.Length > 0 ? folder.Split('/') : []).ToList();
        foreach (var p in target.Split('/'))
        {
            if (p == "..") { if (parts.Count > 0) parts.RemoveAt(parts.Count - 1); }
            else if (p != ".") parts.Add(p);
        }
        return string.Join('/', parts);
    }

    private static void OfficeFacts(Facts f, string file, string ext, int maxBytes)
    {
        f.Describer = "office";
        f.Text = null;
        try
        {
            using var za = ZipFile.OpenRead(file);
            var core = Xml(za, "docProps/core.xml");
            var app = Xml(za, "docProps/app.xml");
            f.Row("Title", Value(core, "title"));
            f.Row("Subject", Value(core, "subject"));
            f.Row("Author", Value(core, "creator"));
            f.Row("Last modified by", Value(core, "lastModifiedBy"));
            f.Row("Company", Value(app, "Company"));
            f.Row("Keywords", Value(core, "keywords"));
            if (DateTime.TryParse(Value(core, "created"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var c)) f.Time("Created (document)", c);
            if (DateTime.TryParse(Value(core, "modified"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out var m)) f.Time("Modified (document)", m);
            f.Row("Revision", Value(core, "revision"));
            f.Row("Template", Value(app, "Template"));
            f.Row("Application", Join(Value(app, "Application"), Value(app, "AppVersion")));
            f.Row("Pages", Value(app, "Pages"));
            f.Row("Words", Value(app, "Words"));
            f.Row("Slides", Value(app, "Slides"));

            var names = za.Entries.Select(e => e.FullName.Replace('\\', '/')).ToList();
            if (names.Any(n => n.EndsWith("vbaProject.bin", StringComparison.OrdinalIgnoreCase))) f.Row("Macros", "yes (VBA project)");
            var embedded = names.Count(n => n.Contains("/embeddings/", StringComparison.OrdinalIgnoreCase));
            if (embedded > 0) f.Row("Embedded objects", embedded.ToString(CultureInfo.CurrentCulture));
            var external = 0;
            foreach (var rels in names.Where(n => n.EndsWith(".rels", StringComparison.OrdinalIgnoreCase)).Take(500))
            {
                try { external += Rels(za, rels, "").External; }
                catch (Exception ex) when (ex is XmlException or InvalidDataException) { }
            }
            if (external > 0) f.Row("External links", external.ToString(CultureInfo.CurrentCulture));

            var sections = ext.ToLowerInvariant() switch
            {
                "docx" or "docm" => Docx(f, za, maxBytes),
                "xlsx" or "xlsm" => Xlsx(f, za),
                _ => Pptx(f, za),
            };
            SetMaterial(f, sections, maxBytes);
            var title = Value(core, "title");
            f.Summary = Join(RegisteredType(ext) ?? "Office document", title is null ? null : $"\u201c{OneLine(title)}\u201d", f.Summary.Split(" · ").LastOrDefault());
        }
        catch (Exception ex) when (ex is InvalidDataException or XmlException or IOException)
        {
            f.Notes.Add("The document's content was not read: " + ex.Message);
        }
    }

    private static List<(string, string)> Docx(Facts f, ZipArchive za, int maxBytes)
    {
        var doc = Xml(za, "word/document.xml") ?? throw new InvalidDataException("word/document.xml is missing");
        var styles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (Xml(za, "word/styles.xml") is { } st)
            foreach (var s in st.Descendants().Where(x => x.Name.LocalName == "style"))
            {
                var id = s.Attributes().FirstOrDefault(a => a.Name.LocalName == "styleId")?.Value;
                var name = s.Elements().FirstOrDefault(x => x.Name.LocalName == "name")?.Attributes().FirstOrDefault(a => a.Name.LocalName == "val")?.Value;
                if (id is not null && name is not null) styles[id] = name;
            }
        var comments = Xml(za, "word/comments.xml")?.Descendants().Count(x => x.Name.LocalName == "comment") ?? 0;
        if (comments > 0) f.Row("Comments", comments.ToString(CultureInfo.CurrentCulture));
        var tracked = doc.Descendants().Count(x => x.Name.LocalName is "ins" or "del");
        if (tracked > 0) f.Row("Tracked changes", tracked.ToString(CultureInfo.CurrentCulture));

        var body = doc.Descendants().FirstOrDefault(x => x.Name.LocalName == "body");
        var sections = new List<(string Title, StringBuilder Text)> { ("Start", new StringBuilder()) };
        var budget = 4 * maxBytes;
        var length = 0;
        var tables = 0;
        foreach (var block in body?.Elements() ?? [])
        {
            if (length > budget) break;
            string line;
            if (block.Name.LocalName == "p")
            {
                var text = Paragraph(block);
                if (text.Length == 0) continue;
                var level = HeadingLevel(block, styles);
                if (level == 1 && sections[^1].Text.Length > 0) sections.Add((OneLine(text), new StringBuilder()));
                else if (level == 1) sections[^1] = (OneLine(text), sections[^1].Text);
                line = level > 0 ? new string('#', level) + " " + text : text;
            }
            else if (block.Name.LocalName == "tbl")
            {
                tables++;
                var rows = block.Elements().Where(x => x.Name.LocalName == "tr").Take(50)
                    .Select(tr => (IReadOnlyList<string>)tr.Elements().Where(x => x.Name.LocalName == "tc").Select(tc => string.Join(" ", tc.Descendants().Where(x => x.Name.LocalName == "p").Select(Paragraph))).ToList())
                    .ToList();
                line = MarkdownTable(rows).TrimEnd();
            }
            else continue;
            sections[^1].Text.Append(line).Append("\n\n");
            length += line.Length + 2;
        }
        if (tables > 0) f.Row("Tables", tables.ToString(CultureInfo.CurrentCulture));
        var headings = sections.Count - (sections[0].Title == "Start" ? 1 : 0);
        if (headings > 0) f.Row("Top-level headings", headings.ToString(CultureInfo.CurrentCulture));
        return sections.Where(s => s.Text.Length > 0).Select(s => (s.Title, s.Text.ToString().TrimEnd())).ToList();
    }

    private static string Paragraph(XElement p)
    {
        var sb = new StringBuilder();
        foreach (var n in p.Descendants())
        {
            switch (n.Name.LocalName)
            {
                case "t" when n.Parent?.Name.LocalName != "instrText": sb.Append(n.Value); break;
                case "tab": sb.Append('\t'); break;
                case "br": sb.Append(' '); break;
            }
        }
        return sb.ToString().Trim();
    }

    private static int HeadingLevel(XElement p, Dictionary<string, string> styles)
    {
        var ppr = p.Elements().FirstOrDefault(x => x.Name.LocalName == "pPr");
        var id = ppr?.Elements().FirstOrDefault(x => x.Name.LocalName == "pStyle")?.Attributes().FirstOrDefault(a => a.Name.LocalName == "val")?.Value;
        var name = id is null ? null : styles.GetValueOrDefault(id, id);
        if (name is not null)
        {
            if (name.Equals("Title", StringComparison.OrdinalIgnoreCase)) return 1;
            var m = Regex.Match(name, @"^heading\s*(\d)$", RegexOptions.IgnoreCase);
            if (m.Success) return Math.Clamp(int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture), 1, 6);
        }
        var outline = ppr?.Elements().FirstOrDefault(x => x.Name.LocalName == "outlineLvl")?.Attributes().FirstOrDefault(a => a.Name.LocalName == "val")?.Value;
        return int.TryParse(outline, out var o) && o is >= 0 and < 6 ? o + 1 : 0;
    }

    private static List<(string, string)> Xlsx(Facts f, ZipArchive za)
    {
        var wb = Xml(za, "xl/workbook.xml") ?? throw new InvalidDataException("xl/workbook.xml is missing");
        var (rels, _) = Rels(za, "xl/_rels/workbook.xml.rels", "xl");
        var shared = new List<string>();
        if (za.GetEntry("xl/sharedStrings.xml") is { } sse)
        {
            CheckEntry(sse);
            using var s = sse.Open();
            using var r = XmlReader.Create(s, SafeXml);
            var cur = new StringBuilder();
            var inSi = false;
            while (r.Read())
            {
                if (r.NodeType == XmlNodeType.Element && r.LocalName == "si") { inSi = true; cur.Clear(); if (r.IsEmptyElement) { shared.Add(""); inSi = false; } }
                else if (r.NodeType == XmlNodeType.EndElement && r.LocalName == "si") { shared.Add(cur.ToString()); inSi = false; }
                else if (inSi && r.NodeType is XmlNodeType.Text or XmlNodeType.SignificantWhitespace) cur.Append(r.Value);
            }
        }
        var names = wb.Descendants().Count(x => x.Name.LocalName == "definedName");
        if (names > 0) f.Row("Defined names", names.ToString(CultureInfo.CurrentCulture));
        var sheets = wb.Descendants().Where(x => x.Name.LocalName == "sheet").ToList();
        var list = new List<string>();
        var sections = new List<(string, string)>();
        long formulas = 0;
        var comments = za.Entries.Count(e => e.FullName.StartsWith("xl/comments", StringComparison.OrdinalIgnoreCase));
        foreach (var sh in sheets.Take(50))
        {
            var name = (string?)sh.Attribute("name") ?? "?";
            var state = (string?)sh.Attribute("state");
            var hidden = state is "hidden" or "veryHidden";
            list.Add(hidden ? $"{name} ({state})" : name);
            var rid = sh.Attributes().FirstOrDefault(a => a.Name.LocalName == "id")?.Value;
            if (rid is null || !rels.TryGetValue(rid, out var path) || za.GetEntry(path) is not { } entry) continue;
            CheckEntry(entry);
            var (dim, rows, count, fx) = Sheet(entry, shared);
            formulas += fx;
            var head = $"## Sheet {name}" + (hidden ? $" ({state})" : "") + $"\n\nUsed range {dim ?? "?"}, {count:N0} rows" + (fx > 0 ? $", {fx:N0} formulas" : "") + ".";
            sections.Add((name, rows.Count == 0 ? head + " Empty." : head + "\n\n" + MarkdownTable(rows).TrimEnd()));
        }
        f.Row("Sheets", string.Join(", ", list));
        if (formulas > 0) f.Row("Formulas", formulas.ToString("N0", CultureInfo.CurrentCulture));
        if (comments > 0) f.Row("Comments", "yes");
        f.Summary = $"{sheets.Count} sheet{(sheets.Count == 1 ? "" : "s")}";
        return sections;
    }

    /// <summary>A worksheet streamed: its used range, its first 21 rows (≤ 12 columns), row and formula counts.</summary>
    private static (string? Dim, List<IReadOnlyList<string>> Rows, long Count, long Formulas) Sheet(ZipArchiveEntry entry, List<string> shared)
    {
        using var s = entry.Open();
        using var r = XmlReader.Create(s, SafeXml);
        string? dim = null, cellRef = null, cellType = null;
        long count = 0, formulas = 0;
        var rows = new List<Dictionary<int, string>>();
        var more = r.Read();
        while (more)
        {
            if (r.NodeType == XmlNodeType.Element)
            {
                switch (r.LocalName)
                {
                    case "dimension": dim = r.GetAttribute("ref"); break;
                    case "row":
                        count++;
                        if (count <= 21) rows.Add([]);
                        break;
                    case "c": cellRef = r.GetAttribute("r"); cellType = r.GetAttribute("t"); break;
                    case "f": formulas++; break;
                    case "v" or "t" when count <= 21 && rows.Count > 0:
                        var tag = r.LocalName;
                        var raw = r.ReadElementContentAsString();
                        var col = Column(cellRef);
                        if (col is >= 0 and < 12 && !(tag == "t" && cellType != "inlineStr"))
                        {
                            var value = cellType switch
                            {
                                "s" => int.TryParse(raw, out var i) && i >= 0 && i < shared.Count ? shared[i] : raw,
                                "b" => raw == "1" ? "TRUE" : "FALSE",
                                _ => raw,
                            };
                            rows[^1][col] = rows[^1].TryGetValue(col, out var had) ? had + value : value;
                        }
                        more = !r.EOF;
                        continue;
                }
            }
            more = r.Read();
        }
        var width = rows.Count == 0 ? 0 : rows.Max(x => x.Count == 0 ? 0 : x.Keys.Max() + 1);
        var table = rows.Where(x => x.Count > 0).Select(x => (IReadOnlyList<string>)Enumerable.Range(0, width).Select(i => x.GetValueOrDefault(i, "")).ToList()).ToList();
        return (dim, table, count, formulas);
    }

    /// <summary>The 0-based column of a cell reference ("C7" → 2), or -1.</summary>
    internal static int Column(string? cellRef)
    {
        if (string.IsNullOrEmpty(cellRef)) return -1;
        var n = 0;
        var i = 0;
        for (; i < cellRef.Length && char.IsAsciiLetter(cellRef[i]); i++) n = n * 26 + (char.ToUpperInvariant(cellRef[i]) - 'A' + 1);
        return i == 0 ? -1 : n - 1;
    }

    private static List<(string, string)> Pptx(Facts f, ZipArchive za)
    {
        var pres = Xml(za, "ppt/presentation.xml") ?? throw new InvalidDataException("ppt/presentation.xml is missing");
        var (rels, _) = Rels(za, "ppt/_rels/presentation.xml.rels", "ppt");
        var ids = pres.Descendants().Where(x => x.Name.LocalName == "sldId").Select(x => x.Attributes().FirstOrDefault(a => a.Name.LocalName == "id" && a.Name.NamespaceName.Length > 0)?.Value).ToList();
        var sections = new List<(string, string)>();
        var titles = new List<string>();
        var n = 0;
        var withNotes = 0;
        foreach (var rid in ids.Take(300))
        {
            n++;
            if (rid is null || !rels.TryGetValue(rid, out var path)) continue;
            var slide = Xml(za, path);
            if (slide is null) continue;
            var title = slide.Descendants().Where(x => x.Name.LocalName == "sp")
                .FirstOrDefault(sp => sp.Descendants().Any(x => x.Name.LocalName == "ph" && (string?)x.Attribute("type") is "title" or "ctrTitle"));
            var titleText = OneLine(Text(title));
            var lines = slide.Descendants().Where(x => x.Name.LocalName == "p" && x.Name.NamespaceName.Contains("drawingml"))
                .Select(p => string.Concat(p.Descendants().Where(x => x.Name.LocalName == "t").Select(t => t.Value)).Trim()).Where(t => t.Length > 0).ToList();
            var sb = new StringBuilder($"## Slide {n}" + (titleText.Length > 0 ? ": " + titleText : "") + "\n\n");
            foreach (var l in lines.Where(l => l != titleText)) sb.Append("- ").Append(l).Append('\n');
            var folder = path.Contains('/') ? path[..path.LastIndexOf('/')] : "";
            var slideRels = $"{folder}/_rels/{path[(path.LastIndexOf('/') + 1)..]}.rels";
            var notesPath = Xml(za, slideRels)?.Descendants().Where(x => x.Name.LocalName == "Relationship")
                .FirstOrDefault(x => ((string?)x.Attribute("Type"))?.EndsWith("/notesSlide", StringComparison.Ordinal) == true) is { } nr
                ? PackagePath(folder, (string)nr.Attribute("Target")!) : null;
            if (notesPath is not null && Xml(za, notesPath) is { } notes)
            {
                var text = string.Join(" ", notes.Descendants().Where(x => x.Name.LocalName == "p" && x.Name.NamespaceName.Contains("drawingml"))
                    .Select(p => string.Concat(p.Descendants().Where(x => x.Name.LocalName == "t").Select(t => t.Value)).Trim())
                    .Where(t => t.Length > 0 && !t.All(char.IsDigit)));
                if (text.Length > 0) { sb.Append("\nNotes: ").Append(text).Append('\n'); withNotes++; }
            }
            if (titleText.Length > 0) titles.Add(titleText);
            sections.Add((titleText.Length > 0 ? titleText : $"Slide {n}", sb.ToString().TrimEnd()));
        }
        f.Row("Slide count", ids.Count.ToString(CultureInfo.CurrentCulture));
        if (withNotes > 0) f.Row("Slides with notes", withNotes.ToString(CultureInfo.CurrentCulture));
        var comments = za.Entries.Count(e => e.FullName.StartsWith("ppt/comments/", StringComparison.OrdinalIgnoreCase));
        if (comments > 0) f.Row("Comments", "yes");
        if (titles.Count > 0) f.Markdown.Append("Slide titles: ").Append(string.Join(" · ", titles.Take(30).Select(OneLine))).Append('\n');
        f.Summary = $"{ids.Count} slide{(ids.Count == 1 ? "" : "s")}";
        return sections;
    }

    // ---------------------------------------------------------------- data

    private static bool IsSqlite(byte[] head) => head.Length >= 100 && Encoding.ASCII.GetString(head, 0, 16) == "SQLite format 3\0";

    private static void DataFacts(Facts f, FileInfo fi, string ext, byte[] head, int maxBytes)
    {
        f.Describer = "data";
        try
        {
            if (IsSqlite(head)) { SqliteFacts(f, head); return; }
            var small = fi.Length <= CountLimit;
            var text = small ? ReadText(fi.FullName) : ReadText(fi.FullName, SampleBytes * 4);
            switch (ext.ToLowerInvariant())
            {
                case "csv" or "tsv" or "tab": CsvFacts(f, text, ext, small, maxBytes); return;
                case "json": JsonFacts(f, text, small); break;
                case "jsonl" or "ndjson": JsonLinesFacts(f, text, small); break;
                case "xml": XmlFacts(f, fi.FullName, small); break;
                case "yaml" or "yml": YamlFacts(f, text); break;
            }
            f.Text = text.Length > Math.Min(maxBytes, SampleBytes) ? text[..Math.Min(maxBytes, SampleBytes)] + "\n… [cut]" : text;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or XmlException or JsonException)
        {
            f.Notes.Add("The data was not read: " + ex.Message);
        }
    }

    private static string ReadText(string file, int max = int.MaxValue)
    {
        using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var r = new StreamReader(s, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        if (max == int.MaxValue) return r.ReadToEnd();
        var buf = new char[max];
        var n = r.ReadBlock(buf, 0, max);
        return new string(buf, 0, n);
    }

    private static void SqliteFacts(Facts f, byte[] h)
    {
        var page = (h[16] << 8) | h[17];
        var pageSize = page == 1 ? 65536 : page;
        var pages = (uint)((h[28] << 24) | (h[29] << 16) | (h[30] << 8) | h[31]);
        var encoding = ((h[56] << 24) | (h[57] << 16) | (h[58] << 8) | h[59]) switch { 1 => "UTF-8", 2 => "UTF-16 LE", 3 => "UTF-16 BE", _ => null };
        var version = (h[96] << 24) | (h[97] << 16) | (h[98] << 8) | h[99];
        f.Row("Format", "SQLite 3 database");
        f.Row("Page size", pageSize.ToString("N0", CultureInfo.CurrentCulture));
        f.Row("Pages", pages.ToString("N0", CultureInfo.CurrentCulture));
        f.Row("Text encoding", encoding);
        if (version > 0) f.Row("Written by SQLite", $"{version / 1_000_000}.{version / 1000 % 1000}.{version % 1000}");
        f.Row("Journal", h[18] == 2 ? "WAL" : "rollback");
        f.Text = null;
        f.Summary = "SQLite database · " + Size((long)pageSize * pages);
    }

    /// <summary>The delimiter that splits the first lines into the same number of fields most often (as lib/docView.ts).</summary>
    internal static char SniffDelimiter(string text, string ext)
    {
        if (ext.Equals("tsv", StringComparison.OrdinalIgnoreCase) || ext.Equals("tab", StringComparison.OrdinalIgnoreCase)) return '\t';
        var lines = text.Split('\n').Take(20).Where(l => l.Trim().Length > 0).ToList();
        var best = ',';
        var bestScore = -1;
        foreach (var d in new[] { ',', ';', '\t', '|' })
        {
            var counts = lines.Select(l => l.Count(c => c == d)).Where(c => c > 0).ToList();
            if (counts.Count == 0) continue;
            var score = counts.GroupBy(c => c).Max(g => g.Count()) * 10 + counts.Max();
            if (score > bestScore) { bestScore = score; best = d; }
        }
        return best;
    }

    /// <summary>RFC 4180 records: quotes, doubled quotes, CRLF/LF/CR.</summary>
    internal static IEnumerable<List<string>> CsvRecords(string text, char d)
    {
        var row = new List<string>();
        var cell = new StringBuilder();
        var quoted = false;
        var i = text.Length > 0 && text[0] == '\uFEFF' ? 1 : 0;
        for (; i < text.Length; i++)
        {
            var c = text[i];
            if (quoted)
            {
                if (c == '"') { if (i + 1 < text.Length && text[i + 1] == '"') { cell.Append('"'); i++; } else quoted = false; }
                else cell.Append(c);
            }
            else if (c == '"' && cell.Length == 0) quoted = true;
            else if (c == d) { row.Add(cell.ToString()); cell.Clear(); }
            else if (c is '\r' or '\n')
            {
                if (c == '\r' && i + 1 < text.Length && text[i + 1] == '\n') i++;
                row.Add(cell.ToString());
                cell.Clear();
                yield return row;
                row = [];
            }
            else cell.Append(c);
        }
        if (cell.Length > 0 || row.Count > 0) { row.Add(cell.ToString()); yield return row; }
    }

    private static readonly string[] DateFormats = ["yyyy-MM-dd", "yyyy-MM-ddTHH:mm:ss", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-ddTHH:mm:ssK", "dd.MM.yyyy", "MM/dd/yyyy", "dd/MM/yyyy"];

    internal static string CellType(string v)
    {
        v = v.Trim();
        if (v.Length == 0) return "";
        if (double.TryParse(v, NumberStyles.Float, CultureInfo.InvariantCulture, out _)) return "number";
        if (v.Equals("true", StringComparison.OrdinalIgnoreCase) || v.Equals("false", StringComparison.OrdinalIgnoreCase)) return "boolean";
        if (DateTime.TryParseExact(v, DateFormats, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out _) || DateTimeOffset.TryParse(v, CultureInfo.InvariantCulture, DateTimeStyles.None, out _) && v.Length >= 8 && v.Any(char.IsDigit) && v.Contains('-'))
            return "date";
        if (double.TryParse(v, NumberStyles.Float, CultureInfo.CurrentCulture, out _)) return "number";
        return "text";
    }

    private static void CsvFacts(Facts f, string text, string ext, bool complete, int maxBytes)
    {
        var d = SniffDelimiter(text, ext);
        f.Row("Delimiter", d switch { '\t' => "tab", ';' => "semicolon", '|' => "pipe", _ => "comma" });
        var records = 0L;
        List<string>? header = null;
        var types = new List<Dictionary<string, int>>();
        var empty = new List<int>();
        var examples = new List<string>();
        var odd = 0;
        foreach (var r in CsvRecords(text, d))
        {
            if (r.Count == 1 && r[0].Length == 0) continue;
            if (header is null)
            {
                header = r;
                for (var i = 0; i < r.Count; i++) { types.Add([]); empty.Add(0); examples.Add(""); }
                continue;
            }
            records++;
            if (r.Count != header.Count) odd++;
            if (records > 5000) continue;
            for (var i = 0; i < Math.Min(r.Count, header.Count); i++)
            {
                var t = CellType(r[i]);
                if (t.Length == 0) { empty[i]++; continue; }
                types[i][t] = types[i].GetValueOrDefault(t) + 1;
                if (examples[i].Length == 0) examples[i] = OneLine(r[i]);
            }
        }
        header ??= [];
        f.Row("Columns", header.Count.ToString(CultureInfo.CurrentCulture));
        f.Row(complete ? "Rows" : "Rows (in the first part read)", records.ToString("N0", CultureInfo.CurrentCulture));
        if (odd > 0) f.Row("Rows with another field count", odd.ToString("N0", CultureInfo.CurrentCulture));
        if (header.Count > 0)
        {
            var rows = new List<IReadOnlyList<string>> { new[] { "Column", "Type", "Empty", "Example" } };
            for (var i = 0; i < Math.Min(header.Count, 60); i++)
            {
                var type = types[i].Count == 0 ? "empty" : types[i].Count == 1 ? types[i].Keys.First() : "mixed: " + string.Join(", ", types[i].OrderByDescending(kv => kv.Value).Select(kv => kv.Key));
                rows.Add([header[i], type, empty[i].ToString(CultureInfo.CurrentCulture), examples[i]]);
            }
            f.Markdown.Append(MarkdownTable(rows));
        }
        f.Summary = $"{header.Count} columns, {records:N0} rows";
        // A sample: the header and the first 50 rows as they are.
        var lines = text.Split('\n').Take(51);
        var sample = string.Join("\n", lines).TrimEnd();
        var cap = Math.Min(maxBytes, SampleBytes);
        f.Text = sample.Length > cap ? sample[..cap] + "\n… [cut]" : sample;
    }

    private static void JsonFacts(Facts f, string text, bool complete)
    {
        if (!complete) { f.Notes.Add($"Over {Size(CountLimit)}: only its start was read."); return; }
        using var doc = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 64, AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip });
        var root = doc.RootElement;
        f.Row("Top level", root.ValueKind.ToString().ToLowerInvariant());
        if (root.ValueKind == JsonValueKind.Object)
        {
            var keys = root.EnumerateObject().Select(p => p.Name).ToList();
            f.Row("Keys", $"{keys.Count}: {string.Join(", ", keys.Take(30))}{(keys.Count > 30 ? ", …" : "")}");
            f.Summary = $"JSON object, {keys.Count} keys";
        }
        else if (root.ValueKind == JsonValueKind.Array)
        {
            var n = root.GetArrayLength();
            f.Row("Records", n.ToString("N0", CultureInfo.CurrentCulture));
            var objects = root.EnumerateArray().Take(100).Where(e => e.ValueKind == JsonValueKind.Object).ToList();
            if (objects.Count > 0)
            {
                var keys = objects.SelectMany(o => o.EnumerateObject().Select(p => p.Name)).Distinct().ToList();
                f.Row("Record keys", string.Join(", ", keys.Take(40)) + (keys.Count > 40 ? ", …" : ""));
            }
            f.Summary = $"JSON array, {n:N0} records";
        }
    }

    private static void JsonLinesFacts(Facts f, string text, bool complete)
    {
        var lines = text.Split('\n').Where(l => l.Trim().Length > 0).ToList();
        f.Row(complete ? "Records" : "Records (in the first part read)", lines.Count.ToString("N0", CultureInfo.CurrentCulture));
        var keys = new List<string>();
        foreach (var l in lines.Take(50))
        {
            try
            {
                using var d = JsonDocument.Parse(l);
                if (d.RootElement.ValueKind == JsonValueKind.Object) keys.AddRange(d.RootElement.EnumerateObject().Select(p => p.Name));
            }
            catch (JsonException) { }
        }
        var distinct = keys.Distinct().ToList();
        if (distinct.Count > 0) f.Row("Record keys", string.Join(", ", distinct.Take(40)));
        f.Summary = $"JSON lines, {lines.Count:N0} records";
    }

    private static void XmlFacts(Facts f, string file, bool complete)
    {
        using var s = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var r = XmlReader.Create(s, SafeXml);
        string? root = null, ns = null;
        long elements = 0;
        var children = new Dictionary<string, int>();
        try
        {
            while (r.Read())
            {
                if (r.NodeType != XmlNodeType.Element) continue;
                elements++;
                if (root is null) { root = r.Name; ns = r.NamespaceURI; }
                else if (r.Depth == 1 && children.Count < 50) children[r.Name] = children.GetValueOrDefault(r.Name) + 1;
                if (!complete && elements > 200_000) break;
            }
        }
        catch (XmlException ex) when (ex.Message.Contains("DTD", StringComparison.OrdinalIgnoreCase))
        {
            f.Notes.Add("It has a DTD, which is not processed: only its start is described.");
        }
        f.Row("Root element", root);
        f.Row("Namespace", ns);
        f.Row("Elements", elements.ToString("N0", CultureInfo.CurrentCulture));
        if (children.Count > 0) f.Row("Under the root", string.Join(", ", children.OrderByDescending(kv => kv.Value).Take(15).Select(kv => $"{kv.Key} ×{kv.Value}")));
        f.Summary = root is null ? "XML" : $"XML, <{root}>";
    }

    private static void YamlFacts(Facts f, string text)
    {
        var keys = Regex.Matches(text, @"^([A-Za-z0-9_""'][^:#\r\n]*):", RegexOptions.Multiline).Select(m => m.Groups[1].Value.Trim('"', '\'')).Distinct().ToList();
        var docs = Regex.Matches(text, @"^---\s*$", RegexOptions.Multiline).Count;
        if (keys.Count > 0) f.Row("Top-level keys", string.Join(", ", keys.Take(30)) + (keys.Count > 30 ? ", …" : ""));
        if (docs > 1) f.Row("Documents", docs.ToString(CultureInfo.CurrentCulture));
        f.Summary = $"YAML, {keys.Count} top-level keys";
    }

    // ---------------------------------------------------------------- log

    private static bool IsLog(FileInfo fi) =>
        fi.Extension.Equals(".log", StringComparison.OrdinalIgnoreCase)
        || Regex.IsMatch(fi.Name, @"\.log\.\d+$|\.log\.[\w-]+$", RegexOptions.IgnoreCase)
        || (fi.Directory?.Name is { } dir && (dir.Equals("logs", StringComparison.OrdinalIgnoreCase) || dir.Equals("log", StringComparison.OrdinalIgnoreCase)) && fi.Extension is ".txt" or "");

    private static readonly Regex Stamp = new(@"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}", RegexOptions.Compiled);
    private static readonly Regex Level = new(@"\b(FATAL|CRITICAL|ERROR|ERR|WARN|WARNING)\b|Exception\b", RegexOptions.Compiled);
    private static readonly Regex Variable = new(@"\d{4}-\d{2}-\d{2}[T ][\d:.,]+Z?|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|0x[0-9a-fA-F]+|\d+", RegexOptions.Compiled | RegexOptions.IgnoreCase);

    private static void LogFacts(Facts f, FileInfo fi, int maxBytes)
    {
        f.Describer = "log";
        long lines = 0, errors = 0, warnings = 0, fatal = 0, exceptions = 0;
        string? first = null, last = null;
        var distinct = new Dictionary<string, (int Count, string Example)>();
        var scanned = Math.Min(fi.Length, ScanLimit);
        using (var s = new FileStream(fi.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 1 << 16))
        using (var r = new StreamReader(s, Encoding.UTF8, true, 1 << 16))
        {
            string? line;
            while ((line = r.ReadLine()) is not null)
            {
                lines++;
                if (s.Position > ScanLimit) break;
                var st = Stamp.Match(line);
                if (st.Success) { first ??= st.Value; last = st.Value; }
                var m = Level.Match(line);
                if (!m.Success) continue;
                var level = m.Groups[1].Success ? m.Groups[1].Value : "Exception";
                switch (level)
                {
                    case "FATAL" or "CRITICAL": fatal++; break;
                    case "ERROR" or "ERR": errors++; break;
                    case "WARN" or "WARNING": warnings++; continue;
                    default: exceptions++; break;
                }
                var key = Variable.Replace(line.Length > 300 ? line[..300] : line, "#");
                if (distinct.TryGetValue(key, out var had)) distinct[key] = (had.Count + 1, had.Example);
                else if (distinct.Count < 5000) distinct[key] = (1, line.Length > 300 ? line[..300] + "…" : line);
            }
        }
        f.Row(scanned < fi.Length ? $"Lines (in the first {Size(ScanLimit)})" : "Lines", lines.ToString("N0", CultureInfo.CurrentCulture));
        if (first is not null) f.Row("First timestamp", first.Replace('T', ' '));
        if (last is not null && last != first) f.Row("Last timestamp", last.Replace('T', ' '));
        f.Row("Fatal", fatal > 0 ? fatal.ToString("N0", CultureInfo.CurrentCulture) : null);
        f.Row("Errors", errors.ToString("N0", CultureInfo.CurrentCulture));
        f.Row("Warnings", warnings.ToString("N0", CultureInfo.CurrentCulture));
        f.Row("Exceptions", exceptions > 0 ? exceptions.ToString("N0", CultureInfo.CurrentCulture) : null);
        f.Summary = Join("Log", $"{lines:N0} lines", errors + fatal > 0 ? $"{errors + fatal:N0} errors" : null);

        // The model gets the head, the tail and the distinct error lines.
        var headLen = maxBytes * 2 / 5;
        var tailLen = maxBytes * 3 / 10;
        var all = new StringBuilder();
        var whole = fi.Length <= headLen + tailLen ? ReadText(fi.FullName) : null;
        if (whole is not null) all.Append(whole.TrimEnd());
        else
        {
            all.Append(ReadText(fi.FullName, headLen).TrimEnd()).Append("\n\n… [middle left out] …\n\n");
            using var s = new FileStream(fi.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            s.Seek(-Math.Min(tailLen, s.Length), SeekOrigin.End);
            using var r = new StreamReader(s, Encoding.UTF8);
            var tail = r.ReadToEnd();
            var nl = tail.IndexOf('\n');
            all.Append((nl >= 0 ? tail[(nl + 1)..] : tail).TrimEnd());
        }
        if (distinct.Count > 0)
        {
            all.Append("\n\n## Distinct error lines (count, example)\n\n");
            foreach (var (_, v) in distinct.OrderByDescending(kv => kv.Value.Count).Take(50)) all.Append(v.Count).Append("× ").Append(v.Example).Append('\n');
        }
        var text = all.ToString();
        f.Text = text.Length > maxBytes ? text[..maxBytes] : text;
    }

    // ---------------------------------------------------------------- code

    private static readonly string[] ProjectMarkers = [".git", "package.json", "Cargo.toml", "pyproject.toml", "go.mod", "setup.py", "pom.xml", "build.gradle"];
    private static readonly string[] ProjectPatterns = ["*.sln", "*.slnx", "*.csproj", "*.fsproj", "*.vbproj", "*.psd1"];

    /// <summary>The nearest folder above the file holding a project marker (.git, a solution, package.json…), else its own folder.</summary>
    internal static string ProjectRoot(string file)
    {
        var start = Path.GetDirectoryName(file)!;
        for (var d = new DirectoryInfo(start); d is not null; d = d.Parent)
        {
            try
            {
                if (ProjectMarkers.Any(m => File.Exists(Path.Combine(d.FullName, m)) || Directory.Exists(Path.Combine(d.FullName, m)))) return d.FullName;
                if (ProjectPatterns.Any(p => d.EnumerateFiles(p).Any(x => !string.Equals(x.FullName, file, StringComparison.OrdinalIgnoreCase)))) return d.FullName;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { break; }
        }
        return start;
    }

    private static readonly string[] ScriptExt = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".d.ts", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];

    /// <summary>The imports of a source file that resolve to files of its project: relative imports, dot-sourced scripts, local modules.</summary>
    internal static List<string> LocalImports(string file, string text, string root)
    {
        var dir = Path.GetDirectoryName(file)!;
        var ext = Path.GetExtension(file).TrimStart('.').ToLowerInvariant();
        var found = new List<string>();
        void Try(string baseDir, string spec, string[] suffixes)
        {
            if (found.Count >= 30) return;
            foreach (var sfx in suffixes)
            {
                string full;
                try { full = Path.GetFullPath(Path.Combine(baseDir, (spec + sfx).Replace('/', '\\'))); }
                catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException) { return; }
                if (!full.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) return;
                if (File.Exists(full))
                {
                    if (!found.Contains(full, StringComparer.OrdinalIgnoreCase) && !string.Equals(full, file, StringComparison.OrdinalIgnoreCase)) found.Add(full);
                    return;
                }
            }
        }
        switch (ext)
        {
            case "ts" or "tsx" or "mts" or "cts" or "js" or "jsx" or "mjs" or "cjs" or "vue" or "svelte":
                foreach (Match m in Regex.Matches(text, @"(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)['""](\.{1,2}/[^'""]+)['""]"))
                {
                    var spec = m.Groups[1].Value;
                    // "./x.js" in TypeScript sources names x.ts.
                    Try(dir, spec, ScriptExt);
                    if (spec.EndsWith(".js", StringComparison.Ordinal)) Try(dir, spec[..^3], [".ts", ".tsx"]);
                }
                break;
            case "py" or "pyw":
                foreach (Match m in Regex.Matches(text, @"^\s*from\s+(\.+)([\w.]*)\s+import\s+([\w, ]+)", RegexOptions.Multiline))
                {
                    var up = m.Groups[1].Value.Length - 1;
                    var baseDir = dir;
                    for (var i = 0; i < up; i++) baseDir = Path.GetDirectoryName(baseDir) ?? baseDir;
                    var module = m.Groups[2].Value.Replace('.', '/');
                    if (module.Length > 0) Try(baseDir, module, [".py", "/__init__.py"]);
                    else foreach (var name in m.Groups[3].Value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)) Try(baseDir, name, [".py", "/__init__.py"]);
                }
                foreach (Match m in Regex.Matches(text, @"^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))", RegexOptions.Multiline))
                {
                    var module = (m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value).Replace('.', '/');
                    Try(root, module, [".py", "/__init__.py"]);
                    Try(dir, module, [".py", "/__init__.py"]);
                }
                break;
            case "ps1" or "psm1" or "psd1":
                foreach (Match m in Regex.Matches(text, @"^\s*(?:\.\s+|Import-Module\s+(?:-Name\s+)?|using\s+module\s+)['""]?((?:\$PSScriptRoot[\\/]|\.{1,2}[\\/])[^'""\s;]+)", RegexOptions.Multiline | RegexOptions.IgnoreCase))
                {
                    var spec = Regex.Replace(m.Groups[1].Value, @"^\$PSScriptRoot[\\/]", "", RegexOptions.IgnoreCase);
                    Try(dir, spec, ["", ".ps1", ".psm1", ".psd1"]);
                }
                foreach (Match m in Regex.Matches(text, @"(?:RootModule|NestedModules|ScriptsToProcess)\s*=\s*@?\(?\s*['""]([^'""]+)['""]", RegexOptions.IgnoreCase)) Try(dir, m.Groups[1].Value, [""]);
                break;
            case "c" or "h" or "cpp" or "cc" or "cxx" or "hpp" or "hh" or "m" or "mm":
                foreach (Match m in Regex.Matches(text, @"^\s*#\s*(?:include|import)\s*""([^""]+)""", RegexOptions.Multiline)) Try(dir, m.Groups[1].Value, [""]);
                break;
            case "rs":
                foreach (Match m in Regex.Matches(text, @"^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;", RegexOptions.Multiline))
                {
                    var own = Path.GetFileNameWithoutExtension(file) is "mod" or "lib" or "main" ? dir : Path.Combine(dir, Path.GetFileNameWithoutExtension(file));
                    Try(own, m.Groups[1].Value, [".rs", "/mod.rs"]);
                }
                break;
            case "go" or "rb" or "php" or "lua":
                foreach (Match m in Regex.Matches(text, @"(?:require_relative|require|include|include_once|require_once|dofile)\s*\(?\s*['""](\.{0,2}/?[^'""]+)['""]")) Try(dir, m.Groups[1].Value, ["", ".rb", ".php", ".lua"]);
                break;
        }
        return found;
    }

    private static void CodeFacts(Facts f, string file, string? text, bool onDisk)
    {
        f.Describer = "code";
        // A copy of a zip entry or a cloud file has no project around it.
        if (!onDisk) return;
        var root = ProjectRoot(file);
        f.Project = root;
        f.Row("Project folder", root);
        if (text is null) return;
        var imports = LocalImports(file, text, root);
        f.Imports.AddRange(imports);
        if (imports.Count > 0)
        {
            f.Row("Local imports", imports.Count.ToString(CultureInfo.CurrentCulture));
            f.Markdown.Append("Imports resolved to files of the project:\n\n")
                .Append(string.Join("\n", imports.Select(i => "- `" + Path.GetRelativePath(root, i).Replace('`', '\'') + "`"))).Append('\n');
        }
    }
}
