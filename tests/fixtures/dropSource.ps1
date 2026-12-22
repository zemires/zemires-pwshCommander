# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# A fake drag source with virtual files (DropSource.cs) in a process of its own, as classic Outlook would be.
# The first stdin line holds the items as JSON: [{ name, text?, medium? }] (no text: a folder). Prints
# "OBJREF <base64>" (the data object marshaled for another process), then answers stdin lines: "calls" prints the
# FileContents requests as JSON, anything else (or end of input) ends it.
Add-Type -Path (Join-Path $PSScriptRoot 'DropSource.cs')
$list = foreach ($i in ([Console]::In.ReadLine() | ConvertFrom-Json)) {
    $item = [PcTestDropSource+Item]::new()
    $item.Name = $i.name
    if ($null -ne $i.text) { $item.Data = [Text.Encoding]::UTF8.GetBytes([string]$i.text) }
    $item.Medium = if ($i.medium) { $i.medium } else { 'stream' }
    $item
}
[Console]::Out.WriteLine('OBJREF ' + [PcTestDropSource]::Serve([PcTestDropSource+Item[]]@($list)))
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ($line -ne 'calls') { break }
    $calls = [PcTestDropSource]::Current.Calls
    [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @($calls)))
    [Console]::Out.Flush()
}
