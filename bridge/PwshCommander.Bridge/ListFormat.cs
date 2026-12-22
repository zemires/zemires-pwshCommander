// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

using System.Globalization;
using System.Management.Automation;

namespace PwshCommander.Bridge;

/// <summary>
/// The panels' "PowerShell format" view: the items as Format-Table shows them. The table view comes from the
/// format data of the items' type (Get-FormatData), its cells are evaluated per item (properties and the
/// definition's scriptblocks, with $_ set), and the text goes to the panel as one string per column.
/// Types without a table view fall back to their default display properties, else their first properties.
/// </summary>
internal static class ListFormat
{
    /// <summary>Run in the background lane on the listed items. Views are cached per type name and runspace.</summary>
    internal const string Script = """
        param($items)
        function Get-PcTableView($o) {
            if ($null -eq $global:__pcViews) { $global:__pcViews = @{} }
            foreach ($tn in $o.pstypenames) {
                if (-not $global:__pcViews.ContainsKey($tn)) {
                    $view = $null
                    foreach ($fd in @(Get-FormatData -TypeName $tn -PowerShellVersion $PSVersionTable.PSVersion -ErrorAction Ignore)) {
                        $view = $fd.FormatViewDefinition | Where-Object { $_.Control -is [System.Management.Automation.TableControl] } | Select-Object -First 1
                        if ($view) { break }
                    }
                    $global:__pcViews[$tn] = $view
                }
                if ($global:__pcViews[$tn]) { return $global:__pcViews[$tn] }
            }
        }
        function ConvertTo-PcCell($v) {
            if ($v -is [System.Collections.ObjectModel.Collection[psobject]]) { $v = if ($v.Count -eq 1) { $v[0] } elseif ($v.Count -eq 0) { $null } else { @($v) } }
            if ($null -eq $v) { return '' }
            if ($v -is [psobject]) { $v = $v.psobject.BaseObject }
            if ($v -is [string]) { $s = $v }
            elseif ($v -is [System.Collections.IEnumerable] -and $v -isnot [System.Collections.IDictionary]) { $s = '{' + ((@($v) | ForEach-Object { "$_" }) -join ', ') + '}' }
            else { $s = $v.ToString() }
            # One line per row: multi-line text (the registry's Format-List of values) joins with "; ".
            if ($s.IndexOf("`n") -lt 0) { return $s.Trim() }
            (($s -split '\r?\n' | ForEach-Object { ($_.Trim() -replace '\s+:\s', ': ') } | Where-Object { $_ }) -join '; ')
        }

        $first = $items | ForEach-Object { Get-PcTableView $_ } | Select-Object -First 1
        $columns = [System.Collections.Generic.List[object]]::new()
        $cells = [System.Collections.Generic.List[object]]::new()
        if ($first) {
            $c = $first.Control
            $rows = @($c.Rows)
            $default = @($rows | Where-Object { -not $_.SelectedBy -or -not $_.SelectedBy.TypeNames }) + $rows | Select-Object -First 1
            $i = 0
            foreach ($h in $c.Headers) {
                $e = $default.Columns[$i].DisplayEntry
                $label = if ($h.Label) { $h.Label } elseif ($e.ValueType -eq 'Property') { $e.Value } else { '' }
                $columns.Add([pscustomobject]@{ label = $label; width = $h.Width; align = "$($h.Alignment)" })
                $i++
            }
            # Rows chosen by type (EntrySelectedBy); scriptblocks compiled once.
            $selected = @($rows | Where-Object { $_.SelectedBy -and $_.SelectedBy.TypeNames })
            $labels = @($columns | ForEach-Object { $_.label })
            $sbs = @{}
            foreach ($it in $items) {
                $row = $default
                foreach ($r in $selected) {
                    if ($r.SelectedBy.TypeNames | Where-Object { $it.pstypenames -contains $_ }) { $row = $r; break }
                }
                $k = 0
                $line = foreach ($col in $row.Columns) {
                    $e = $col.DisplayEntry
                    $v = try {
                        if ($e.ValueType -eq 'ScriptBlock') {
                            $sb = $sbs[$e.Value]
                            if (-not $sb) { $sb = $sbs[$e.Value] = [scriptblock]::Create($e.Value) }
                            $sb.InvokeWithContext($null, [psvariable[]]@([psvariable]::new('_', $it)))
                        } else { $it.($e.Value) }
                    } catch { $null }
                    # An item of another type (a zip entry among files in Show-PcList): its property named like the column.
                    if (($null -eq $v -or ($v -is [System.Collections.ICollection] -and $v.Count -eq 0)) -and $labels[$k]) {
                        $p = $it.psobject.Properties[$labels[$k]]
                        if ($p) { $v = $p.Value }
                    }
                    $k++
                    if ($col.FormatString -and $null -ne $v) { try { $v = $col.FormatString -f $v } catch { } }
                    if ($v -is [string] -and $v.IndexOf("`n") -lt 0) { $v } else { ConvertTo-PcCell $v }
                }
                $cells.Add([string[]]@($line))
            }
        } elseif ($items.Count) {
            # No table view: the default display properties, else the first few properties.
            $o = $items[0]
            $names = @($o.PSStandardMembers.DefaultDisplayPropertySet.ReferencedPropertyNames)
            if (-not $names) { $names = @($o.psobject.Properties.Name | Where-Object { $_ -notmatch '^PS(Path|ParentPath|ChildName|Drive|Provider|IsContainer)$' } | Select-Object -First 5) }
            foreach ($n in $names) { $columns.Add([pscustomobject]@{ label = $n; width = 0; align = '' }) }
            foreach ($it in $items) { $cells.Add([string[]]@(foreach ($n in $names) { ConvertTo-PcCell $it.$n })) }
        }
        [pscustomobject]@{ View = [string]$first.Name; Type = [string]$items[0].pstypenames[0]; Columns = $columns; Cells = $cells }
        """;

