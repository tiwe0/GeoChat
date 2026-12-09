mod catalog;
mod downloader;
mod manifest;
mod state;

pub(crate) use catalog::{DesktopProblemBankCatalog, DesktopProblemBankPage, DesktopProblemDetail};
pub(crate) use state::{DesktopProblemBankCacheState, DesktopProblemBankDownloadState};

use crate::{now_iso, DesktopState};
use catalog::{
    install_checked_release, load_active_catalog, load_problem_bank_page, load_problem_detail,
    PageLoadContext,
};
use downloader::{check_remote_release, download_problem_bank_files, fetch_core_artifacts};
use manifest::{validate_bank_slug, CheckedRelease};
use state::{
    clear_cache_root, configured_manifest_url, directory_size, error_code, initial_state,
    load_active_release, load_active_release_or_quarantine, load_download_states_or_quarantine,
    load_state_or_quarantine, persist_download_state, persist_state,
};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Emitter, Manager};

const STATE_EVENT: &str = "desktop:problem-bank-cache-state";
const DOWNLOAD_STATE_EVENT: &str = "desktop:problem-bank-download-state";

pub(crate) struct ProblemBankCacheRuntime {
    root: PathBuf,
    manifest_url: Option<String>,
    operation_in_progress: bool,
    active_loads: usize,
    active_downloads: HashSet<String>,
    downloads: HashMap<String, DesktopProblemBankDownloadState>,
    pub(crate) state: DesktopProblemBankCacheState,
}

enum OperationStart {
    Started { root: PathBuf, manifest_url: String },
    InProgress(Box<DesktopProblemBankCacheState>),
}

enum DownloadStart {
    Started(PageLoadContext),
    Existing(DesktopProblemBankDownloadState),
}

impl ProblemBankCacheRuntime {
    pub(crate) fn new(root: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(root.join("releases"))
            .and_then(|_| fs::create_dir_all(root.join("staging")))
            .and_then(|_| fs::create_dir_all(root.join("downloads")))
            .map_err(|error| format!("Failed to initialize problem bank cache: {error}"))?;
        let manifest_url = configured_manifest_url();
        let active = load_active_release_or_quarantine(&root);
        let mut state = load_state_or_quarantine(&root)
            .unwrap_or_else(|| initial_state(manifest_url.clone(), &root));
        state.configured = manifest_url.is_some();
        state.manifest_url = manifest_url.clone();
        state.cache_directory = root.to_string_lossy().into_owned();
        if let Some(active) = active {
            state.active_release_id = Some(active.release_id);
            state.active_channel = Some(active.channel);
            state.activated_at = Some(active.activated_at);
            state.cached_bytes = directory_size(&root.join("releases"));
            if matches!(state.status.as_str(), "checking" | "syncing" | "error") {
                state.status = "ready".to_string();
                state.error = None;
                state.error_code = None;
            }
        } else {
            if state.active_release_id.is_some() {
                state = initial_state(manifest_url.clone(), &root);
            } else if state.configured && matches!(state.status.as_str(), "checking" | "syncing") {
                state.status = "idle".to_string();
            }
        }
        let mut downloads = load_download_states_or_quarantine(&root)?;
        for download in downloads.values_mut() {
            if download.status == "downloading" {
                download.status = "paused".to_string();
                download.updated_at = now_iso();
                persist_download_state(&root, download)?;
            }
        }
        Ok(Self {
            root,
            manifest_url,
            operation_in_progress: false,
            active_loads: 0,
            active_downloads: HashSet::new(),
            downloads,
            state,
        })
    }
}

pub(crate) fn cache_state(state: &DesktopState) -> Result<DesktopProblemBankCacheState, String> {
    state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())
        .map(|runtime| runtime.state.clone())
}

pub(crate) fn catalog(state: &DesktopState) -> Result<Option<DesktopProblemBankCatalog>, String> {
    let runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    load_active_catalog(&runtime.root, runtime.manifest_url.as_deref())
}

pub(crate) fn download_states(
    state: &DesktopState,
) -> Result<Vec<DesktopProblemBankDownloadState>, String> {
    let runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    let mut states = runtime.downloads.values().cloned().collect::<Vec<_>>();
    states.sort_by(|left, right| left.bank_slug.cmp(&right.bank_slug));
    Ok(states)
}

pub(crate) fn cache_directory(state: &DesktopState) -> Result<PathBuf, String> {
    state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())
        .map(|runtime| runtime.root.clone())
}

pub(crate) async fn clear_cache(app: AppHandle) -> Result<DesktopProblemBankCacheState, String> {
    tauri::async_runtime::spawn_blocking(move || clear_cache_blocking(&app))
        .await
        .map_err(|error| format!("unknown: problem-bank clear cache task failed: {error}"))?
}

fn clear_cache_blocking(app: &AppHandle) -> Result<DesktopProblemBankCacheState, String> {
    let state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    if runtime.operation_in_progress || runtime.active_loads > 0 {
        return Err(
            "Problem bank cache is busy. Try again after the current operation finishes."
                .to_string(),
        );
    }
    let next = clear_cache_root(&runtime.root, runtime.manifest_url.clone())?;
    runtime.state = next.clone();
    runtime.downloads.clear();
    runtime.active_downloads.clear();
    drop(runtime);
    if let Err(error) = emit_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit cleared cache state: {error}");
    }
    Ok(next)
}

