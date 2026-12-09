use crate::{
    app_bundle::{
        app_bundle_manifest_url, app_bundle_requires_shell_update,
        install_configured_app_bundle_with_before_switch, is_newer_app_bundle_version,
        is_shell_version_compatible, normalize_update_error, read_remote_app_bundle_manifest,
        rollback_app_bundle_installation_with_before_switch, shell_update_required_message,
        AppBundleManifest,
    },
    installed_client_smoke::{
        installed_client_smoke_current_bundle_version, installed_client_update_smoke_enabled,
        installed_client_update_smoke_external_relaunch_enabled,
        write_pending_installed_client_update_evidence,
    },
    now_iso,
    settings::{save_settings, DesktopUpdatePreferences},
    shell_update::{shell_update_configured, shell_update_endpoint, shell_update_public_key},
    update_state::{
        apply_app_bundle_update_patch, hydrate_app_bundle_update_state_for_paths,
        hydrate_shell_update_state, initial_shell_update_state, shell_update_state_from_update,
        unified_update_state, AppBundleUpdatePatch, AppBundleUpdateRuntime,
        DesktopAppBundleUpdateState, DesktopUnifiedUpdateState, DesktopUpdateState,
    },
    DesktopState,
};
use std::{
    env,
    sync::{atomic::Ordering, Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};
use time::format_description::well_known::Rfc3339;
use url::Url;

pub(crate) fn desktop_update_state(state: &DesktopState) -> Result<DesktopUpdateState, String> {
    let preferences = update_preferences(state)?;
    let mut runtime = state
        .shell_update
        .lock()
        .map_err(|error| error.to_string())?;
    runtime.state = hydrate_shell_update_state(runtime.state.clone(), preferences);
    Ok(runtime.state.clone())
}

pub(crate) async fn check_shell_update(
    app: &AppHandle,
    state: &DesktopState,
) -> Result<DesktopUpdateState, String> {
    if !shell_update_configured() {
        let disabled = initial_shell_update_state(update_preferences(state)?);
        return set_shell_update_state(app, state, disabled);
    }

    set_shell_update_state(
        app,
        state,
        DesktopUpdateState {
            status: "checking",
            available: true,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            update_version: None,
            release_name: None,
            release_date: None,
            downloaded: false,
            download_percent: None,
            error: None,
            error_code: None,
            checked_at: Some(now_iso()),
            preferences: update_preferences(state)?,
        },
    )?;

    match fetch_shell_update(app).await {
        Ok(Some(update)) => {
            let preferences = update_preferences(state)?;
            let next = shell_update_state_from_update(
                "available",
                &update,
                false,
                None,
                preferences.clone(),
                now_iso(),
            );
            let emitted = {
                let mut runtime = state
                    .shell_update
                    .lock()
                    .map_err(|error| error.to_string())?;
                runtime.pending_update = Some(update);
                runtime.pending_bytes = None;
                runtime.state = hydrate_shell_update_state(next, preferences);
                runtime.state.clone()
            };
            app.emit("desktop:update-state", emitted.clone())
                .map_err(|error| error.to_string())?;
            Ok(emitted)
        }
        Ok(None) => {
            let mut runtime = state
                .shell_update
                .lock()
                .map_err(|error| error.to_string())?;
            runtime.pending_update = None;
            runtime.pending_bytes = None;
            drop(runtime);
            set_shell_update_state(
                app,
                state,
                DesktopUpdateState {
                    status: "not_available",
                    available: true,
                    current_version: env!("CARGO_PKG_VERSION").to_string(),
                    update_version: None,
                    release_name: None,
                    release_date: None,
                    downloaded: false,
                    download_percent: None,
                    error: None,
                    error_code: None,
                    checked_at: Some(now_iso()),
                    preferences: update_preferences(state)?,
                },
            )
        }
        Err(error) => {
            let mut runtime = state
                .shell_update
                .lock()
                .map_err(|error| error.to_string())?;
            runtime.pending_update = None;
            runtime.pending_bytes = None;
            drop(runtime);
            set_shell_update_state(
                app,
                state,
                shell_update_error_state(
                    error,
                    None,
                    None,
                    None,
                    now_iso(),
                    update_preferences(state)?,
                ),
            )
        }
    }
}

async fn fetch_shell_update(app: &AppHandle) -> Result<Option<Update>, String> {
    let public_key = shell_update_public_key()
        .ok_or_else(|| "Shell update public key is not configured.".to_string())?;
    let endpoint = shell_update_endpoint()
        .ok_or_else(|| "Shell update endpoint is not configured.".to_string())?;
    let endpoint = Url::parse(&endpoint)
        .map_err(|error| format!("Invalid shell update endpoint {endpoint}: {error}"))?;
    let updater = app
        .updater_builder()
        .pubkey(public_key)
        .endpoints(vec![endpoint])
        .map_err(|error| error.to_string())?
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|error| error.to_string())?;
    updater.check().await.map_err(|error| error.to_string())
}

