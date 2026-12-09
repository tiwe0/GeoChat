use super::manifest::{validate_bank_slug, validate_release_id};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(super) const DEFAULT_MANIFEST_URL: &str =
    "https://assets.chat-with-geogebra.com/problem-bank/v1/manifest.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopProblemBankCacheState {
    pub(crate) status: String,
    pub(crate) configured: bool,
    pub(crate) manifest_url: Option<String>,
    pub(crate) active_release_id: Option<String>,
    pub(crate) available_release_id: Option<String>,
    pub(crate) active_channel: Option<String>,
    pub(crate) available_channel: Option<String>,
    pub(crate) update_available: bool,
    pub(crate) checked_at: Option<String>,
    pub(crate) activated_at: Option<String>,
    pub(crate) cached_bytes: u64,
    pub(crate) cache_directory: String,
    pub(crate) error: Option<String>,
    pub(crate) error_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopProblemBankDownloadState {
    pub(crate) bank_slug: String,
    pub(crate) release_id: String,
    pub(crate) status: String,
    pub(crate) phase: String,
    pub(crate) completed_items: u64,
    pub(crate) total_items: u64,
    pub(crate) downloaded_bytes: u64,
    pub(crate) total_bytes: u64,
    pub(crate) updated_at: String,
    pub(crate) error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ActiveRelease {
    pub(super) release_id: String,
    pub(super) channel: String,
    pub(super) activated_at: String,
}

pub(super) fn clear_cache_root(
    root: &Path,
    manifest_url: Option<String>,
) -> Result<DesktopProblemBankCacheState, String> {
    for path in [
        root.join("releases"),
        root.join("staging"),
        root.join("downloads"),
        root.join("active.json"),
        root.join("state.json"),
    ] {
        if path.is_dir() {
            fs::remove_dir_all(&path).map_err(|error| {
                format!(
                    "Failed to clear problem bank cache {}: {error}",
                    path.display()
                )
            })?;
        } else if path.is_file() {
            fs::remove_file(&path).map_err(|error| {
                format!(
                    "Failed to clear problem bank cache {}: {error}",
                    path.display()
                )
            })?;
        }
    }
    fs::create_dir_all(root.join("releases"))
        .and_then(|_| fs::create_dir_all(root.join("staging")))
        .and_then(|_| fs::create_dir_all(root.join("downloads")))
        .map_err(|error| format!("Failed to recreate problem bank cache: {error}"))?;
    let state = initial_state(manifest_url, root);
    persist_state(root, &state)?;
    Ok(state)
}

pub(super) fn initial_state(
    manifest_url: Option<String>,
    root: &Path,
) -> DesktopProblemBankCacheState {
    DesktopProblemBankCacheState {
        status: if manifest_url.is_some() {
            "idle"
        } else {
            "disabled"
        }
        .to_string(),
        configured: manifest_url.is_some(),
        manifest_url,
        active_release_id: None,
        available_release_id: None,
        active_channel: None,
        available_channel: None,
        update_available: false,
        checked_at: None,
        activated_at: None,
        cached_bytes: 0,
        cache_directory: root.to_string_lossy().into_owned(),
        error: None,
        error_code: None,
    }
}

pub(super) fn configured_manifest_url() -> Option<String> {
    configured_manifest_url_for(
        cfg!(debug_assertions),
        std::env::var("GEOCHAT_PROBLEM_BANK_ENABLED")
            .ok()
            .as_deref(),
        std::env::var("GEOCHAT_PROBLEM_BANK_MANIFEST_URL")
            .ok()
            .as_deref(),
    )
}

pub(super) fn configured_manifest_url_for(
    debug_assertions: bool,
    enabled_env: Option<&str>,
    manifest_url_env: Option<&str>,
) -> Option<String> {
    if enabled_env.is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no"
        )
    }) {
        return None;
    }
    if debug_assertions {
        if let Some(configured) = manifest_url_env
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            return Some(configured.to_string());
        }
    }
    Some(DEFAULT_MANIFEST_URL.to_string())
}

pub(super) fn quarantine_corrupt_metadata(path: &Path, label: &str, reason: &str) {
    let Some(parent) = path.parent() else {
        return;
    };
    let file_name = path.file_name().unwrap_or_default().to_string_lossy();
    let quarantined = parent.join(format!("{file_name}.corrupt-{}", Uuid::new_v4()));
    match fs::rename(path, &quarantined) {
        Ok(()) => {
            log::warn!(
                target: "geochat::problem_bank",
                "Quarantined corrupt {label} {} to {}: {reason}",
                path.display(),
                quarantined.display()
            );
        }
        Err(rename_error) => {
            log::warn!(
                target: "geochat::problem_bank",
                "Failed to quarantine corrupt {label} {} ({reason}): {rename_error}; removing file",
                path.display()
            );
            let _ = fs::remove_file(path);
        }
    }
}