pub(crate) async fn load_page(
    app: AppHandle,
    bank_slug: String,
    cursor: Option<String>,
) -> Result<DesktopProblemBankPage, String> {
    let context = begin_cache_read(&app)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        load_problem_bank_page(&context, &bank_slug, cursor.as_deref())
    })
    .await;
    finish_cache_read(&app);
    let result =
        result.map_err(|error| format!("unknown: problem-bank page task failed: {error}"))?;
    if result.is_ok() {
        refresh_lazy_cache_state(&app);
    }
    result
}

pub(crate) async fn load_detail(
    app: AppHandle,
    bank_slug: String,
    problem_id: String,
) -> Result<DesktopProblemDetail, String> {
    let context = begin_cache_read(&app)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        load_problem_detail(&context, &bank_slug, &problem_id)
    })
    .await;
    finish_cache_read(&app);
    let result = result.map_err(|error| format!("unknown: problem detail task failed: {error}"))?;
    if result.is_ok() {
        refresh_lazy_cache_state(&app);
    }
    result
}

pub(crate) async fn download_bank(
    app: AppHandle,
    bank_slug: String,
) -> Result<DesktopProblemBankDownloadState, String> {
    let context = match begin_download(&app, &bank_slug)? {
        DownloadStart::Existing(state) => return Ok(state),
        DownloadStart::Started(context) => context,
    };
    let worker_app = app.clone();
    let worker_slug = bank_slug.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        download_problem_bank_files(&context, &worker_slug, |progress| {
            update_download_state(&worker_app, &worker_slug, |state| {
                state.phase = progress.phase;
                state.completed_items = progress.completed_items;
                state.total_items = progress.total_items;
                state.downloaded_bytes = progress.downloaded_bytes;
                state.total_bytes = progress.total_bytes;
                state.updated_at = now_iso();
                state.error = None;
            })?;
            Ok(())
        })
    })
    .await;

    match result {
        Ok(Ok(())) => finish_download(&app, &bank_slug, None),
        Ok(Err(error)) => finish_download(&app, &bank_slug, Some(error)),
        Err(error) => finish_download(
            &app,
            &bank_slug,
            Some(format!(
                "unknown: problem-bank download task failed: {error}"
            )),
        ),
    }
}

fn begin_download(app: &AppHandle, bank_slug: &str) -> Result<DownloadStart, String> {
    validate_bank_slug(bank_slug)?;
    let state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    let active = load_active_release(&runtime.root)?.ok_or_else(|| {
        "integrity_error: no active problem-bank release is installed.".to_string()
    })?;
    let manifest_url = runtime
        .manifest_url
        .clone()
        .ok_or_else(|| "Problem bank manifest URL is not configured.".to_string())?;
    let catalog = load_active_catalog(&runtime.root, Some(&manifest_url))?
        .ok_or_else(|| "integrity_error: active problem-bank catalog is missing.".to_string())?;
    if !catalog.banks.iter().any(|bank| bank.bank_slug == bank_slug) {
        return Err(
            "integrity_error: requested problem bank is not in the active catalog.".to_string(),
        );
    }
    if runtime.active_downloads.contains(bank_slug) {
        let existing = runtime.downloads.get(bank_slug).cloned().ok_or_else(|| {
            "integrity_error: active problem-bank download state is missing.".to_string()
        })?;
        return Ok(DownloadStart::Existing(existing));
    }
    if let Some(existing) = runtime.downloads.get(bank_slug) {
        if existing.release_id == active.release_id && existing.status == "complete" {
            return Ok(DownloadStart::Existing(existing.clone()));
        }
    }
    let next = DesktopProblemBankDownloadState {
        bank_slug: bank_slug.to_string(),
        release_id: active.release_id.clone(),
        status: "downloading".to_string(),
        phase: "preparing".to_string(),
        completed_items: 0,
        total_items: 0,
        downloaded_bytes: 0,
        total_bytes: 0,
        updated_at: now_iso(),
        error: None,
    };
    persist_download_state(&runtime.root, &next)?;
    runtime
        .downloads
        .insert(bank_slug.to_string(), next.clone());
    runtime.active_downloads.insert(bank_slug.to_string());
    runtime.active_loads += 1;
    let context = PageLoadContext {
        root: runtime.root.clone(),
        manifest_url,
        active,
    };
    drop(runtime);
    if let Err(error) = emit_download_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit started download state: {error}");
    }
    Ok(DownloadStart::Started(context))
}