pub(crate) async fn download_shell_update(
    app: &AppHandle,
    state: &DesktopState,
) -> Result<DesktopUpdateState, String> {
    let update = {
        let runtime = state
            .shell_update
            .lock()
            .map_err(|error| error.to_string())?;
        runtime.pending_update.clone()
    }
    .ok_or_else(|| "No shell update has been checked and staged for download.".to_string())?;

    set_shell_update_state(
        app,
        state,
        shell_update_state_from_update(
            "downloading",
            &update,
            false,
            Some(0.0),
            update_preferences(state)?,
            now_iso(),
        ),
    )?;

    let downloaded = Arc::new(Mutex::new(0_u64));
    let downloaded_for_progress = Arc::clone(&downloaded);
    match update
        .download(
            move |chunk_length, _content_length| {
                if let Ok(mut total) = downloaded_for_progress.lock() {
                    *total += chunk_length as u64;
                }
            },
            || {},
        )
        .await
    {
        Ok(bytes) => {
            let mut runtime = state
                .shell_update
                .lock()
                .map_err(|error| error.to_string())?;
            runtime.pending_update = Some(update.clone());
            runtime.pending_bytes = Some(bytes);
            drop(runtime);
            set_shell_update_state(
                app,
                state,
                shell_update_state_from_update(
                    "downloaded",
                    &update,
                    true,
                    Some(100.0),
                    update_preferences(state)?,
                    now_iso(),
                ),
            )
        }
        Err(error) => set_shell_update_state(
            app,
            state,
            shell_update_error_state(
                error.to_string(),
                Some(update.version.clone()),
                update.body.clone(),
                update.date.and_then(|date| date.format(&Rfc3339).ok()),
                now_iso(),
                update_preferences(state)?,
            ),
        ),
    }
}

pub(crate) async fn install_shell_update(app: AppHandle) -> Result<DesktopUpdateState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app
            .try_state::<DesktopState>()
            .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
        install_shell_update_blocking(&app, &state)
    })
    .await
    .map_err(|error| format!("Shell update install task failed: {error}"))?
}

fn install_shell_update_blocking(
    app: &AppHandle,
    state: &DesktopState,
) -> Result<DesktopUpdateState, String> {
    let (update, bytes) = {
        let mut runtime = state
            .shell_update
            .lock()
            .map_err(|error| error.to_string())?;
        (runtime.pending_update.clone(), runtime.pending_bytes.take())
    };
    let update = update
        .ok_or_else(|| "No shell update has been checked and staged for install.".to_string())?;
    let bytes = bytes.ok_or_else(|| "No downloaded shell update package is ready.".to_string())?;

    match update.install(bytes) {
        Ok(()) => {
            let next = shell_update_state_from_update(
                "downloaded",
                &update,
                true,
                Some(100.0),
                update_preferences(state)?,
                now_iso(),
            );
            let emitted = set_shell_update_state(app, state, next)?;
            stop_runtime_services(state);
            state.release_instance_lock();
            app.request_restart();
            Ok(emitted)
        }
        Err(error) => set_shell_update_state(
            app,
            state,
            shell_update_error_state(
                error.to_string(),
                Some(update.version),
                update.body,
                update.date.and_then(|date| date.format(&Rfc3339).ok()),
                now_iso(),
                update_preferences(state)?,
            ),
        ),
    }
}

pub(crate) fn schedule_silent_shell_update_check(app: AppHandle) {
    let already_running = {
        let Some(state) = app.try_state::<DesktopState>() else {
            return;
        };
        state
            .silent_shell_update_task_running
            .swap(true, Ordering::SeqCst)
    };
    if already_running {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(error) = run_silent_shell_update_check(&app).await {
            eprintln!("Silent shell update check failed: {error}");
        }
        if let Some(state) = app.try_state::<DesktopState>() {
            state
                .silent_shell_update_task_running
                .store(false, Ordering::SeqCst);
        }
    });
}

async fn run_silent_shell_update_check(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<DesktopState>();
    let preferences = update_preferences(&state)?;
    let (status, has_pending_bytes) = {
        let runtime = state
            .shell_update
            .lock()
            .map_err(|error| error.to_string())?;
        (runtime.state.status, runtime.pending_bytes.is_some())
    };
    if !should_start_silent_shell_update_check(&preferences, status, has_pending_bytes) {
        return Ok(());
    }

    let checked = check_shell_update(app, &state).await?;
    let preferences = update_preferences(&state)?;
    if preferences.auto_download && checked.status == "available" {
        let _ = download_shell_update(app, &state).await?;
    }
    Ok(())
}

fn should_start_silent_shell_update_check(
    preferences: &DesktopUpdatePreferences,
    status: &str,
    has_pending_bytes: bool,
) -> bool {
    if !preferences.auto_check {
        return false;
    }
    if matches!(status, "checking" | "downloading") {
        return false;
    }
    if status == "downloaded" && has_pending_bytes {
        return false;
    }
    true
}

fn shell_update_error_state(
    error: String,
    update_version: Option<String>,
    release_name: Option<String>,
    release_date: Option<String>,
    checked_at: String,
    preferences: DesktopUpdatePreferences,
) -> DesktopUpdateState {
    let (message, code) = normalize_update_error(error);
    DesktopUpdateState {
        status: "error",
        available: true,
        current_version: env!("CARGO_PKG_VERSION").to_string(),
        update_version,
        release_name,
        release_date,
        downloaded: false,
        download_percent: None,
        error: Some(message),
        error_code: Some(code),
        checked_at: Some(checked_at),
        preferences,
    }
}

