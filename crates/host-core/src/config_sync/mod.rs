mod crypto;
pub(crate) mod domains;
pub(crate) mod engine;
pub(crate) mod merge;
mod transport;

pub(crate) use crypto::{
    create_vault, decrypt_object, encrypt_object, object_id, rewrap_vault, unlock_vault,
    vault_key_b64, vault_key_from_b64, VaultHeader, VaultKey,
};
pub(crate) use transport::{remote_error_is_offline, S3Config, S3Transport, WriteCompat};

/// The in-process S3 subset the transport tests serve, exposed so other test
/// modules can exercise real HTTP without a bucket or credentials.
#[cfg(test)]
pub(crate) use transport::tests::fixture;

mod access;

pub(crate) use access::{vault_access, VaultAccess};

/// RFC3339 timestamp for a record written now.
pub(crate) fn now_ts() -> String {
    crate::db::ms_to_ts(crate::db::now_ms())
}