pub(super) fn load_state_or_quarantine(root: &Path) -> Option<DesktopProblemBankCacheState> {
    let path = root.join("state.json");
    let bytes = fs::read(&path).ok()?;
    match serde_json::from_slice(&bytes) {
        Ok(state) => Some(state),
        Err(error) => {
            quarantine_corrupt_metadata(&path, "problem bank cache state", &error.to_string());
            None
        }
    }
}

pub(super) fn persist_state(
    root: &Path,
    state: &DesktopProblemBankCacheState,
) -> Result<(), String> {
    atomic_write_json(&root.join("state.json"), state)
}

pub(super) fn load_download_states_or_quarantine(
    root: &Path,
) -> Result<HashMap<String, DesktopProblemBankDownloadState>, String> {
    let directory = root.join("downloads");
    let mut states = HashMap::new();
    for entry in fs::read_dir(&directory)
        .map_err(|error| format!("Failed to read problem bank download states: {error}"))?
    {
        let entry = entry
            .map_err(|error| format!("Failed to read problem bank download state: {error}"))?;
        let path: PathBuf = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("json") {
            continue;
        }
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) => {
                quarantine_corrupt_metadata(
                    &path,
                    "problem bank download state",
                    &error.to_string(),
                );
                continue;
            }
        };
        let state: DesktopProblemBankDownloadState = match serde_json::from_slice(&bytes) {
            Ok(state) => state,
            Err(error) => {
                quarantine_corrupt_metadata(
                    &path,
                    "problem bank download state",
                    &error.to_string(),
                );
                continue;
            }
        };
        if let Err(error) = validate_bank_slug(&state.bank_slug) {
            quarantine_corrupt_metadata(&path, "problem bank download state", &error);
            continue;
        }
        states.insert(state.bank_slug.clone(), state);
    }
    Ok(states)
}

pub(super) fn persist_download_state(
    root: &Path,
    state: &DesktopProblemBankDownloadState,
) -> Result<(), String> {
    validate_bank_slug(&state.bank_slug)?;
    atomic_write_json(
        &root
            .join("downloads")
            .join(format!("{}.json", state.bank_slug)),
        state,
    )
}

pub(super) fn load_active_release(root: &Path) -> Result<Option<ActiveRelease>, String> {
    let path = root.join("active.json");
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&path)
        .map_err(|error| format!("Failed to read active problem bank release: {error}"))?;
    let active: ActiveRelease = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Failed to parse active problem bank release: {error}"))?;
    validate_release_id(&active.release_id)?;
    Ok(Some(active))
}

pub(super) fn load_active_release_or_quarantine(root: &Path) -> Option<ActiveRelease> {
    let path = root.join("active.json");
    if !path.is_file() {
        return None;
    }
    match load_active_release(root) {
        Ok(active) => active,
        Err(error) => {
            quarantine_corrupt_metadata(&path, "active problem bank release", &error);
            None
        }
    }
}

pub(super) fn atomic_write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("Failed to serialize problem bank cache state: {error}"))?;
    atomic_write_bytes(path, &bytes)
}

pub(super) fn atomic_write_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "Problem bank cache path has no parent directory.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Failed to create problem bank cache directory: {error}"))?;
    let temp = parent.join(format!(
        ".{}-{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        Uuid::new_v4()
    ));
    write_synced(&temp, bytes)?;
    replace_file(&temp, path)
}

pub(super) fn write_synced(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::File::create(path)
        .map_err(|error| format!("Failed to create {}: {error}", path.display()))?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("Failed to write {}: {error}", path.display()))
}

#[cfg(not(target_os = "windows"))]
pub(super) fn replace_file(temp: &Path, destination: &Path) -> Result<(), String> {
    fs::rename(temp, destination).map_err(|error| {
        format!(
            "Failed to atomically replace {}: {error}",
            destination.display()
        )
    })
}

#[cfg(target_os = "windows")]
pub(super) fn replace_file(temp: &Path, destination: &Path) -> Result<(), String> {
    let backup = destination.with_extension(format!("previous-{}", Uuid::new_v4()));
    let had_destination = destination.exists();
    if had_destination {
        fs::rename(destination, &backup)
            .map_err(|error| format!("Failed to stage previous cache pointer: {error}"))?;
    }
    if let Err(error) = fs::rename(temp, destination) {
        if had_destination {
            let _ = fs::rename(&backup, destination);
        }
        return Err(format!("Failed to replace cache pointer: {error}"));
    }
    if had_destination {
        let _ = fs::remove_file(backup);
    }
    Ok(())
}

pub(super) fn directory_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                directory_size(&path)
            } else {
                entry.metadata().map(|metadata| metadata.len()).unwrap_or(0)
            }
        })
        .sum()
}

pub(super) fn error_code(error: &str) -> &'static str {
    for code in [
        "network_unavailable",
        "manifest_invalid",
        "schema_unsupported",
        "integrity_error",
        "permission_denied",
    ] {
        if error.starts_with(code) {
            return code;
        }
    }
    "unknown"
}