fn finish_download(
    app: &AppHandle,
    bank_slug: &str,
    error: Option<String>,
) -> Result<DesktopProblemBankDownloadState, String> {
    if let Some(ref error) = error {
        log::error!(target: "geochat::problem_bank", "Problem bank download failed for {bank_slug}: {error}");
    }
    let desktop_state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = desktop_state
        .problem_bank_cache
        .lock()
        .map_err(|lock_error| lock_error.to_string())?;
    let next = {
        let state = runtime.downloads.get_mut(bank_slug).ok_or_else(|| {
            "integrity_error: problem-bank download state is missing.".to_string()
        })?;
        state.status = if error.is_some() { "error" } else { "complete" }.to_string();
        if error.is_none() {
            state.phase = "complete".to_string();
        }
        state.updated_at = now_iso();
        state.error = error;
        state.clone()
    };
    runtime.active_downloads.remove(bank_slug);
    runtime.active_loads = runtime.active_loads.saturating_sub(1);
    runtime.state.cached_bytes = directory_size(&runtime.root.join("releases"));
    let cache_state = runtime.state.clone();
    let download_persist_result = persist_download_state(&runtime.root, &next);
    let cache_persist_result = persist_state(&runtime.root, &cache_state);
    drop(runtime);
    download_persist_result?;
    cache_persist_result?;
    if let Err(emit_error) = emit_download_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit finished download state: {emit_error}");
    }
    if let Err(emit_error) = emit_state(app, &cache_state) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit cache size after download: {emit_error}");
    }
    if next.status == "error" {
        return Err(next
            .error
            .clone()
            .unwrap_or_else(|| "Problem bank download failed.".to_string()));
    }
    Ok(next)
}

fn update_download_state(
    app: &AppHandle,
    bank_slug: &str,
    update: impl FnOnce(&mut DesktopProblemBankDownloadState),
) -> Result<DesktopProblemBankDownloadState, String> {
    let desktop_state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = desktop_state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    let state = runtime
        .downloads
        .get_mut(bank_slug)
        .ok_or_else(|| "integrity_error: problem-bank download state is missing.".to_string())?;
    update(state);
    let next = state.clone();
    persist_download_state(&runtime.root, &next)?;
    drop(runtime);
    if let Err(error) = emit_download_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit download progress: {error}");
    }
    Ok(next)
}

fn emit_download_state(
    app: &AppHandle,
    state: &DesktopProblemBankDownloadState,
) -> Result<(), String> {
    app.emit(DOWNLOAD_STATE_EVENT, state.clone())
        .map_err(|error| error.to_string())
}

fn refresh_lazy_cache_state(app: &AppHandle) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let Ok(mut runtime) = state.problem_bank_cache.lock() else {
        return;
    };
    let cached_bytes = directory_size(&runtime.root.join("releases"));
    if cached_bytes == runtime.state.cached_bytes {
        return;
    }
    runtime.state.cached_bytes = cached_bytes;
    let next = runtime.state.clone();
    if let Err(error) = persist_state(&runtime.root, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to persist lazy cache size: {error}");
    }
    drop(runtime);
    if let Err(error) = emit_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit lazy cache size: {error}");
    }
}

fn begin_cache_read(app: &AppHandle) -> Result<PageLoadContext, String> {
    let state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    let active = load_active_release(&runtime.root)?.ok_or_else(|| {
        "integrity_error: no active problem-bank release is installed.".to_string()
    })?;
    let manifest_url = runtime
        .manifest_url
        .clone()
        .ok_or_else(|| "Problem bank manifest URL is not configured.".to_string())?;
    runtime.active_loads += 1;
    Ok(PageLoadContext {
        root: runtime.root.clone(),
        manifest_url,
        active,
    })
}

fn finish_cache_read(app: &AppHandle) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let Ok(mut runtime) = state.problem_bank_cache.lock() else {
        return;
    };
    runtime.active_loads = runtime.active_loads.saturating_sub(1);
}

pub(crate) async fn check_for_update(
    app: AppHandle,
) -> Result<DesktopProblemBankCacheState, String> {
    let (root, manifest_url) = match begin_operation(&app, "checking")? {
        OperationStart::Started { root, manifest_url } => (root, manifest_url),
        OperationStart::InProgress(state) => return Ok(*state),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        check_remote_release(&manifest_url).map(|checked| (root, checked))
    })
    .await;

    match result {
        Ok(Ok((_root, checked))) => finish_check(&app, &checked),
        Ok(Err(error)) => finish_error(&app, error),
        Err(error) => finish_error(
            &app,
            format!("unknown: problem bank check task failed: {error}"),
        ),
    }
}

pub(crate) async fn sync_metadata(app: AppHandle) -> Result<DesktopProblemBankCacheState, String> {
    let (root, manifest_url) = match begin_operation(&app, "syncing")? {
        OperationStart::Started { root, manifest_url } => (root, manifest_url),
        OperationStart::InProgress(state) => return Ok(*state),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let checked = check_remote_release(&manifest_url)?;
        let core_artifacts = fetch_core_artifacts(&manifest_url, &checked)?;
        install_checked_release(&root, &checked, &core_artifacts, &now_iso())?;
        Ok::<_, String>((root, checked))
    })
    .await;

    match result {
        Ok(Ok((root, checked))) => finish_sync(&app, &root, &checked),
        Ok(Err(error)) => finish_error(&app, error),
        Err(error) => finish_error(
            &app,
            format!("unknown: problem bank sync task failed: {error}"),
        ),
    }
}

fn begin_operation(app: &AppHandle, status: &str) -> Result<OperationStart, String> {
    let state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    if runtime.operation_in_progress {
        return Ok(OperationStart::InProgress(Box::new(runtime.state.clone())));
    }
    let manifest_url = runtime
        .manifest_url
        .clone()
        .ok_or_else(|| "Problem bank manifest URL is not configured.".to_string())?;
    runtime.state.status = status.to_string();
    runtime.state.error = None;
    runtime.state.error_code = None;
    let root = runtime.root.clone();
    let next = runtime.state.clone();
    persist_state(&root, &next)?;
    runtime.operation_in_progress = true;
    drop(runtime);
    if let Err(error) = emit_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit problem bank state: {error}");
    }
    Ok(OperationStart::Started { root, manifest_url })
}

