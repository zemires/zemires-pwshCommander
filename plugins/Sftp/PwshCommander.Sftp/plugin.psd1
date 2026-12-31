# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

@{
    Name          = 'Sftp'
    Version       = '1.0.0'
    Description   = 'Remote folders over SSH as the SFTP: drive (hosts from ~/.ssh/config and your own), signed in with your SSH agent, keys or a password. Read-only for now.'
    Author        = 'zemires'
    ApiVersion    = '1.2'
    EntryScript   = 'Sftp.ps1'
    Modules       = @('PwshCommander.Sftp.dll')
}