pub(crate) async fn check_all_updates(
    app: AppHandle,
    state: &DesktopState,
) -> Result<DesktopUnifiedUpdateState, String> {
    let shell = check_shell_update(&app, state).await?;
    let app_bundle = check_app_bundle_update(app).await?;
    Ok(unified_update_state(shell, app_bundle))
}

pub(crate) fn set_update_preferences(
    app: AppHandle,
    state: &DesktopState,
    preferences: serde_json::Value,
) -> Result<DesktopUpdateState, String> {
    let mut stored = state
        .update_preferences
        .lock()
        .map_err(|error| error.to_string())?;
    apply_update_preferences_patch(&mut stored, &preferences);
    let next_preferences = stored.clone();
    drop(stored);

    {
        let mut settings = state.settings.lock().map_err(|error| error.to_string())?;
        settings.update_preferences = next_preferences.clone();
        save_settings(&state.settings_path, &settings)?;
    }

    let mut runtime = state
        .shell_update
        .lock()
        .map_err(|error| error.to_string())?;
    runtime.state.preferences = next_preferences.clone();
    runtime.state = hydrate_shell_update_state(runtime.state.clone(), next_preferences);
    let next_state = runtime.state.clone();
    drop(runtime);

    if next_state.preferences.auto_check {
        schedule_silent_shell_update_check(app);
    }
    Ok(next_state)
}

pub(crate) fn app_bundle_update_state(
    state: &DesktopState,
) -> Result<DesktopAppBundleUpdateState, String> {
    let current_version = current_app_bundle_version(state);
    let mut runtime = state
        .app_bundle_update
        .lock()
        .map_err(|error| error.to_string())?;
    runtime.state = hydrate_app_bundle_update_state_for_paths(
        &state.app_data_dir,
        current_version,
        runtime.state.clone(),
    );
    Ok(runtime.state.clone())
}

pub(crate) async fn check_app_bundle_update(
    app: AppHandle,
) -> Result<DesktopAppBundleUpdateState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app
            .try_state::<DesktopState>()
            .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
        check_app_bundle_update_blocking(&app, &state)
    })
    .await
    .map_err(|error| format!("App bundle update check task failed: {error}"))?
}

fn check_app_bundle_update_blocking(
    app: &AppHandle,
    state: &DesktopState,
) -> Result<DesktopAppBundleUpdateState, String> {
    set_app_bundle_update_state(
        app,
        state,
        AppBundleUpdatePatch {
            status: Some("checking"),
            update_available: Some(false),
            checked_at: Some(Some(now_iso())),
            error: Some(None),
            error_code: Some(None),
            ..AppBundleUpdatePatch::default()
        },
    )?;

    let manifest_url = match app_bundle_manifest_url() {
        Some(value) => value,
        None => {
            set_app_bundle_update_state(
                app,
                state,
                AppBundleUpdatePatch {
                    status: Some("disabled"),
                    error: Some(Some(
                        "No app bundle update source is configured.".to_string(),
                    )),
                    ..AppBundleUpdatePatch::default()
                },
            )?;
            return app_bundle_update_state(state);
        }
    };

    match read_remote_app_bundle_manifest(&manifest_url) {
        Ok((manifest, _manifest_bytes, _signature_bytes)) => {
            let current = current_app_bundle_version(state);
            let patch = app_bundle_check_result_patch(
                &manifest,
                current,
                env!("CARGO_PKG_VERSION"),
                now_iso(),
            );
            set_app_bundle_update_state(app, state, patch)?;
        }
        Err(error) => {
            set_app_bundle_update_state(
                app,
                state,
                app_bundle_error_patch(error, Some(now_iso())),
            )?;
        }
    }
    app_bundle_update_state(state)
}

fn apply_update_preferences_patch(
    stored: &mut DesktopUpdatePreferences,
    preferences: &serde_json::Value,
) {
    if let Some(value) = preferences
        .get("autoCheck")
        .and_then(|value| value.as_bool())
    {
        stored.auto_check = value;
    }
    if let Some(value) = preferences
        .get("autoDownload")
        .and_then(|value| value.as_bool())
    {
        stored.auto_download = value;
    }
    if let Some(value) = preferences
        .get("installOnQuit")
        .and_then(|value| value.as_bool())
    {
        stored.install_on_quit = value;
    }
}

fn app_bundle_check_result_patch(
    manifest: &AppBundleManifest,
    current: Option<String>,
    shell_version: &str,
    checked_at: String,
) -> AppBundleUpdatePatch {
    let shell_update_required = app_bundle_requires_shell_update(manifest)
        || !is_shell_version_compatible(manifest, shell_version);
    let has_update = !shell_update_required
        && current
            .as_ref()
            .map(|version| is_newer_app_bundle_version(&manifest.bundle_version, version))
            .unwrap_or(false);
    AppBundleUpdatePatch {
        status: Some(if shell_update_required {
            "blocked"
        } else if has_update {
            "available"
        } else {
            "not_available"
        }),
        update_available: Some(has_update),
        current_bundle_version: Some(current),
        bundle_version: Some(Some(manifest.bundle_version.clone())),
        checked_at: Some(Some(checked_at)),
        requires_restart: Some(false),
        error: Some(if shell_update_required {
            Some(shell_update_required_message(manifest, shell_version))
        } else {
            None
        }),
        error_code: Some(if shell_update_required {
            Some("shell_update_required".to_string())
        } else {
            None
        }),
        ..AppBundleUpdatePatch::default()
    }
}