fn finish_check(
    app: &AppHandle,
    checked: &CheckedRelease,
) -> Result<DesktopProblemBankCacheState, String> {
    update_runtime(app, |runtime| {
        runtime.operation_in_progress = false;
        let update_available =
            runtime.state.active_release_id.as_deref() != Some(checked.release.id.as_str());
        runtime.state.status = if update_available {
            "available"
        } else {
            "ready"
        }
        .to_string();
        runtime.state.available_release_id = Some(checked.release.id.clone());
        runtime.state.available_channel = Some(checked.release.channel.clone());
        runtime.state.update_available = update_available;
        runtime.state.checked_at = Some(now_iso());
        runtime.state.error = None;
        runtime.state.error_code = None;
    })
}

fn finish_sync(
    app: &AppHandle,
    root: &Path,
    checked: &CheckedRelease,
) -> Result<DesktopProblemBankCacheState, String> {
    update_runtime(app, |runtime| {
        runtime.operation_in_progress = false;
        runtime.state.status = "ready".to_string();
        runtime.state.active_release_id = Some(checked.release.id.clone());
        runtime.state.available_release_id = Some(checked.release.id.clone());
        runtime.state.active_channel = Some(checked.release.channel.clone());
        runtime.state.available_channel = Some(checked.release.channel.clone());
        runtime.state.update_available = false;
        runtime.state.checked_at = Some(now_iso());
        runtime.state.activated_at = load_active_release(root)
            .ok()
            .flatten()
            .map(|active| active.activated_at);
        runtime.state.cached_bytes = directory_size(&root.join("releases"));
        runtime.state.error = None;
        runtime.state.error_code = None;
    })
}

fn finish_error(app: &AppHandle, error: String) -> Result<DesktopProblemBankCacheState, String> {
    log::error!(target: "geochat::problem_bank", "Problem bank cache operation failed: {error}");
    update_runtime(app, |runtime| {
        runtime.operation_in_progress = false;
        runtime.state.status = "error".to_string();
        runtime.state.error_code = Some(error_code(&error).to_string());
        runtime.state.error = Some(error);
        runtime.state.checked_at = Some(now_iso());
    })
}

fn update_runtime(
    app: &AppHandle,
    update: impl FnOnce(&mut ProblemBankCacheRuntime),
) -> Result<DesktopProblemBankCacheState, String> {
    let state = app
        .try_state::<DesktopState>()
        .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
    let mut runtime = state
        .problem_bank_cache
        .lock()
        .map_err(|error| error.to_string())?;
    update(&mut runtime);
    let next = runtime.state.clone();
    persist_state(&runtime.root, &next)?;
    drop(runtime);
    if let Err(error) = emit_state(app, &next) {
        log::warn!(target: "geochat::problem_bank", "Failed to emit problem bank state: {error}");
    }
    Ok(next)
}

