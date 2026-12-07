//! The unlocked vault, handed to features that store their own objects in it.
//!
//! Workspace file sync rides on the same S3 connection, vault key, and unlock
//! state the user already configured for configuration sync, so it needs no
//! second password or secret store. This module is the only place that reaches
//! into the configuration sync internals for that; everything else uses the
//! returned value.

use anyhow::{anyhow, Result};

use super::{engine, transport::S3Transport, VaultKey};
use crate::state::AppState;

/// An unlocked vault: where to write, with what key, and under whose identity.
pub(crate) struct VaultAccess {
    pub transport: S3Transport,
    pub key: VaultKey,
    pub vault_id: String,
    pub device_id: String,
}

/// Resolve the configured vault, or say precisely what is missing.
pub(crate) fn vault_access(state: &AppState) -> Result<VaultAccess> {
    let config = engine::load_config(state)?
        .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: S3 sync is not configured"))?;
    let key = engine::local_vault_key(state, &config)?
        .ok_or_else(|| anyhow!("CONFIG_SYNC_LOCKED: the vault is locked; unlock it first"))?;
    let transport = engine::configured_transport(state, &config)?;
    Ok(VaultAccess {
        transport,
        key,
        vault_id: config.vault_id.clone(),
        device_id: config.device_id.clone(),
    })
}
