# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Containers: Docker or Podman as the drive Container:\ (docs/plugins.md, "Shipped: Containers"). Script only,
# shipped and on by default; it registers nothing unless docker or podman is on PATH (Reload plugins after
# installing one). $env:PWSHCMD_CONTAINER_CLI picks one: docker, podman, or the full path of either.
#
#   Container:\Containers\<name>            F8 rm, Shift+F6 rename, F3 inspect, F4 logs, Shift+F4 shell
#   Container:\Images\<repo…>\<tag>         F8 rmi, F3 inspect; a repository's / are folders: ghcr.io\org\app\1.2
#   Container:\Images\(untagged)\@<id>      images without a name; @<id> is an image without a tag
#   Container:\Volumes\<name>, \Networks\<name>   F8 rm, F3 inspect
#
# Item menu: Start, Stop, Restart, Remove (force), Logs, Shell on containers; Pull again on images.
# Commands (palette, anywhere in the drive): "Pull image…" and "Prune…", dialogs that type the docker command.
# Listing and F3 run the CLI in the background with a timeout; everything else is typed in the terminal.

# ---------------------------------------------------------------- the CLI

# The container CLI: Name (docker | podman), Path, Title; $null when none is found.
function Get-ContainerCli {
    $names = if ($env:PWSHCMD_CONTAINER_CLI) { @($env:PWSHCMD_CONTAINER_CLI) } else { 'docker', 'podman' }
    foreach ($n in $names) {
        $cmd = Get-Command $n -CommandType Application -ErrorAction Ignore | Select-Object -First 1
        if (-not $cmd) { continue }
        $flavour = if ([IO.Path]::GetFileNameWithoutExtension($cmd.Source) -match 'podman') { 'podman' } else { 'docker' }
        return [pscustomobject]@{ Name = $flavour; Path = $cmd.Source; Title = $(if ($flavour -eq 'podman') { 'Podman' } else { 'Docker' }) }
    }
}

# The CLI as a typed command starts it: its name when that finds the same program, else & '<path>'.
function Get-ContainerCommandName {
    $cli = Get-ContainerCli
    if (-not $cli) { throw 'Neither docker nor podman was found on PATH.' }
    $byName = Get-Command $cli.Name -CommandType Application -ErrorAction Ignore | Select-Object -First 1
    if ($byName -and $byName.Source -eq $cli.Path) { $cli.Name } else { '& ' + [PwshCommander.Bridge.Engine]::Quote($cli.Path) }
}

# The message for a failed CLI call: a stopped engine says how to start it, else the CLI's first line.
function Get-ContainerError($Cli, [string]$Text) {
    if ($Text -match 'Cannot connect to the Docker daemon|error during connect|docker daemon is not running|dockerDesktopLinuxEngine') {
        return 'Docker is not running: start Docker Desktop (or the Docker service), then Ctrl+R.'
    }
    if ($Text -match 'unable to connect to Podman|podman machine start|Cannot connect to Podman') {
        return 'Podman is not running: run podman machine start, then Ctrl+R.'
    }
    $line = $Text -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1
    if (-not $line) { return "$($Cli.Name) failed." }
    $line.Trim() -replace '^(Error|error)(:| response from daemon:)\s*', ''
}

# Runs the CLI hidden and returns its output (listing, inspect, remove, rename). It is stopped after the
# timeout (default 15 s, $env:PWSHCMD_CONTAINER_TIMEOUT), so a hanging engine never hangs a panel.
function Invoke-ContainerCli {
    param([Parameter(Mandatory)][string[]]$Arguments, [int]$TimeoutSec = 0)
    $cli = Get-ContainerCli
    if (-not $cli) { throw 'Neither docker nor podman was found on PATH.' }
    if ($TimeoutSec -le 0) { $TimeoutSec = if ($env:PWSHCMD_CONTAINER_TIMEOUT) { [int]$env:PWSHCMD_CONTAINER_TIMEOUT } else { 15 } }
    $psi = [System.Diagnostics.ProcessStartInfo]::new($cli.Path)
    foreach ($a in $Arguments) { $psi.ArgumentList.Add($a) }
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::Start($psi)
    try {
        $out = $p.StandardOutput.ReadToEndAsync()
        $err = $p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit($TimeoutSec * 1000)) {
            try { $p.Kill($true) } catch { }
            throw "$($cli.Name) $(($Arguments | Select-Object -First 2) -join ' ') did not answer within $TimeoutSec s: is the engine running?"
        }
        $p.WaitForExit()
        if ($p.ExitCode -ne 0) { throw (Get-ContainerError $cli $err.GetAwaiter().GetResult()) }
        $out.GetAwaiter().GetResult()
    } finally { $p.Dispose() }
}