fn emit_state(app: &AppHandle, state: &DesktopProblemBankCacheState) -> Result<(), String> {
    app.emit(STATE_EVENT, state.clone())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::catalog::{
        install_checked_release, load_active_catalog, load_problem_bank_page, load_problem_detail,
        PageLoadContext,
    };
    use super::downloader::{
        download_problem_bank_files, load_or_download_resumable, validate_problem_bank_redirect,
        ArtifactExpectation,
    };
    use super::manifest::{
        parse_dataset_manifest, parse_problem_bank_detail_index, parse_root_manifest, resolve_url,
        sha256_hex, validate_bank_slug, validate_release_id, CheckedRelease, CoreArtifacts,
        ReleasePointer,
    };
    use super::state::{
        clear_cache_root, configured_manifest_url_for, initial_state, load_active_release,
        persist_download_state, persist_state, DEFAULT_MANIFEST_URL,
    };
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
    };
    use url::Url;
    use uuid::Uuid;

    fn temp_root(label: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("geochat-problem-bank-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("releases")).unwrap();
        fs::create_dir_all(root.join("staging")).unwrap();
        root
    }

    fn checked_release(id: &str, channel: &str) -> CheckedRelease {
        let root_manifest_bytes = format!(
            r#"{{"schemaVersion":"problem-bank.r2.v1","currentReleaseId":"{id}","releases":[{{"id":"{id}","channel":"{channel}","manifestUrl":"releases/{id}/manifest.json"}}]}}"#
        )
        .into_bytes();
        let release_manifest_bytes = format!(
            r#"{{"schemaVersion":"problem-bank.r2.v1","releaseId":"{id}","channel":"{channel}","problemBanks":{{"indexUrl":"problem-bank/v1/releases/{id}/problem-banks/index.json"}},"indexes":{{"facetsUrl":"problem-bank/v1/releases/{id}/index/facets.json","problemIdLookup":{{"prefixLength":2,"baseUrl":"problem-bank/v1/releases/{id}/index/lookup/problem-id"}}}}}}"#
        )
        .into_bytes();
        let release_manifest = serde_json::from_slice(&release_manifest_bytes).unwrap();
        CheckedRelease {
            root_manifest_bytes,
            release_manifest_bytes,
            release_manifest,
            release: ReleasePointer {
                id: id.to_string(),
                channel: channel.to_string(),
                manifest_url: format!("releases/{id}/manifest.json"),
            },
        }
    }

    fn core_artifacts(id: &str) -> CoreArtifacts {
        CoreArtifacts {
            problem_bank_index_bytes: format!(
                r#"{{"releaseId":"{id}","banks":[{{"bankId":"geometry","bankSlug":"geometry","title":"Geometry","kind":"dataset","indexUrl":"problem-bank/v1/releases/{id}/problem-banks/geometry/index.json","datasetId":"example/geometry","commercialUse":"allowed","counts":{{"records":2}}}}]}}"#
            )
            .into_bytes(),
            facets_bytes: format!(r#"{{"releaseId":"{id}","fields":{{}}}}"#).into_bytes(),
        }
    }

    #[test]
    fn rejects_unsupported_manifest_schema() {
        let error = parse_root_manifest(
            br#"{"schemaVersion":"problem-bank.r2.v2","currentReleaseId":"r1","releases":[]}"#,
        )
        .unwrap_err();
        assert!(error.starts_with("schema_unsupported:"));
    }

    #[test]
    fn resolves_bucket_relative_release_manifest_from_origin() {
        let resolved = resolve_url(
            "https://problem-bank.chat-with-geogebra.com/v1/manifest.json",
            "problem-bank/v1/releases/r1/manifest.json",
        )
        .unwrap();
        assert_eq!(
            resolved.as_str(),
            "https://problem-bank.chat-with-geogebra.com/v1/releases/r1/manifest.json"
        );
    }

    #[test]
    fn resolves_bucket_relative_artifact_on_direct_r2_cdn() {
        let resolved = resolve_url(
            "https://assets.chat-with-geogebra.com/problem-bank/v1/manifest.json",
            "problem-bank/v1/releases/r1/manifest.json",
        )
        .unwrap();
        assert_eq!(
            resolved.as_str(),
            "https://assets.chat-with-geogebra.com/problem-bank/v1/releases/r1/manifest.json"
        );
    }

    #[test]
    fn rejects_release_id_path_traversal() {
        let error = parse_root_manifest(
            br#"{"schemaVersion":"problem-bank.r2.v1","currentReleaseId":"../../escape","releases":[]}"#,
        )
        .unwrap_err();
        assert!(error.starts_with("manifest_invalid:"));
    }

    #[test]
    fn rejects_cross_origin_release_manifest_url() {
        let base = "https://problem-bank.chat-with-geogebra.com/v1/manifest.json";
        for malicious in [
            "http://127.0.0.1/private.json",
            "https://evil.example/pwn.json",
            " //evil.example/pwn.json",
            "\\\\evil.example/pwn.json",
            "problem-bank//evil.example/pwn.json",
            "http://problem-bank.chat-with-geogebra.com/v1/pwn.json",
        ] {
            let error = resolve_url(base, malicious).unwrap_err();
            assert!(
                error.starts_with("manifest_invalid:"),
                "expected manifest_invalid error for {malicious:?}, got: {error}"
            );
        }
    }

    #[test]
    fn installs_release_then_atomically_updates_active_pointer() {
        let root = temp_root("install");
        install_checked_release(
            &root,
            &checked_release("r1", "internal"),
            &core_artifacts("r1"),
            "2026-09-23T00:00:00Z",
        )
        .unwrap();
        let active = load_active_release(&root).unwrap().unwrap();
        assert_eq!(active.release_id, "r1");
        assert!(root.join("releases/r1/manifest.json").is_file());
        assert!(root.join("releases/r1/root-manifest.json").is_file());
        assert!(root.join("releases/r1/release.json").is_file());
        assert!(root.join("releases/r1/problem-banks/index.json").is_file());
        assert!(root.join("releases/r1/index/facets.json").is_file());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn invalid_new_release_preserves_previous_active_pointer() {
        let root = temp_root("rollback");
        install_checked_release(
            &root,
            &checked_release("r1", "internal"),
            &core_artifacts("r1"),
            "2026-09-23T00:00:00Z",
        )
        .unwrap();
        let mut invalid = checked_release("r2", "internal");
        invalid.release_manifest_bytes = br#"{"schemaVersion":"problem-bank.r2.v1","releaseId":"different","channel":"internal"}"#.to_vec();
        assert!(install_checked_release(
            &root,
            &invalid,
            &core_artifacts("r2"),
            "2026-09-23T00:10:00Z"
        )
        .is_err());
        let active = load_active_release(&root).unwrap().unwrap();
        assert_eq!(active.release_id, "r1");
        assert!(!root.join("releases/r2").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_recovers_active_release_after_interrupted_sync_state() {
        let root = temp_root("recover");
        install_checked_release(
            &root,
            &checked_release("r1", "internal"),
            &core_artifacts("r1"),
            "2026-09-23T00:00:00Z",
        )
        .unwrap();
        let mut stale = initial_state(Some(DEFAULT_MANIFEST_URL.to_string()), &root);
        stale.status = "syncing".to_string();
        persist_state(&root, &stale).unwrap();

        let runtime = ProblemBankCacheRuntime::new(root.clone()).unwrap();
        assert_eq!(runtime.state.status, "ready");
        assert_eq!(runtime.state.active_release_id.as_deref(), Some("r1"));
        assert_eq!(runtime.state.active_channel.as_deref(), Some("internal"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_quarantines_corrupt_active_and_download_metadata_instead_of_failing() {
        let root = temp_root("corrupt-metadata");
        fs::create_dir_all(root.join("downloads")).unwrap();
        fs::write(root.join("active.json"), b"{corrupt-active-json").unwrap();
        fs::write(root.join("state.json"), b"{corrupt-state-json").unwrap();
        fs::write(root.join("downloads/bad.json"), b"{corrupt-download-json").unwrap();
        fs::write(
            root.join("downloads/traversal.json"),
            br#"{"bankSlug":"../escape","releaseId":"r1","status":"paused","phase":"pages","completedItems":0,"totalItems":1,"downloadedBytes":0,"totalBytes":10,"updatedAt":"2026-09-23T00:00:00Z","error":null}"#,
        )
        .unwrap();
        let valid_download = DesktopProblemBankDownloadState {
            bank_slug: "geometry".to_string(),
            release_id: "r1".to_string(),
            status: "complete".to_string(),
            phase: "complete".to_string(),
            completed_items: 2,
            total_items: 2,
            downloaded_bytes: 512,
            total_bytes: 512,
            updated_at: "2026-09-23T00:00:00Z".to_string(),
            error: None,
        };
        persist_download_state(&root, &valid_download).unwrap();

        let runtime = ProblemBankCacheRuntime::new(root.clone())
            .expect("startup must quarantine corrupt cache metadata instead of failing");

        assert_eq!(runtime.state.active_release_id, None);
        assert_eq!(runtime.state.status, "idle");
        assert!(!root.join("active.json").exists());
        assert!(!root.join("state.json").exists());
        assert!(!root.join("downloads/bad.json").exists());
        assert!(!root.join("downloads/traversal.json").exists());
        assert_eq!(runtime.downloads.len(), 1);
        assert!(runtime.downloads.contains_key("geometry"));

        let root_quarantined: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains(".json.corrupt-")
            })
            .collect();
        assert_eq!(root_quarantined.len(), 2);

        let downloads_quarantined: Vec<_> = fs::read_dir(root.join("downloads"))
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .contains(".json.corrupt-")
            })
            .collect();
        assert_eq!(downloads_quarantined.len(), 2);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn clearing_cache_removes_releases_and_preserves_empty_cache_root() {
        let root = temp_root("clear");
        install_checked_release(
            &root,
            &checked_release("r1", "internal"),
            &core_artifacts("r1"),
            "2026-09-23T00:00:00Z",
        )
        .unwrap();
        fs::write(root.join("releases/r1/lazy-page.json"), b"cached").unwrap();

        let state = clear_cache_root(&root, Some(DEFAULT_MANIFEST_URL.to_string())).unwrap();

        assert_eq!(state.status, "idle");
        assert_eq!(state.cached_bytes, 0);
        assert_eq!(state.active_release_id, None);
        assert_eq!(state.cache_directory, root.to_string_lossy());
        assert!(!root.join("active.json").exists());
        assert!(root.join("releases").is_dir());
        assert!(root.join("staging").is_dir());
        assert_eq!(fs::read_dir(root.join("releases")).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn loads_catalog_and_cached_pages_lazily() {
        let root = temp_root("lazy-page");
        install_checked_release(
            &root,
            &checked_release("r1", "internal"),
            &core_artifacts("r1"),
            "2026-09-23T00:00:00Z",
        )
        .unwrap();
        let catalog = load_active_catalog(
            &root,
            Some("https://problem-bank.chat-with-geogebra.com/v1/manifest.json"),
        )
        .unwrap()
        .unwrap();
        assert_eq!(catalog.banks.len(), 1);
        assert_eq!(catalog.banks[0].problem_count, 2);

        let page_bytes = br#"{"releaseId":"r1","bankSlug":"geometry","rows":[{"id":"p1","promptPreview":"Draw a circle"},{"id":"p2","promptPreview":"Draw a line"}]}"#.to_vec();
        let page_digest = sha256_hex(&page_bytes);
        let bank_dir = root.join("releases/r1/problem-banks/geometry");
        fs::create_dir_all(bank_dir.join("problems")).unwrap();
        fs::write(bank_dir.join("problems/000001.json"), &page_bytes).unwrap();
        fs::write(
            bank_dir.join("index.json"),
            format!(
                r#"{{"releaseId":"r1","bankSlug":"geometry","pages":[{{"id":"000001","url":"problem-bank/v1/releases/r1/problem-banks/geometry/problems/000001.json","rows":2,"sha256":"{page_digest}","byteSize":{}}}]}}"#,
                page_bytes.len()
            ),
        )
        .unwrap();
        let page = load_problem_bank_page(
            &PageLoadContext {
                root: root.clone(),
                manifest_url: "https://problem-bank.chat-with-geogebra.com/v1/manifest.json"
                    .to_string(),
                active: load_active_release(&root).unwrap().unwrap(),
            },
            "geometry",
            None,
        )
        .unwrap();
        assert_eq!(page.items.len(), 2);
        assert_eq!(page.next_cursor, None);

        let lookup_dir = root.join("releases/r1/index/lookup/problem-id");
        let record_dir = root.join("releases/r1/records/example-geometry");
        fs::create_dir_all(&lookup_dir).unwrap();
        fs::create_dir_all(&record_dir).unwrap();
        fs::write(
            lookup_dir.join("p1.json"),
            r#"{"releaseId":"r1","prefix":"p1","rows":{"p1":{"bankSlug":"geometry","datasetSlug":"example-geometry","shardUrl":"problem-bank/v1/releases/r1/records/example-geometry/000001.jsonl","shardId":"000001","line":1}}}"#,
        )
        .unwrap();
        fs::write(
            record_dir.join("000001.jsonl"),
            r#"{"id":"p1","releaseId":"r1","prompt":"$x^2=1$","answer":{"final":"x=1"}}"#,
        )
        .unwrap();
        let detail = load_problem_detail(
            &PageLoadContext {
                root: root.clone(),
                manifest_url: "https://problem-bank.chat-with-geogebra.com/v1/manifest.json"
                    .to_string(),
                active: load_active_release(&root).unwrap().unwrap(),
            },
            "geometry",
            "p1",
        )
        .unwrap();
        assert_eq!(detail.problem["prompt"], "$x^2=1$");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn resumes_partial_artifact_with_an_http_range_request() {
        let root = temp_root("resume");
        let destination = root.join("releases/r1/problem-banks/geometry/index.json");
        fs::create_dir_all(destination.parent().unwrap()).unwrap();
        let payload = br#"{"releaseId":"r1","bankSlug":"geometry","pages":[]}"#;
        let split = 19;
        fs::write(
            destination.with_file_name("index.json.part"),
            &payload[..split],
        )
        .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let remainder = payload[split..].to_vec();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 4096];
            let count = stream.read(&mut request).unwrap();
            let request = String::from_utf8_lossy(&request[..count]).to_ascii_lowercase();
            assert!(request.contains(&format!("range: bytes={split}-")));
            let response = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nConnection: close\r\n\r\n",
                remainder.len(),
                split,
                payload.len() - 1,
                payload.len(),
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.write_all(&remainder).unwrap();
        });

        let manifest_url = format!("http://{address}/v1/manifest.json");
        let artifact_url = format!("http://{address}/artifact.json");
        let bytes = load_or_download_resumable(
            &manifest_url,
            &artifact_url,
            &destination,
            ArtifactExpectation {
                max_bytes: 1024,
                label: "test artifact",
                byte_size: Some(payload.len() as u64),
                sha256: Some(&sha256_hex(payload)),
            },
            |bytes| {
                serde_json::from_slice::<serde_json::Value>(bytes)
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            },
        )
        .unwrap();

        server.join().unwrap();
        assert_eq!(bytes, payload);
        assert_eq!(fs::read(&destination).unwrap(), payload);
        assert!(!destination.with_file_name("index.json.part").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn startup_marks_interrupted_downloads_as_resumable() {
        let root = temp_root("paused-download");
        let state = DesktopProblemBankDownloadState {
            bank_slug: "geometry".to_string(),
            release_id: "r1".to_string(),
            status: "downloading".to_string(),
            phase: "records".to_string(),
            completed_items: 4,
            total_items: 10,
            downloaded_bytes: 128,
            total_bytes: 1024,
            updated_at: "2026-09-23T00:00:00Z".to_string(),
            error: None,
        };
        persist_download_state(&root, &state).unwrap();

        let runtime = ProblemBankCacheRuntime::new(root.clone()).unwrap();
        let recovered = runtime.downloads.get("geometry").unwrap();
        assert_eq!(recovered.status, "paused");
        assert_eq!(recovered.completed_items, 4);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_dot_traversal_and_separator_slugs_and_release_ids() {
        for unsafe_component in [
            "",
            ".",
            "..",
            "...",
            ".hidden",
            "trailing.",
            "a..b",
            "a/b",
            "a\\b",
            "../escape",
            "..\\escape",
        ] {
            assert!(
                validate_bank_slug(unsafe_component).is_err(),
                "bank slug should be rejected: {unsafe_component:?}"
            );
            assert!(
                validate_release_id(unsafe_component).is_err(),
                "release id should be rejected: {unsafe_component:?}"
            );
        }

        for safe_component in ["r1", "2026.09.23-r1", "geometry_v2", "000001"] {
            assert!(
                validate_bank_slug(safe_component).is_ok(),
                "safe bank slug should pass: {safe_component:?}"
            );
            assert!(
                validate_release_id(safe_component).is_ok(),
                "safe release id should pass: {safe_component:?}"
            );
        }
    }

    #[test]
    fn download_problem_bank_files_rejects_traversal_dataset_slug_page_id_and_shard_id() {
        let root = temp_root("traversal-download");
        install_checked_release(
            &root,
            &checked_release("r1", "internal"),
            &core_artifacts("r1"),
            "2026-09-23T00:00:00Z",
        )
        .unwrap();
        let context = PageLoadContext {
            root: root.clone(),
            manifest_url: "https://problem-bank.chat-with-geogebra.com/v1/manifest.json"
                .to_string(),
            active: load_active_release(&root).unwrap().unwrap(),
        };

        // 1. Unsafe dataset_slug ("..", ".", "../escape")
        for bad_dataset_slug in [".", "..", "../escape"] {
            fs::write(
                root.join("releases/r1/manifest.json"),
                format!(
                    r#"{{"schemaVersion":"problem-bank.r2.v1","releaseId":"r1","channel":"internal","problemBanks":{{"indexUrl":"problem-bank/v1/releases/r1/problem-banks/index.json"}},"indexes":{{"facetsUrl":"problem-bank/v1/releases/r1/index/facets.json","problemIdLookup":{{"prefixLength":2,"baseUrl":"problem-bank/v1/releases/r1/index/lookup/problem-id"}}}},"datasets":[{{"datasetId":"example/geometry","datasetSlug":"{bad_dataset_slug}","manifestUrl":"problem-bank/v1/releases/r1/datasets/geometry/manifest.json"}}]}}"#
                ),
            )
            .unwrap();
            let err = download_problem_bank_files(&context, "geometry", |_| Ok(())).unwrap_err();
            assert!(
                err.contains("dataset slug is not a safe path component"),
                "expected dataset_slug rejection for {bad_dataset_slug:?}, got: {err}"
            );
        }

        // Restore valid dataset_slug
        fs::write(
            root.join("releases/r1/manifest.json"),
            r#"{"schemaVersion":"problem-bank.r2.v1","releaseId":"r1","channel":"internal","problemBanks":{"indexUrl":"problem-bank/v1/releases/r1/problem-banks/index.json"},"indexes":{"facetsUrl":"problem-bank/v1/releases/r1/index/facets.json","problemIdLookup":{"prefixLength":2,"baseUrl":"problem-bank/v1/releases/r1/index/lookup/problem-id"}},"datasets":[{"datasetId":"example/geometry","datasetSlug":"example-geometry","manifestUrl":"problem-bank/v1/releases/r1/datasets/example-geometry/manifest.json"}]}"#,
        )
        .unwrap();

        // 2. Unsafe page.id in cached detail index
        let bank_dir = root.join("releases/r1/problem-banks/geometry");
        fs::create_dir_all(&bank_dir).unwrap();
        let digest = "a".repeat(64);
        for bad_page_id in [".", "..", "../p1", "foo..bar"] {
            let bytes = format!(
                r#"{{"releaseId":"r1","bankSlug":"geometry","pages":[{{"id":"{bad_page_id}","url":"problem-bank/v1/releases/r1/problem-banks/geometry/problems/000001.json","rows":1,"sha256":"{digest}","byteSize":12}}]}}"#
            );
            let err =
                parse_problem_bank_detail_index(bytes.as_bytes(), "r1", "geometry").unwrap_err();
            assert!(
                err.contains("page id is not a safe path component"),
                "expected page.id rejection for {bad_page_id:?}, got: {err}"
            );
            fs::write(bank_dir.join("index.json"), bytes.as_bytes()).unwrap();
            let load_err = load_problem_bank_page(&context, "geometry", None).unwrap_err();
            assert!(
                load_err.contains("page id is not a safe path component"),
                "load_problem_bank_page must reject unsafe page.id {bad_page_id:?}: {load_err}"
            );
        }

        // 3. Unsafe shard.id in dataset manifest
        for bad_shard_id in [".", "..", "../000001", "shard..1"] {
            let bytes = format!(
                r#"{{"releaseId":"r1","datasetSlug":"example-geometry","recordShards":[{{"id":"{bad_shard_id}","url":"problem-bank/v1/releases/r1/records/example-geometry/000001.jsonl","rows":1,"sha256":"{digest}","byteSize":12}}]}}"#
            );
            let err =
                parse_dataset_manifest(bytes.as_bytes(), "r1", "example-geometry").unwrap_err();
            assert!(
                err.contains("shard id is not a safe path component"),
                "expected shard.id rejection for {bad_shard_id:?}, got: {err}"
            );
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn release_builds_ignore_problem_bank_manifest_url_env_override() {
        assert_eq!(
            configured_manifest_url_for(false, None, Some("https://evil.example/manifest.json")),
            Some(DEFAULT_MANIFEST_URL.to_string())
        );
        assert_eq!(
            configured_manifest_url_for(true, None, Some("http://127.0.0.1:8080/manifest.json")),
            Some("http://127.0.0.1:8080/manifest.json".to_string())
        );
        assert_eq!(configured_manifest_url_for(false, Some("0"), None), None);
    }

    #[test]
    fn problem_bank_redirect_policy_rejects_cross_origin_and_downgrades() {
        let base =
            Url::parse("https://assets.chat-with-geogebra.com/problem-bank/v1/manifest.json")
                .unwrap();
        let same_origin =
            Url::parse("https://assets.chat-with-geogebra.com/problem-bank/v2/manifest.json")
                .unwrap();
        let downgrade =
            Url::parse("http://assets.chat-with-geogebra.com/problem-bank/v1/manifest.json")
                .unwrap();
        let cross_origin =
            Url::parse("https://evil.example/problem-bank/v1/manifest.json").unwrap();

        assert!(validate_problem_bank_redirect(&base, &same_origin).is_ok());
        assert!(validate_problem_bank_redirect(&base, &downgrade)
            .unwrap_err()
            .contains("protocol downgrade"));
        assert!(validate_problem_bank_redirect(&base, &cross_origin)
            .unwrap_err()
            .contains("cross-origin"));
    }
}
