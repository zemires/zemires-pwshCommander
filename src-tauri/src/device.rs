// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
// Copyright (c) zemires GmbH, CH-Baden

//! Company-device hint (#58): is this Windows joined to an Active Directory domain or to Microsoft Entra ID? Read
//! locally from netapi32, nothing is sent anywhere. The page asks a user in Personal mode once per join (store
//! `initLicence`), remembering the answer by `key` in config.json (`companyDevice`).

use serde::Serialize;
use windows::Win32::NetworkManagement::NetManagement::{
    DSREG_DEVICE_JOIN, NETSETUP_JOIN_STATUS, NetApiBufferFree, NetFreeAadJoinInformation, NetGetAadJoinInformation,
    NetGetJoinInformation, NetSetupDomainName,
};
use windows::core::{PCWSTR, PWSTR};

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceJoin {
    /// `entra` (Microsoft Entra ID joined) or `domain` (Active Directory).
    pub kind: &'static str,
    /// The tenant's display name or the domain's name, shown in the question.
    pub name: String,
    /// What the answer is remembered by: `entra:<tenant id>` or `domain:<name>`, lower case.
    pub key: String,
}

fn text(p: PWSTR) -> String {
    if p.is_null() { String::new() } else { unsafe { p.to_string() }.unwrap_or_default() }
}

/// Entra ID join of the device (not a work account merely added to a personal device: that is a workplace join).
fn entra() -> Option<DeviceJoin> {
    let info = unsafe { NetGetAadJoinInformation(PCWSTR::null()) }.ok()?;
    if info.is_null() {
        return None;
    }
    let i = unsafe { &*info };
    let join = (i.joinType == DSREG_DEVICE_JOIN).then(|| {
        let tenant = text(i.pszTenantId);
        let display = text(i.pszTenantDisplayName);
        let name = if display.is_empty() { text(i.pszIdpDomain) } else { display };
        DeviceJoin { kind: "entra", key: format!("entra:{}", if tenant.is_empty() { &name } else { &tenant }).to_lowercase(), name }
    });
    unsafe { NetFreeAadJoinInformation(Some(info)) };
    join
}

/// Active Directory domain membership (a workgroup is none).
fn domain() -> Option<DeviceJoin> {
    let mut name = PWSTR::null();
    let mut status = NETSETUP_JOIN_STATUS(0);
    if unsafe { NetGetJoinInformation(PCWSTR::null(), &mut name, &mut status) } != 0 {
        return None;
    }
    let n = text(name);
    if !name.is_null() {
        unsafe { NetApiBufferFree(Some(name.0 as *const _)) };
    }
    (status == NetSetupDomainName && !n.is_empty()).then(|| DeviceJoin { kind: "domain", key: format!("domain:{n}").to_lowercase(), name: n })
}

/// The device's join, Entra ID first (a hybrid-joined device is both); None on a personal device.
pub fn join() -> Option<DeviceJoin> {
    #[cfg(debug_assertions)]
    if let Some(j) = test_join(std::env::var("PWSHCMD_TEST_DEVICE_JOIN").ok().as_deref()) {
        return Some(j);
    }
    entra().or_else(domain)
}

/// Debug builds only (`pnpm dev`): `PWSHCMD_TEST_DEVICE_JOIN=entra:<name>` or `domain:<name>` pretends a join, so
/// the question can be tried on a personal device.
#[cfg(debug_assertions)]
fn test_join(v: Option<&str>) -> Option<DeviceJoin> {
    let (kind, name) = v?.split_once(':')?;
    let kind = match kind {
        "entra" => "entra",
        "domain" => "domain",
        _ => return None,
    };
    Some(DeviceJoin { kind, name: name.to_string(), key: format!("{kind}:{name}").to_lowercase() })
}

/// Off the main thread: netapi32 may ask a service.
#[tauri::command]
pub async fn device_join() -> Option<DeviceJoin> {
    tauri::async_runtime::spawn_blocking(join).await.ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(debug_assertions)]
    #[test]
    fn test_join_parses_the_override() {
        assert_eq!(test_join(Some("entra:Contoso")).map(|j| j.key), Some("entra:contoso".into()));
        assert_eq!(test_join(Some("domain:CORP")).map(|j| (j.kind, j.name)), Some(("domain", "CORP".into())));
        assert!(test_join(Some("workgroup:x")).is_none() && test_join(Some("entra")).is_none() && test_join(None).is_none());
    }

    #[test]
    fn join_reads_without_failing() {
        // The machine running the tests may or may not be joined; either way the answer is well formed.
        if let Some(j) = join() {
            assert!(j.kind == "entra" || j.kind == "domain");
            assert!(j.key.starts_with(j.kind) && j.key == j.key.to_lowercase());
        }
    }
}