# ---------------------------------------------------------------- docker and podman output, as one shape

# Objects from --format json: docker writes one per line, podman one array.
function ConvertFrom-ContainerJson([string]$Text) {
    $t = "$Text".Trim()
    if (-not $t) { return }
    if ($t.StartsWith('[')) { ConvertFrom-Json -InputObject $t | ForEach-Object { $_ } }
    else { foreach ($line in $t -split "`r?`n") { if ($line.Trim()) { ConvertFrom-Json -InputObject $line } } }
}

# A date as UTC: docker's "2024-01-15 10:20:30 +0100 CET", Unix seconds (podman), ISO text or a DateTime.
function ConvertFrom-ContainerDate($Value) {
    if ($null -eq $Value -or "$Value" -eq '') { return $null }
    if ($Value -is [datetime]) { return $Value.ToUniversalTime() }
    if ($Value -is [datetimeoffset]) { return $Value.UtcDateTime }
    if ($Value -is [long] -or $Value -is [int] -or $Value -is [double] -or $Value -is [decimal]) {
        # 0 or less: podman's "never" (zero time).
        if ($Value -le 0) { return $null }
        try { return [DateTimeOffset]::FromUnixTimeSeconds([long]$Value).UtcDateTime } catch { return $null }
    }
    $s = "$Value".Trim()
    if ($s -match '^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? ([+-]\d{2})(\d{2})') {
        return [DateTimeOffset]::Parse("$($Matches[1])T$($Matches[2])$($Matches[3]):$($Matches[4])", [cultureinfo]::InvariantCulture).UtcDateTime
    }
    $d = [DateTimeOffset]::MinValue
    if ([DateTimeOffset]::TryParse($s, [cultureinfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal, [ref]$d)) { return $d.UtcDateTime }
    $null
}

# Bytes from a number (podman) or docker's text: 187MB, 1.2GB, 12.5kB, 0B (SI units; KiB… binary).
function ConvertFrom-ContainerSize($Value) {
    if ($null -eq $Value -or "$Value" -eq '') { return $null }
    if ($Value -is [long] -or $Value -is [int] -or $Value -is [double] -or $Value -is [decimal]) { return [long]$Value }
    if ("$Value".Trim() -notmatch '^([\d.]+)\s*([kKMGTP]?)(i?)B$') { return $null }
    $exp = ' KMGTP'.IndexOf($Matches[2].ToUpperInvariant())
    if ($exp -lt 0) { $exp = 0 }
    $base = if ($Matches[3]) { 1024 } else { 1000 }
    [long]([double]::Parse($Matches[1], [cultureinfo]::InvariantCulture) * [math]::Pow($base, $exp))
}

function Get-ContainerShortId($Id) {
    $s = "$Id" -replace '^sha256:', ''
    if ($s.Length -gt 12) { $s.Substring(0, 12) } else { $s }
}

# A property by any of its names (docker and podman differ in case and naming).
function Get-ContainerField($Object, [string[]]$Names) {
    foreach ($n in $Names) {
        $p = $Object.PSObject.Properties[$n]
        if ($p -and $null -ne $p.Value -and "$($p.Value)" -ne '') { return $p.Value }
    }
}

# The ports as docker prints them: 0.0.0.0:8080->80/tcp; podman gives objects.
function ConvertFrom-ContainerPorts($Value) {
    if ($null -eq $Value) { return '' }
    if ($Value -is [string]) { return $Value }
    (@($Value) | ForEach-Object {
        $hostIp = Get-ContainerField $_ 'host_ip', 'HostIp'
        $hostPort = Get-ContainerField $_ 'host_port', 'HostPort'
        $port = Get-ContainerField $_ 'container_port', 'ContainerPort'
        $proto = Get-ContainerField $_ 'protocol', 'Protocol'
        $from = if ($hostPort) { "$(if ($hostIp) { "${hostIp}:" })$hostPort->" } else { '' }
        "$from$port$(if ($proto) { "/$proto" })"
    }) -join ', '
}

# One record of a kind, the same for both engines. Podman images with several tags give one record per tag.
function ConvertTo-ContainerRecord([string]$Kind, $Object) {
    switch ($Kind) {
        'containers' {
            $names = Get-ContainerField $Object 'Names', 'Name'
            $name = (@($names)[0] -split ',')[0].TrimStart('/')
            # podman: Created in Unix seconds, CreatedAt as "3 hours ago"; docker: CreatedAt as a date.
            $created = $Object.PSObject.Properties['Created']
            $created = if ($created -and $null -ne $created.Value -and $created.Value -isnot [string]) { $created.Value } else { Get-ContainerField $Object 'CreatedAt', 'Created' }
            [pscustomobject]@{
                Name    = $name
                Id      = Get-ContainerShortId (Get-ContainerField $Object 'ID', 'Id')
                Image   = "$(Get-ContainerField $Object 'Image')"
                State   = "$(Get-ContainerField $Object 'State')".ToLowerInvariant()
                Status  = "$(Get-ContainerField $Object 'Status')"
                Ports   = ConvertFrom-ContainerPorts (Get-ContainerField $Object 'Ports')
                Created = ConvertFrom-ContainerDate $created
            }
        }
        'images' {
            $id = Get-ContainerShortId (Get-ContainerField $Object 'ID', 'Id')
            $size = ConvertFrom-ContainerSize (Get-ContainerField $Object 'Size', 'VirtualSize')
            $created = ConvertFrom-ContainerDate (Get-ContainerField $Object 'CreatedAt', 'Created')
            $tags = [System.Collections.Generic.List[object]]::new()
            if ($Object.PSObject.Properties['RepoTags']) {
                # podman: docker.io/library/nginx:latest, … (none: a dangling image)
                foreach ($rt in @($Object.RepoTags)) {
                    if (-not $rt) { continue }
                    $i = $rt.LastIndexOf(':')
                    if ($i -gt $rt.LastIndexOf('/')) { $tags.Add(@{ Repo = $rt.Substring(0, $i); Tag = $rt.Substring($i + 1) }) }
                    else { $tags.Add(@{ Repo = $rt; Tag = '<none>' }) }
                }
            } else {
                $tags.Add(@{ Repo = "$(Get-ContainerField $Object 'Repository')"; Tag = "$(Get-ContainerField $Object 'Tag')" })
            }
            if (-not $tags.Count) { $tags.Add(@{ Repo = '<none>'; Tag = '<none>' }) }
            foreach ($t in $tags) {
                [pscustomobject]@{ Repository = $t.Repo; Tag = $t.Tag; Id = $id; Size = $size; Created = $created }
            }
        }
        'volumes' {
            [pscustomobject]@{
                Name       = "$(Get-ContainerField $Object 'Name')"
                Driver     = "$(Get-ContainerField $Object 'Driver')"
                Scope      = "$(Get-ContainerField $Object 'Scope')"
                Mountpoint = "$(Get-ContainerField $Object 'Mountpoint')"
                Created    = ConvertFrom-ContainerDate (Get-ContainerField $Object 'CreatedAt', 'Created')
            }
        }
        'networks' {
            [pscustomobject]@{
                Name    = "$(Get-ContainerField $Object 'Name')"
                Id      = Get-ContainerShortId (Get-ContainerField $Object 'ID', 'Id')
                Driver  = "$(Get-ContainerField $Object 'Driver')"
                Scope   = "$(Get-ContainerField $Object 'Scope')"
                Created = ConvertFrom-ContainerDate (Get-ContainerField $Object 'CreatedAt', 'Created')
            }
        }
    }
}

# The records of a kind. Kept for 2 s in this runspace: one listing asks for its folder several times.
$script:ContainerCache = @{}
function Clear-ContainerCache { $script:ContainerCache = @{} }
function Get-ContainerData([ValidateSet('containers', 'images', 'volumes', 'networks')][string]$Kind) {
    $c = $script:ContainerCache[$Kind]
    if ($c -and ([datetime]::UtcNow - $c.At).TotalSeconds -lt 2) { return $c.Items }
    $argv = switch ($Kind) {
        'containers' { 'ps', '-a', '--format', 'json' }
        'images' { 'images', '--format', 'json' }
        'volumes' { 'volume', 'ls', '--format', 'json' }
        'networks' { 'network', 'ls', '--format', 'json' }
    }
    $items = @(ConvertFrom-ContainerJson (Invoke-ContainerCli $argv) | ForEach-Object { ConvertTo-ContainerRecord $Kind $_ })
    $script:ContainerCache[$Kind] = @{ At = [datetime]::UtcNow; Items = $items }
    $items
}

# ---------------------------------------------------------------- paths and items

$script:ContainerFolders = [ordered]@{
    Containers = 'containers'
    Images     = 'images'
    Volumes    = 'volumes'
    Networks   = 'networks'
}
# Images without a repository; @<id> names an image by its id (no tag).
$script:ContainerUntagged = '(untagged)'

# What a path names: Kind (container, image, volume, network, folder), Ref (what the CLI takes) and Untagged
# (an image by id). Takes Container:\…, a provider path or a drive-relative path, without calling the CLI.
function ConvertTo-ContainerTarget([string[]]$Path) {
    foreach ($p in $Path) {
        if (-not $p) { continue }
        $rel = $p -replace '^(?:.*::)?Container(?::\\?|\\|:$)', ''
        $segs = @($rel -split '[\\/]' | Where-Object { $_ })
        $t = [pscustomobject]@{ Path = $p; Kind = 'folder'; Ref = ''; Untagged = $false }
        if ($segs.Count -ge 2) {
            switch ($segs[0]) {
                'Containers' { if ($segs.Count -eq 2) { $t.Kind = 'container'; $t.Ref = $segs[1] } }
                'Volumes' { if ($segs.Count -eq 2) { $t.Kind = 'volume'; $t.Ref = $segs[1] } }
                'Networks' { if ($segs.Count -eq 2) { $t.Kind = 'network'; $t.Ref = $segs[1] } }
                'Images' {
                    $leaf = $segs[-1]
                    if ($leaf.StartsWith('@')) { $t.Kind = 'image'; $t.Ref = $leaf.Substring(1); $t.Untagged = $true }
                    elseif ($segs.Count -ge 3) { $t.Kind = 'image'; $t.Ref = ($segs[1..($segs.Count - 2)] -join '/') + ':' + $leaf }
                }
            }
        }
        $t
    }
}

# An item for the panels: Name and IsContainer, Length and LastWriteTime when known, the rest the plugin's own.
function New-ContainerItem([string]$Type, [string]$Name, [bool]$Folder, [System.Collections.IDictionary]$Fields, $Length, $Time) {
    $h = [ordered]@{ PSTypeName = "Containers.$Type"; Name = $Name; IsContainer = $Folder }
    if ($null -ne $Length) { $h.Length = [long]$Length }
    if ($null -ne $Time) { $h.LastWriteTime = [datetime]$Time }
    if ($Fields) { foreach ($k in $Fields.Keys) { $h[$k] = $Fields[$k] } }
    [pscustomobject]$h
}

# Each image's place under Images: its repository's parts as folders, then its tag (or @<id>).
function Get-ContainerImageEntry {
    foreach ($i in Get-ContainerData images) {
        $noRepo = -not $i.Repository -or $i.Repository -eq '<none>'
        $noTag = -not $i.Tag -or $i.Tag -eq '<none>'
        $segs = if ($noRepo) { @($script:ContainerUntagged, "@$($i.Id)") }
                elseif ($noTag) { @($i.Repository -split '/') + "@$($i.Id)" }
                else { @($i.Repository -split '/') + $i.Tag }
        [pscustomobject]@{ Segments = $segs; Image = $i }
    }
}

# The children of Images\<Folder…>: folders first, then the images. A tag named like a sub-repository's folder
# is left out (names in a folder must be unique).
function Get-ContainerImageLevel([string[]]$Folder) {
    $Folder = @($Folder)
    $folders = [ordered]@{}
    $leaves = [ordered]@{}
    foreach ($e in Get-ContainerImageEntry) {
        $s = $e.Segments
        if ($s.Count -le $Folder.Count) { continue }
        $match = $true
        for ($k = 0; $k -lt $Folder.Count; $k++) { if ($s[$k] -ne $Folder[$k]) { $match = $false; break } }
        if (-not $match) { continue }
        $name = $s[$Folder.Count]
        if ($s.Count -eq $Folder.Count + 1) { if (-not $leaves.Contains($name)) { $leaves[$name] = $e.Image } }
        elseif (-not $folders.Contains($name)) { $folders[$name] = $true }
    }
    foreach ($f in $folders.Keys) { New-ContainerItem Folder $f $true $null $null $null }
    foreach ($n in $leaves.Keys) {
        if ($folders.Contains($n)) { continue }
        $i = $leaves[$n]
        $ref = if ($n.StartsWith('@')) { $i.Id } else { "$($i.Repository):$($i.Tag)" }
        New-ContainerItem Image $n $false ([ordered]@{ Ref = $ref; Repository = $i.Repository; Tag = $i.Tag; Id = $i.Id }) $i.Size $i.Created
    }
}

# The items of a folder of the drive ('' = the root).
function Get-ContainerChildItem([string]$Path) {
    $segs = @($Path -split '\\' | Where-Object { $_ })
    if ($segs.Count -eq 0) {
        foreach ($k in $script:ContainerFolders.Keys) { New-ContainerItem Folder $k $true ([ordered]@{ Description = $script:ContainerFolders[$k] }) $null $null }
        return
    }
    switch ($segs[0]) {
        'Containers' {
            if ($segs.Count -gt 1) { return }
            foreach ($c in Get-ContainerData containers) {
                New-ContainerItem Container $c.Name $false ([ordered]@{ Ref = $c.Name; State = $c.State; Status = $c.Status; Image = $c.Image; Ports = $c.Ports; Id = $c.Id }) $null $c.Created
            }
        }
        'Images' { Get-ContainerImageLevel @($segs | Select-Object -Skip 1) }
        'Volumes' {
            if ($segs.Count -gt 1) { return }
            foreach ($v in Get-ContainerData volumes) {
                New-ContainerItem Volume $v.Name $false ([ordered]@{ Ref = $v.Name; Driver = $v.Driver; Scope = $v.Scope; Mountpoint = $v.Mountpoint }) $null $v.Created
            }
        }
        'Networks' {
            if ($segs.Count -gt 1) { return }
            foreach ($n in Get-ContainerData networks) {
                New-ContainerItem Network $n.Name $false ([ordered]@{ Ref = $n.Name; Driver = $n.Driver; Scope = $n.Scope; Id = $n.Id }) $null $n.Created
            }
        }
    }
}

# ---------------------------------------------------------------- what the keys and menu entries type

# start, stop, restart, kill, pause, unpause, rm-force (containers) or pull (tagged images) on the selected items.
# Shows the command line, then runs it in the terminal, where its output and questions appear.
function Invoke-ContainerAction {
    param(
        [Parameter(Mandatory, Position = 0)][ValidateSet('start', 'stop', 'restart', 'kill', 'pause', 'unpause', 'rm-force', 'pull')][string]$Action,
        [Parameter(Position = 1)][string[]]$Path
    )
    $cli = Get-ContainerCli
    if (-not $cli) { throw 'Neither docker nor podman was found on PATH.' }
    $targets = @(ConvertTo-ContainerTarget $Path)
    $refs = if ($Action -eq 'pull') { @($targets | Where-Object { $_.Kind -eq 'image' -and -not $_.Untagged } | ForEach-Object Ref) }
            else { @($targets | Where-Object Kind -eq 'container' | ForEach-Object Ref) }
    if (-not $refs) { Write-Warning "Nothing to $($Action): select $(if ($Action -eq 'pull') { 'image tags' } else { 'containers' })."; return }
    $lines = [System.Collections.Generic.List[string[]]]::new()
    switch ($Action) {
        'pull' { foreach ($r in $refs) { $lines.Add([string[]]@('pull', $r)) } }
        'rm-force' { $lines.Add([string[]](@('rm', '-f') + $refs)) }
        default { $lines.Add([string[]](@($Action) + $refs)) }
    }
    foreach ($argv in $lines) {
        Write-Host "$($cli.Name) $($argv -join ' ')" -ForegroundColor DarkGray
        & $cli.Path @argv
    }
    Clear-ContainerCache
}

# The selected containers' names; at most 5, since each opens a terminal tab.
function Get-ContainerTabTarget([string[]]$Path) {
    $names = @(ConvertTo-ContainerTarget $Path | Where-Object Kind -eq 'container' | ForEach-Object Ref)
    if (-not $names) { throw 'Select containers.' }
    if ($names.Count -gt 5) { throw "$($names.Count) containers are selected: select at most 5 (each opens a tab)." }
    $names
}

# Follows the containers' logs, each in a terminal tab of its own.
function Open-ContainerLog([string[]]$Path) {
    $exe = Get-ContainerCommandName
    foreach ($n in Get-ContainerTabTarget $Path) {
        New-PcSession -Command "$exe logs -f --tail 200 $([PwshCommander.Bridge.Engine]::Quote($n))" -Title "logs $n"
    }
}

# A shell in each container (bash when it has one, else sh), each in a terminal tab of its own.
function Open-ContainerShell([string[]]$Path) {
    $exe = Get-ContainerCommandName
    foreach ($n in Get-ContainerTabTarget $Path) {
        New-PcSession -Command "$exe exec -it $([PwshCommander.Bridge.Engine]::Quote($n)) sh -c 'command -v bash >/dev/null && exec bash || exec sh'" -Title "sh $n"
    }
}

# The command text of the dialogs (they run in the listing pool, so they call these functions).
function Get-ContainerPullCommand([string]$Image) {
    $i = "$Image".Trim()
    if (-not $i) { throw 'Give an image, for example nginx:latest.' }
    if ($i -notmatch '^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$') { throw "'$i' is not an image reference." }
    "$(Get-ContainerCommandName) pull $([PwshCommander.Bridge.Engine]::Quote($i))"
}

$script:ContainerPruneKinds = [ordered]@{
    'Stopped containers'          = 'container prune'
    'Dangling images'             = 'image prune'
    'Unused images'               = 'image prune -a'
    'Unused volumes'              = 'volume prune'
    'Unused networks'             = 'network prune'
    'Everything unused (system)'  = 'system prune'
}
# Without -f: the CLI asks in the terminal before it deletes anything.
function Get-ContainerPruneCommand([string]$What, [bool]$Volumes) {
    $sub = $script:ContainerPruneKinds[$What]
    if (-not $sub) { throw "Unknown choice '$What'." }
    if ($Volumes -and $sub -eq 'system prune') { $sub += ' --volumes' }
    "$(Get-ContainerCommandName) $sub"
}

function Show-ContainerPull {
    Show-PcDialog -Title "Pull image ($((Get-ContainerCli).Title))" -OkLabel 'Pull' -Items @() -Fields @(
        @{ Name = 'Image'; Label = '&Image (name[:tag])' }
    ) -Command { param($Values) Get-ContainerPullCommand $Values.Image }
}

function Show-ContainerPrune {
    Show-PcDialog -Title "Prune ($((Get-ContainerCli).Title))" -OkLabel 'Prune' -Items @() -Fields @(
        @{ Name = 'What'; Label = '&Remove'; Type = 'Choice'; Options = [string[]]$script:ContainerPruneKinds.Keys }
        @{ Name = 'Volumes'; Label = 'Include &volumes (system only)'; Type = 'Bool' }
    ) -Command { param($Values) Get-ContainerPruneCommand $Values.What $Values.Volumes }
}

# ---------------------------------------------------------------- the drive, keys, menu

$script:ContainerCliFound = Get-ContainerCli
# The table views, once per runspace. Update-FormatData reads every file appended before, so a removed plugin's
# file would fail it: the views are cosmetic, so that is not an error of this plugin.
if ($script:ContainerCliFound -and -not (Get-FormatData Containers.Container -ErrorAction Ignore)) {
    # The loader reports every error a statement adds to $Error: this one is handled, so its record goes.
    try { Update-FormatData -AppendPath (Join-Path $PcPlugin.Dir 'Containers.format.ps1xml') -ErrorAction Stop } catch { if ($Error.Count) { $Error.RemoveAt(0) } }
}

if ($script:ContainerCliFound) {
    Register-PcDrive Container -Description "$($script:ContainerCliFound.Title) containers" -Icon package -Refresh 5s -List {
        param($Path)
        Get-ContainerChildItem $Path
    } -Remove {
        param($Path)
        $t = ConvertTo-ContainerTarget $Path
        $argv = switch ($t.Kind) {
            'container' { 'rm', $t.Ref }
            'image' { 'rmi', $t.Ref }
            'volume' { 'volume', 'rm', $t.Ref }
            'network' { 'network', 'rm', $t.Ref }
            default { throw "Container:\$Path cannot be removed: select containers, image tags, volumes or networks." }
        }
        Invoke-ContainerCli $argv -TimeoutSec 120 | Out-Null
        Clear-ContainerCache
    } -Rename {
        param($Path, $NewName)
        $t = ConvertTo-ContainerTarget $Path
        if ($t.Kind -ne 'container') { throw 'Only containers can be renamed.' }
        Invoke-ContainerCli 'rename', $t.Ref, $NewName | Out-Null
        Clear-ContainerCache
    } -Read {
        param($Path)
        $t = ConvertTo-ContainerTarget $Path
        # A folder gives nothing: the viewer shows its properties.
        if ($t.Kind -eq 'folder') { return }
        @{ Text = "$(Invoke-ContainerCli $t.Kind, 'inspect', $t.Ref -TimeoutSec 30)".Trim(); Language = 'json' }
    }

    $containers = 'Container:\Containers'
    $images = 'Container:\Images'
    Add-PcCommand container-start -Title 'Start containers' -Path $containers { Invoke-ContainerAction start $selPaths }
    Add-PcCommand container-stop -Title 'Stop containers' -Path $containers { Invoke-ContainerAction stop $selPaths }
    Add-PcCommand container-restart -Title 'Restart containers' -Path $containers { Invoke-ContainerAction restart $selPaths }
    Add-PcCommand container-remove-force -Title 'Remove containers (force)' -Path $containers { Invoke-ContainerAction rm-force $selPaths }
    Add-PcCommand container-logs -Title 'Follow container logs in a new tab' -Path $containers { Open-ContainerLog $selPaths }
    Add-PcCommand container-shell -Title 'Open a shell in the container (new tab)' -Path $containers { Open-ContainerShell $selPaths }
    Add-PcCommand container-pull-again -Title 'Pull images again' -Path $images { Invoke-ContainerAction pull $selPaths }
    Add-PcCommand container-pull -Title 'Pull image…' -Path 'Container:\' { Show-ContainerPull }
    Add-PcCommand container-prune -Title 'Prune…' -Path 'Container:\' { Show-ContainerPrune }

    Set-PcKey F4 container-logs -Path $containers -Title 'Logs'
    Set-PcKey Shift+F4 container-shell -Path $containers -Title 'Shell'

    Add-PcMenuItem 'Start' container-start -File -Path $containers
    Add-PcMenuItem 'Stop' container-stop -File -Path $containers
    Add-PcMenuItem 'Restart' container-restart -File -Path $containers
    Add-PcMenuItem 'Logs' container-logs -File -Path $containers
    Add-PcMenuItem 'Shell' container-shell -File -Path $containers
    Add-PcMenuItem 'Remove (force)' container-remove-force -File -Path $containers
    Add-PcMenuItem 'Pull again' container-pull-again -File -Path $images

    # Extra columns of the normal view; they read the listed items, so they cost no CLI call.
    Register-PcColumn State -Provider PcScript -Path $containers -Value { param($Item) $Item.State } -Width 10
    Register-PcColumn Image -Provider PcScript -Path $containers -Value { param($Item) $Item.Image } -Width 28
    Register-PcColumn Id -Provider PcScript -Path $images -Value { param($Item) $Item.Id } -Width 12

    # Colours by state (API 1.7): running green, paused or restarting orange, stopped ones dim.
    Register-PcColor ContainerState -Provider PcScript -Path $containers -Item {
        param($Item)
        switch ($Item.State) {
            'running' { 'green' }
            { $_ -in 'paused', 'restarting' } { 'orange' }
            { $_ -in 'exited', 'dead', 'created' } { @{ Dim = $true } }
        }
    }

    Add-PcHotlistItem Containers 'Container:\' -Icon package
}
