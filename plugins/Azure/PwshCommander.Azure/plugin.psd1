# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

@{
    Name          = 'Azure'
    Version       = '1.0.0'
    Description   = 'Azure Blob Storage as the Az: drive (tenants, subscriptions, storage accounts, containers), signed in with Connect-AzAccount or az login.'
    Author        = 'zemires'
    ApiVersion    = '1.2'
    EntryScript   = 'Azure.ps1'
    Modules       = @('PwshCommander.Azure.dll')
}