    /// <summary>Columns for the app; cells go onto the entries (Entry.f), in the same order as the items.</summary>
    internal static object Columns(PSObject result, List<Entry> entries)
    {
        var cols = new List<Column>();
        foreach (var o in Enumerate(result.Properties["Columns"].Value))
        {
            var c = (PSObject)o;
            cols.Add(new Column(
                c.Properties["label"].Value?.ToString() ?? "",
                Convert.ToInt32(c.Properties["width"].Value ?? 0, CultureInfo.InvariantCulture),
                (c.Properties["align"].Value?.ToString() ?? "").ToLowerInvariant()));
        }
        // $PSStyle decorates some values for the terminal (NameString colours file names by $PSStyle.FileInfo, which
        // is one object per process, so the user's changes apply here too): f is the plain text (sorting, widths,
        // alignment), fa keeps the SGR sequences of the cells that have any, which the panel draws (#197). Other
        // escapes (OSC 8 links, cursor moves) go from both.
        var raw = Enumerate(result.Properties["Cells"].Value)
            .Select(o => (o is PSObject p ? p.BaseObject : o) as string[])
            .ToList();
        var cells = raw.Select(r => r?.Select(StripAnsi).ToArray()).ToList();
        for (var i = 0; i < entries.Count && i < cells.Count; i++)
        {
            var styled = raw[i] is { } r && r.Any(x => x?.IndexOf('\x1b') >= 0) ? r.Select(KeepSgr).ToArray() : null;
            if (styled is not null && styled.All(x => x.Length == 0)) styled = null;
            entries[i] = entries[i] with { f = cells[i], fa = styled };
        }

        // Format-Table aligns undefined columns by value: numbers right, the rest left.
        for (var k = 0; k < cols.Count; k++)
        {
            if (cols[k].align is "left" or "right" or "center") continue;
            var any = false;
            var numeric = true;
            foreach (var row in cells)
            {
                var s = row is not null && k < row.Length ? row[k] : "";
                if (s.Length == 0) continue;
                any = true;
                if (!double.TryParse(s, NumberStyles.Any, CultureInfo.CurrentCulture, out _)) { numeric = false; break; }
            }
            cols[k] = cols[k] with { align = any && numeric ? "right" : "left" };
        }

        // Format-Table -AutoSize: a column without a width (the default display properties all are) gets its
        // longest text, its label included, so a short date does not take as much room as a commit message. The
        // last one keeps 0 and takes what is left (layout.formatColumns), as does any column still at 0.
        for (var k = 0; k < cols.Count - 1; k++)
        {
            if (cols[k].width > 0) continue;
            var longest = cols[k].label.Length;
            var n = 0;
            foreach (var row in cells)
            {
                if (++n > AutoSizeRows) break;
                if (row is not null && k < row.Length && row[k].Length > longest) longest = row[k].Length;
            }
            cols[k] = cols[k] with { width = Math.Clamp(longest, 1, AutoSizeMax) };
        }
        return new
        {
            view = result.Properties["View"].Value?.ToString() ?? "",
            type = result.Properties["Type"].Value?.ToString() ?? "",
            columns = cols,
        };
    }

    /// <summary>Rows read to size a column, and its widest size in characters.</summary>
    private const int AutoSizeRows = 1000;
    private const int AutoSizeMax = 40;

    private static readonly System.Text.RegularExpressions.Regex Ansi =
        new(@"\x1b(\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\))", System.Text.RegularExpressions.RegexOptions.Compiled);

    internal static string StripAnsi(string? s) => string.IsNullOrEmpty(s) || s.IndexOf('\x1b') < 0 ? s ?? "" : Ansi.Replace(s, "");

    /// <summary>
    /// A cell with its SGR sequences (ESC [ … m) and no other escape; '' when it has none, so plain cells cost
    /// nothing on the wire.
    /// </summary>
    internal static string KeepSgr(string? s)
    {
        if (string.IsNullOrEmpty(s) || s.IndexOf('\x1b') < 0) return "";
        var kept = Ansi.Replace(s, m => m.Value.EndsWith('m') && m.Value.StartsWith("\x1b[", StringComparison.Ordinal) ? m.Value : "");
        return kept.IndexOf('\x1b') < 0 ? "" : kept;
    }

    private static IEnumerable<object> Enumerate(object? v)
    {
        if (v is PSObject p) v = p.BaseObject;
        if (v is System.Collections.IEnumerable e and not string)
            foreach (var o in e) if (o is not null) yield return o;
    }

    private sealed record Column(string label, int width, string align);
}