fn app_bundle_error_patch(error: String, checked_at: Option<String>) -> AppBundleUpdatePatch {
    let (message, code) = normalize_update_error(error);
    AppBundleUpdatePatch {
        status: Some("error"),
        update_available: Some(false),
        checked_at: checked_at.map(Some),
        error: Some(Some(message)),
        error_code: Some(Some(code)),
        ..AppBundleUpdatePatch::default()
    }
}

fn compose_failed_switch_error(
    switch_error: String,
    stopped_services: bool,
    restart_result: Result<(), String>,
) -> String {
    if !stopped_services {
        return switch_error;
    }
    match restart_result {
        Ok(()) => switch_error,
        Err(restart_error) => {
            format!("{switch_error} Previous backend restart also failed: {restart_error}")
        }
    }
}

struct AppBundleOperationGuard<'a> {
    runtime: Option<&'a Mutex<AppBundleUpdateRuntime>>,
}

impl<'a> AppBundleOperationGuard<'a> {
    fn acquire(runtime: &'a Mutex<AppBundleUpdateRuntime>) -> Result<Self, String> {
        let mut guard = runtime.lock().map_err(|error| error.to_string())?;
        if guard.operation_in_progress {
            return Err("An app bundle update or rollback is already in progress.".to_string());
        }
        guard.operation_in_progress = true;
        Ok(Self {
            runtime: Some(runtime),
        })
    }

    fn commit_pending_restart(mut self) {
        self.runtime = None;
    }
}

impl Drop for AppBundleOperationGuard<'_> {
    fn drop(&mut self) {
        let Some(runtime) = self.runtime.take() else {
            return;
        };
        let mut guard = match runtime.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.operation_in_progress = false;
    }
}

pub(crate) async fn install_app_bundle_update(
    app: AppHandle,
) -> Result<DesktopAppBundleUpdateState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app
            .try_state::<DesktopState>()
            .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
        install_app_bundle_update_blocking(app.clone(), &state)
    })
    .await
    .map_err(|error| format!("App bundle update install task failed: {error}"))?
}

fn install_app_bundle_update_blocking(
    app: AppHandle,
    state: &DesktopState,
) -> Result<DesktopAppBundleUpdateState, String> {
    let operation_guard = AppBundleOperationGuard::acquire(&state.app_bundle_update)?;
    set_app_bundle_update_state(
        &app,
        state,
        AppBundleUpdatePatch {
            status: Some("downloading"),
            update_available: Some(false),
            error: Some(None),
            error_code: Some(None),
            ..AppBundleUpdatePatch::default()
        },
    )?;

    let mut stopped_services = false;
    let result = match install_configured_app_bundle_with_before_switch(
        &state.app_data_dir,
        &state.resource_dir,
        env!("CARGO_PKG_VERSION"),
        installed_client_smoke_current_bundle_version(),
        || {
            // Stop the Bun sidecar before renaming `updates/current` <-> `updates/previous`
            // so Windows does not reject the directory rename with ACCESS_DENIED.
            stopped_services = true;
            stop_runtime_services(state);
        },
    ) {
        Ok(result) => result,
        Err(error) => {
            let restart_result = if stopped_services {
                restart_backend_after_failed_switch(&app, state)
            } else {
                Ok(())
            };
            let error = compose_failed_switch_error(error, stopped_services, restart_result);
            set_app_bundle_update_state(&app, state, app_bundle_error_patch(error, None))?;
            return app_bundle_update_state(state);
        }
    };
    if installed_client_update_smoke_enabled() {
        write_pending_installed_client_update_evidence(state, &result)?;
    }

    set_app_bundle_update_state(
        &app,
        state,
        AppBundleUpdatePatch {
            status: Some("installed"),
            update_available: Some(false),
            current_bundle_version: Some(Some(result.bundle_version.clone())),
            bundle_version: Some(Some(result.bundle_version)),
            installed_at: Some(Some(now_iso())),
            requires_restart: Some(true),
            error: Some(None),
            error_code: Some(None),
            ..AppBundleUpdatePatch::default()
        },
    )?;
    schedule_app_bundle_restart(app);
    operation_guard.commit_pending_restart();
    app_bundle_update_state(state)
}

pub(crate) async fn rollback_app_bundle_update(
    app: AppHandle,
) -> Result<DesktopAppBundleUpdateState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app
            .try_state::<DesktopState>()
            .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
        rollback_app_bundle_update_blocking(app.clone(), &state)
    })
    .await
    .map_err(|error| format!("App bundle rollback task failed: {error}"))?
}

