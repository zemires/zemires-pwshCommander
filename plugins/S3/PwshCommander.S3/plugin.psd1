# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
# Copyright (c) zemires GmbH, CH-Baden

@{
    Name          = 'S3'
    Version       = '1.0.0'
    Description   = 'Amazon S3 and S3-compatible storage as the S3: drive (profiles from ~/.aws, buckets, folders), signed in with your AWS profiles, aws login or aws sso login.'
    Author        = 'zemires'
    ApiVersion    = '1.2'
    EntryScript   = 'S3.ps1'
    Modules       = @('PwshCommander.S3.dll')
}
