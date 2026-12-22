# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

# Functions the UI's generated commands use, loaded into the user's session (init.ps1) and into the
# administrator helper (Invoke-PcAdmin), so a command retried as administrator runs the same way.

function global:Remove-ItemToRecycleBin {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory, ValueFromPipeline, ValueFromPipelineByPropertyName)][Alias('FullName', 'PSPath')][string[]]$LiteralPath)
    begin { Add-Type -AssemblyName Microsoft.VisualBasic }
    process {
        foreach ($p in $LiteralPath) {
            $full = Convert-Path -LiteralPath $p
            if (-not $PSCmdlet.ShouldProcess($full, 'Move to Recycle Bin')) { continue }
            if (Test-Path -LiteralPath $full -PathType Container) {
                [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($full, 'OnlyErrorDialogs', 'SendToRecycleBin')
            } else {
                [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($full, 'OnlyErrorDialogs', 'SendToRecycleBin')
            }
        }
    }
}