fn rollback_app_bundle_update_blocking(
    app: AppHandle,
    state: &DesktopState,
) -> Result<DesktopAppBundleUpdateState, String> {
    let operation_guard = AppBundleOperationGuard::acquire(&state.app_bundle_update)?;
    set_app_bundle_update_state(
        &app,
        state,
        AppBundleUpdatePatch {
            status: Some("downloading"),
            update_available: Some(false),
            error: Some(None),
            error_code: Some(None),
            ..AppBundleUpdatePatch::default()
        },
    )?;
    let mut stopped_services = false;
    match rollback_app_bundle_installation_with_before_switch(&state.app_data_dir, || {
        // Stop the Bun sidecar before renaming `updates/current` <-> `updates/previous`
        // so Windows does not reject the directory rename with ACCESS_DENIED.
        stopped_services = true;
        stop_runtime_services(state);
    }) {
        Ok(bundle_version) => {
            set_app_bundle_update_state(
                &app,
                state,
                AppBundleUpdatePatch {
                    status: Some("installed"),
                    current_bundle_version: Some(Some(bundle_version.clone())),
                    bundle_version: Some(Some(bundle_version)),
                    installed_at: Some(Some(now_iso())),
                    requires_restart: Some(true),
                    error: Some(None),
                    error_code: Some(None),
                    ..AppBundleUpdatePatch::default()
                },
            )?;
            schedule_app_bundle_restart(app);
            operation_guard.commit_pending_restart();
        }
        Err(error) => {
            let restart_result = if stopped_services {
                restart_backend_after_failed_switch(&app, state)
            } else {
                Ok(())
            };
            let error = compose_failed_switch_error(error, stopped_services, restart_result);
            set_app_bundle_update_state(&app, state, app_bundle_error_patch(error, None))?;
        }
    }
    app_bundle_update_state(state)
}

fn update_preferences(state: &DesktopState) -> Result<DesktopUpdatePreferences, String> {
    state
        .update_preferences
        .lock()
        .map_err(|error| error.to_string())
        .map(|preferences| preferences.clone())
}

fn set_shell_update_state(
    app: &AppHandle,
    state: &DesktopState,
    next: DesktopUpdateState,
) -> Result<DesktopUpdateState, String> {
    let next = hydrate_shell_update_state(next, update_preferences(state)?);
    let mut runtime = state
        .shell_update
        .lock()
        .map_err(|error| error.to_string())?;
    runtime.state = next.clone();
    drop(runtime);
    app.emit("desktop:update-state", next.clone())
        .map_err(|error| error.to_string())?;
    Ok(next)
}

fn set_app_bundle_update_state(
    app: &AppHandle,
    state: &DesktopState,
    patch: AppBundleUpdatePatch,
) -> Result<(), String> {
    let current_version = current_app_bundle_version(state);
    let next = {
        let mut runtime = state
            .app_bundle_update
            .lock()
            .map_err(|error| error.to_string())?;
        let next = apply_app_bundle_update_patch(
            &state.app_data_dir,
            current_version,
            runtime.state.clone(),
            patch,
        );
        runtime.state = next.clone();
        next
    };
    app.emit("desktop:app-bundle-update-state", next)
        .map_err(|error| error.to_string())
}

/// Read the active bundle version from the cache DesktopState filled at
/// startup. Never re-resolve here: that verifies every asset in the manifest
/// by hash, and these callers are on the main thread.
fn current_app_bundle_version(state: &DesktopState) -> Option<String> {
    if let Some(version) = installed_client_smoke_current_bundle_version() {
        return Some(version);
    }
    state.active_app_bundle.lock().ok().and_then(|bundle| {
        bundle
            .as_ref()
            .map(|active| active.manifest.bundle_version.clone())
    })
}

fn schedule_app_bundle_restart(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(500));
        if let Some(state) = app.try_state::<DesktopState>() {
            stop_runtime_services(&state);
            state.release_instance_lock();
        }
        if installed_client_update_smoke_external_relaunch_enabled() {
            app.exit(0);
            return;
        }
        app.request_restart();
    });
}

fn stop_runtime_services(state: &DesktopState) {
    if let Ok(mut mcp) = state.mcp.lock() {
        mcp.stop();
    }
    if let Ok(mut backend) = state.backend.lock() {
        backend.stop();
    }
}

fn restart_backend_after_failed_switch(
    app: &AppHandle,
    state: &DesktopState,
) -> Result<(), String> {
    let mut backend = state.backend.lock().map_err(|error| error.to_string())?;
    backend.restart(app.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        app_bundle::{app_bundle_updates_root, AppBundleAsset, AppBundleEntry},
        settings::{default_settings, load_settings},
        update_state::{disabled_update_state, initial_app_bundle_update_state},
    };
    use std::{fs, path::PathBuf};
    use uuid::Uuid;

    fn temp_dir(label: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("geochat-update-flow-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn sample_manifest(
        bundle_version: &str,
        shell_version: &str,
        min_shell: Option<&str>,
        max_shell: Option<&str>,
        requires_shell_update: Option<bool>,
    ) -> AppBundleManifest {
        AppBundleManifest {
            kind: "geochat-app-bundle".to_string(),
            bundle_version: bundle_version.to_string(),
            shell_version: shell_version.to_string(),
            min_shell_version: min_shell.map(str::to_string),
            max_shell_version: max_shell.map(str::to_string),
            requires_shell_update,
            assets: vec![
                AppBundleAsset {
                    path: "backend/backend.bundle.js".to_string(),
                    sha256: "a".repeat(64),
                    url: None,
                },
                AppBundleAsset {
                    path: "renderer/index.html".to_string(),
                    sha256: "b".repeat(64),
                    url: None,
                },
            ],
            backend: AppBundleEntry {
                entry: "backend/backend.bundle.js".to_string(),
            },
            renderer: AppBundleEntry {
                entry: "renderer/index.html".to_string(),
            },
        }
    }

    fn base_shell_state(status: &'static str, available: bool) -> DesktopUpdateState {
        DesktopUpdateState {
            status,
            available,
            current_version: "0.7.0".to_string(),
            update_version: (status == "available").then(|| "0.8.0".to_string()),
            release_name: None,
            release_date: None,
            downloaded: status == "downloaded",
            download_percent: (status == "downloaded").then_some(100.0),
            error: (status == "error").then(|| "network timeout".to_string()),
            error_code: (status == "error").then(|| "network_unavailable".to_string()),
            checked_at: Some("2026-12-08T00:00:00Z".to_string()),
            preferences: default_settings().update_preferences,
        }
    }

    fn base_bundle_state(
        status: &'static str,
        update_available: bool,
    ) -> DesktopAppBundleUpdateState {
        DesktopAppBundleUpdateState {
            status,
            available: true,
            configured: true,
            update_available,
            manifest_url: Some("https://updates.example.test/manifest.json".to_string()),
            current_bundle_version: Some("0.7.0".to_string()),
            bundle_version: Some("0.7.1".to_string()),
            rollback_available: false,
            checked_at: Some("2026-12-08T00:00:00Z".to_string()),
            installed_at: None,
            requires_restart: false,
            error: (status == "error" || status == "blocked")
                .then(|| "App bundle requires a newer shell.".to_string()),
            error_code: if status == "blocked" {
                Some("shell_update_required".to_string())
            } else if status == "error" {
                Some("network_unavailable".to_string())
            } else {
                None
            },
        }
    }

    #[test]
    fn app_bundle_check_transitions_cover_available_not_available_and_blocked() {
        let app_data = temp_dir("check-transitions");
        let base = initial_app_bundle_update_state(&app_data, Some("0.7.0".to_string()));

        // Newer compatible bundle -> available
        let manifest_newer = sample_manifest("0.7.1", "0.7.0", Some("0.6.0"), Some("0.7.x"), None);
        let available_patch = app_bundle_check_result_patch(
            &manifest_newer,
            Some("0.7.0".to_string()),
            "0.7.0",
            "2026-12-08T01:00:00Z".to_string(),
        );
        let state = apply_app_bundle_update_patch(
            &app_data,
            Some("0.7.0".to_string()),
            base.clone(),
            available_patch,
        );
        assert_eq!(state.status, "available");
        assert!(state.update_available);
        assert_eq!(state.bundle_version.as_deref(), Some("0.7.1"));
        assert!(!state.requires_restart);
        assert!(state.error_code.is_none());

        // Same version -> not_available
        let manifest_same = sample_manifest("0.7.0", "0.7.0", Some("0.6.0"), Some("0.7.x"), None);
        let same_patch = app_bundle_check_result_patch(
            &manifest_same,
            Some("0.7.0".to_string()),
            "0.7.0",
            "2026-12-08T01:05:00Z".to_string(),
        );
        let state =
            apply_app_bundle_update_patch(&app_data, Some("0.7.0".to_string()), state, same_patch);
        assert_eq!(state.status, "not_available");
        assert!(!state.update_available);

        // Incompatible shell version -> blocked with shell_update_required
        let manifest_future = sample_manifest("0.8.0", "0.8.0", Some("0.8.0"), Some("0.8.x"), None);
        let blocked_patch = app_bundle_check_result_patch(
            &manifest_future,
            Some("0.7.0".to_string()),
            "0.7.0",
            "2026-12-08T01:10:00Z".to_string(),
        );
        let state = apply_app_bundle_update_patch(
            &app_data,
            Some("0.7.0".to_string()),
            state,
            blocked_patch,
        );
        assert_eq!(state.status, "blocked");
        assert!(!state.update_available);
        assert_eq!(state.error_code.as_deref(), Some("shell_update_required"));

        // Explicit requiresShellUpdate flag -> blocked even when shell version matches
        let manifest_flag = sample_manifest("0.7.2", "0.7.0", None, None, Some(true));
        let flagged_patch = app_bundle_check_result_patch(
            &manifest_flag,
            Some("0.7.0".to_string()),
            "0.7.0",
            "2026-12-08T01:15:00Z".to_string(),
        );
        let state = apply_app_bundle_update_patch(
            &app_data,
            Some("0.7.0".to_string()),
            state,
            flagged_patch,
        );
        assert_eq!(state.status, "blocked");
        assert_eq!(state.error_code.as_deref(), Some("shell_update_required"));

        fs::remove_dir_all(app_data).unwrap();
    }

    #[test]
    fn unified_update_state_prioritizes_shell_and_bundle_recommendations() {
        // Blocked app bundle always requires shell update first
        let blocked = unified_update_state(
            base_shell_state("available", true),
            base_bundle_state("blocked", false),
        );
        assert_eq!(blocked.recommendation, "shell_required_for_app_bundle");
        assert_eq!(blocked.status, "available");
        assert_eq!(blocked.error_code.as_deref(), Some("shell_update_required"));

        // Both available -> shell first
        let both = unified_update_state(
            base_shell_state("available", true),
            base_bundle_state("available", true),
        );
        assert_eq!(both.recommendation, "both_shell_first");
        assert_eq!(both.status, "available");
        assert!(both.message.unwrap().contains("0.8.0"));

        // Only app bundle available
        let bundle_only = unified_update_state(
            base_shell_state("not_available", true),
            base_bundle_state("available", true),
        );
        assert_eq!(bundle_only.recommendation, "app_bundle");
        assert_eq!(bundle_only.status, "available");

        // Only shell available
        let shell_only = unified_update_state(
            base_shell_state("available", true),
            base_bundle_state("not_available", false),
        );
        assert_eq!(shell_only.recommendation, "shell");
        assert_eq!(shell_only.status, "available");

        // Error propagation
        let err = unified_update_state(
            base_shell_state("not_available", true),
            base_bundle_state("error", false),
        );
        assert_eq!(err.recommendation, "error");
        assert_eq!(err.status, "error");
        assert_eq!(err.error_code.as_deref(), Some("network_unavailable"));

        // Checking state
        let checking = unified_update_state(
            base_shell_state("checking", true),
            base_bundle_state("idle", false),
        );
        assert_eq!(checking.recommendation, "none");
        assert_eq!(checking.status, "checking");

        // Up-to-date
        let none = unified_update_state(
            base_shell_state("not_available", true),
            base_bundle_state("not_available", false),
        );
        assert_eq!(none.recommendation, "none");
        assert_eq!(none.status, "not_available");
    }

    #[test]
    fn preference_updates_apply_valid_booleans_and_persist_to_settings() {
        let dir = temp_dir("preferences");
        let settings_path = dir.join("settings.json");
        let mut prefs = default_settings().update_preferences;
        assert!(prefs.auto_check);
        assert!(prefs.auto_download);
        assert!(!prefs.install_on_quit);

        // Partial update + invalid field types ignored
        apply_update_preferences_patch(
            &mut prefs,
            &serde_json::json!({
                "autoCheck": false,
                "autoDownload": "not-a-bool",
                "installOnQuit": true,
                "unknownFlag": true
            }),
        );
        assert!(!prefs.auto_check);
        assert!(prefs.auto_download);
        assert!(prefs.install_on_quit);

        let mut settings = default_settings();
        settings.update_preferences = prefs.clone();
        save_settings(&settings_path, &settings).expect("save updated settings");
        let reloaded = load_settings(&settings_path).expect("reload updated settings");
        assert!(!reloaded.update_preferences.auto_check);
        assert!(reloaded.update_preferences.auto_download);
        assert!(reloaded.update_preferences.install_on_quit);

        let hydrated = hydrate_shell_update_state(
            disabled_update_state(default_settings().update_preferences),
            reloaded.update_preferences,
        );
        assert!(!hydrated.preferences.auto_check);
        assert!(hydrated.preferences.install_on_quit);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn silent_shell_update_check_gates_on_preferences_and_active_operations() {
        let disabled = DesktopUpdatePreferences {
            auto_check: false,
            auto_download: true,
            install_on_quit: false,
        };
        assert!(!should_start_silent_shell_update_check(
            &disabled, "idle", false
        ));

        let enabled = DesktopUpdatePreferences {
            auto_check: true,
            auto_download: true,
            install_on_quit: false,
        };
        assert!(should_start_silent_shell_update_check(
            &enabled, "idle", false
        ));
        assert!(should_start_silent_shell_update_check(
            &enabled, "error", false
        ));
        assert!(!should_start_silent_shell_update_check(
            &enabled, "checking", false
        ));
        assert!(!should_start_silent_shell_update_check(
            &enabled,
            "downloading",
            false
        ));
        assert!(!should_start_silent_shell_update_check(
            &enabled,
            "downloaded",
            true
        ));
        assert!(should_start_silent_shell_update_check(
            &enabled,
            "downloaded",
            false
        ));
    }

    #[test]
    fn error_normalization_maps_shell_and_bundle_errors_to_stable_codes() {
        let cases = [
            (
                "App bundle requires a newer application shell version",
                "shell_update_required",
            ),
            (
                "Ed25519 signature verification failed for manifest",
                "signature_error",
            ),
            (
                "Access denied while renaming bundle directory",
                "permission_denied",
            ),
            (
                "Failed to fetch URL: HTTP 404 Not Found",
                "metadata_missing",
            ),
            (
                "TCP connect timeout while fetching update",
                "network_unavailable",
            ),
            ("Unexpected serialization panic", "unknown"),
        ];

        for (raw, expected_code) in cases {
            let shell_err = shell_update_error_state(
                raw.to_string(),
                Some("0.8.0".to_string()),
                None,
                None,
                "2026-12-08T02:00:00Z".to_string(),
                default_settings().update_preferences,
            );
            assert_eq!(shell_err.status, "error");
            assert!(!shell_err.downloaded);
            assert_eq!(shell_err.download_percent, None);
            assert_eq!(shell_err.error.as_deref(), Some(raw));
            assert_eq!(shell_err.error_code.as_deref(), Some(expected_code));

            let bundle_patch =
                app_bundle_error_patch(raw.to_string(), Some("2026-12-08T02:00:00Z".to_string()));
            assert_eq!(bundle_patch.status, Some("error"));
            assert_eq!(bundle_patch.update_available, Some(false));
            assert_eq!(
                bundle_patch.error_code,
                Some(Some(expected_code.to_string()))
            );
        }
    }

    #[test]
    fn rollback_availability_tracks_previous_manifest_presence() {
        let app_data = temp_dir("rollback-availability");
        let base = initial_app_bundle_update_state(&app_data, Some("0.7.1".to_string()));
        assert!(!base.rollback_available);

        let previous_dir = app_bundle_updates_root(&app_data).join("previous");
        fs::create_dir_all(&previous_dir).unwrap();
        fs::write(previous_dir.join("app-bundle-manifest.json"), b"{}").unwrap();

        let with_rollback = hydrate_app_bundle_update_state_for_paths(
            &app_data,
            Some("0.7.1".to_string()),
            base.clone(),
        );
        assert!(with_rollback.rollback_available);

        fs::remove_dir_all(&previous_dir).unwrap();
        let without_rollback = hydrate_app_bundle_update_state_for_paths(
            &app_data,
            Some("0.7.1".to_string()),
            with_rollback,
        );
        assert!(!without_rollback.rollback_available);

        fs::remove_dir_all(app_data).unwrap();
    }

    #[test]
    fn failure_recovery_composes_restart_errors_and_avoids_stopping_on_early_rollback_errors() {
        // When services were not stopped yet, keep original error verbatim
        assert_eq!(
            compose_failed_switch_error(
                "Manifest signature invalid".to_string(),
                false,
                Err("should be ignored".to_string()),
            ),
            "Manifest signature invalid"
        );

        // When services were stopped and restart succeeded, keep original switch error
        assert_eq!(
            compose_failed_switch_error("Rename permission denied".to_string(), true, Ok(()),),
            "Rename permission denied"
        );

        // When services were stopped and restart ALSO failed, preserve both messages
        let combined = compose_failed_switch_error(
            "Rename permission denied".to_string(),
            true,
            Err("port bind failure".to_string()),
        );
        assert!(combined.contains("Rename permission denied"));
        assert!(combined.contains("Previous backend restart also failed: port bind failure"));
        assert_eq!(normalize_update_error(combined).1, "permission_denied");

        // Early rollback failure (no previous bundle) must NOT invoke before_switch
        let app_data = temp_dir("rollback-early-fail");
        let mut stopped = false;
        let error = rollback_app_bundle_installation_with_before_switch(&app_data, || {
            stopped = true;
        })
        .unwrap_err();
        assert!(
            !stopped,
            "before_switch must not run when rollback preflight fails"
        );
        assert!(error.contains("No previous app bundle is available for rollback"));

        fs::remove_dir_all(app_data).unwrap();
    }

    #[test]
    fn app_bundle_operation_guard_rejects_overlap_and_resets_on_ok_and_error_paths() {
        let runtime = Mutex::new(AppBundleUpdateRuntime::new(base_bundle_state(
            "available",
            true,
        )));
        assert!(!runtime.lock().unwrap().operation_in_progress);

        // Normal return path: rejects overlap while held, then resets on drop.
        {
            let _guard = AppBundleOperationGuard::acquire(&runtime).expect("acquire first guard");
            assert!(runtime.lock().unwrap().operation_in_progress);

            let overlap_error = AppBundleOperationGuard::acquire(&runtime)
                .err()
                .expect("overlapping acquisition must fail");
            assert!(overlap_error.contains("already in progress"));
        }
        assert!(
            !runtime.lock().unwrap().operation_in_progress,
            "guard must reset operation_in_progress on normal scope exit"
        );

        // Error return path: early `?` exit still drops guard and resets flag.
        let run_failing_op = || -> Result<(), String> {
            let _guard = AppBundleOperationGuard::acquire(&runtime)?;
            assert!(runtime.lock().unwrap().operation_in_progress);
            Err("simulated switch failure".to_string())
        };
        assert_eq!(run_failing_op().unwrap_err(), "simulated switch failure");
        assert!(
            !runtime.lock().unwrap().operation_in_progress,
            "guard must reset operation_in_progress on error return"
        );

        // Re-acquisition succeeds after error recovery.
        let _reacquired =
            AppBundleOperationGuard::acquire(&runtime).expect("re-acquire after error path");
        assert!(runtime.lock().unwrap().operation_in_progress);
    }

    #[test]
    fn app_bundle_operation_guard_commit_pending_restart_keeps_lock_until_process_restarts() {
        let runtime = Mutex::new(AppBundleUpdateRuntime::new(base_bundle_state(
            "available",
            true,
        )));

        {
            let guard = AppBundleOperationGuard::acquire(&runtime).expect("acquire guard");
            assert!(runtime.lock().unwrap().operation_in_progress);
            guard.commit_pending_restart();
        }

        assert!(
            runtime.lock().unwrap().operation_in_progress,
            "commit_pending_restart must keep operation_in_progress set after guard drop"
        );

        let overlap_error = AppBundleOperationGuard::acquire(&runtime)
            .err()
            .expect("new operation must be rejected while restart is pending");
        assert!(overlap_error.contains("already in progress"));
    }
}
