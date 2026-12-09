#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod access;
mod app_bundle;
mod app_bundle_protocol;
mod atomic_json_file;
mod commands;
mod credential_broker;
mod credentials;
mod env_config;
mod installed_client_smoke;
mod logging;
mod mcp;
mod problem_bank_cache;
mod renderer_storage;
mod settings;
mod shell_update;
mod sidecar;
mod update_flow;
mod update_state;

use access::{
    access_allows_runtime_use, refresh_runtime_authorization, schedule_silent_access_check,
    stable_device_id,
};
use app_bundle::{resolve_startup_app_bundle, ActiveAppBundle};
use app_bundle_protocol::{
    app_bundle_content_type, app_bundle_protocol_request_path, app_bundle_protocol_response,
    app_bundle_renderer_response, resolve_contained_bundle_asset_path, AppBundleAssetPathError,
};
use commands::access::{check_access, get_access_state};
use commands::app_bundle_update::{
    check_app_bundle_update, get_app_bundle_update_state, install_app_bundle_update,
    rollback_app_bundle_update,
};
use commands::credentials::{
    abort_provider_credential, begin_provider_credential, commit_provider_credential,
    list_provider_credential_metadata, reconcile_provider_credentials, retire_provider_credential,
    CredentialCommandState,
};
use commands::graphics::{get_graphics_preferences, set_graphics_preferences, DesktopGraphicsMode};
use commands::improvement::{
    get_improvement_plan_preferences, set_improvement_plan_preferences,
    upload_improvement_plan_samples,
};
use commands::logging::{
    get_logging_preferences, open_log_directory, set_logging_preferences, write_app_log,
};
use commands::mcp::{get_mcp_status, set_mcp_enabled};
use commands::problem_bank::{
    check_problem_bank_update, clear_problem_bank_cache, download_problem_bank,
    get_problem_bank_cache_state, get_problem_bank_catalog, get_problem_bank_download_states,
    load_problem_bank_page, load_problem_detail, open_problem_bank_cache_directory,
    sync_problem_bank_metadata,
};
use commands::renderer_storage::{
    get_renderer_storage, remove_renderer_storage, set_renderer_storage,
};
use commands::runtime::{get_runtime_info, mark_renderer_ready};
use commands::shell_update::{
    check_all_updates, check_for_updates, download_update, get_update_state, install_update,
    set_update_preferences,
};
use credential_broker::CredentialBrokerRuntime;
use credentials::{CredentialVault, PlatformCredentialStore};
use env_config::configured_string;
use installed_client_smoke::{
    complete_pending_installed_client_update_evidence, installed_client_update_smoke_cli_enabled,
    maybe_run_installed_client_update_smoke, run_installed_client_update_smoke_cli,
};
use mcp::{auto_start_desktop_mcp_requested, DesktopMcpStatus, McpRuntime};
use problem_bank_cache::ProblemBankCacheRuntime;
use renderer_storage::RendererStorage;
use settings::{desktop_database_path, load_settings, DesktopSettings, DesktopUpdatePreferences};
use sidecar::{project_root, should_use_built_backend, start_backend, BackendRuntime};
use std::{
    env, fs,
    fs::{File, OpenOptions},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{http, webview::PageLoadEvent, AppHandle, Manager, RunEvent};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use update_state::{
    initial_app_bundle_update_state, initial_shell_update_state, AppBundleUpdateRuntime,
    ShellUpdateRuntime,
};
use url::Url;
use uuid::Uuid;

const APP_BUNDLE_PROTOCOL: &str = "geochat-bundle";
const APP_INSTANCE_LOCK_NAME: &str = ".geochat-instance.lock";

struct AppInstanceLock {
    file: Option<File>,
}

impl AppInstanceLock {
    fn acquire(app_data_dir: &std::path::Path) -> Result<Self, String> {
        let path = app_data_dir.join(APP_INSTANCE_LOCK_NAME);
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(|error| {
                format!(
                    "Failed to open GeoChat instance lock {}: {error}",
                    path.display()
                )
            })?;
        File::try_lock(&file).map_err(|error| {
            format!(
                "Another GeoChat instance is already using this profile ({}): {error}",
                app_data_dir.display()
            )
        })?;
        Ok(Self { file: Some(file) })
    }

    fn release(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = File::unlock(&file);
            drop(file);
        }
    }
}

impl Drop for AppInstanceLock {
    fn drop(&mut self) {
        self.release();
    }
}

struct DesktopState {
    instance_lock: Mutex<Option<AppInstanceLock>>,
    backend: Mutex<BackendRuntime>,
    mcp: Mutex<McpRuntime>,
    shell_update: Mutex<ShellUpdateRuntime>,
    app_bundle_update: Mutex<AppBundleUpdateRuntime>,
    problem_bank_cache: Mutex<ProblemBankCacheRuntime>,
    renderer_storage: Mutex<RendererStorage>,
    settings_path: PathBuf,
    app_data_dir: PathBuf,
    database_path: PathBuf,
    resource_dir: PathBuf,
    active_app_bundle: Mutex<Option<ActiveAppBundle>>,
    settings: Mutex<DesktopSettings>,
    hardware_acceleration_applied: bool,
    hardware_acceleration_configurable: bool,
    graphics_mode: DesktopGraphicsMode,
    local_backend_auth_token: String,
    runtime_authorized: AtomicBool,
    renderer_ready: AtomicBool,
    silent_shell_update_task_running: AtomicBool,
    update_preferences: Mutex<DesktopUpdatePreferences>,
}

impl DesktopState {
    pub(crate) fn release_instance_lock(&self) {
        let lock = match self.instance_lock.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        if let Some(mut lock) = lock {
            lock.release();
        }
    }
}

fn main() {
    configure_linux_graphics_for_wsl();

    if installed_client_update_smoke_cli_enabled() {
        if let Err(error) = run_installed_client_update_smoke_cli() {
            eprintln!("Installed-client app-bundle update smoke failed: {error}");
            std::process::exit(1);
        }
        return;
    }

    let app = tauri::Builder::default()
        .register_uri_scheme_protocol(APP_BUNDLE_PROTOCOL, handle_app_bundle_protocol_request)
        .plugin(logging::plugin())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .on_page_load(|webview, payload| {
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let app = webview.app_handle().clone();
            if let Some(state) = app.try_state::<DesktopState>() {
                complete_pending_installed_client_update_evidence(&state);
                maybe_run_installed_client_update_smoke(app);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            get_graphics_preferences,
            set_graphics_preferences,
            get_mcp_status,
            set_mcp_enabled,
            get_access_state,
            check_access,
            get_update_state,
            check_for_updates,
            check_all_updates,
            download_update,
            set_update_preferences,
            get_improvement_plan_preferences,
            set_improvement_plan_preferences,
            upload_improvement_plan_samples,
            get_logging_preferences,
            set_logging_preferences,
            open_log_directory,
            write_app_log,
            get_app_bundle_update_state,
            check_app_bundle_update,
            install_app_bundle_update,
            rollback_app_bundle_update,
            get_problem_bank_cache_state,
            get_problem_bank_catalog,
            get_problem_bank_download_states,
            download_problem_bank,
            open_problem_bank_cache_directory,
            clear_problem_bank_cache,
            check_problem_bank_update,
            sync_problem_bank_metadata,
            load_problem_bank_page,
            load_problem_detail,
            get_renderer_storage,
            set_renderer_storage,
            remove_renderer_storage,
            begin_provider_credential,
            commit_provider_credential,
            abort_provider_credential,
            reconcile_provider_credentials,
            retire_provider_credential,
            list_provider_credential_metadata,
            mark_renderer_ready,
            install_update
        ])
        .build(tauri::generate_context!())
        .expect("failed to build GeoChat Tauri shell");
    if let Err(error) = initialize_desktop_app(app.handle()) {
        eprintln!("failed to initialize GeoChat Tauri shell: {error}");
        std::process::exit(1);
    }
    let window_initialized = Arc::new(AtomicBool::new(false));
    app.run(move |app, event| {
        if matches!(event, RunEvent::Exit) {
            if let Some(state) = app.try_state::<DesktopState>() {
                if let Ok(mut mcp) = state.mcp.lock() {
                    mcp.stop();
                }
                if let Ok(mut backend) = state.backend.lock() {
                    backend.stop();
                }
                state.release_instance_lock();
            }
            return;
        }
        if !matches!(event, RunEvent::Ready) {
            return;
        }
        if window_initialized.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Err(error) = initialize_main_window(app) {
            eprintln!("failed to initialize GeoChat main window: {error}");
            app.exit(1);
        }
    });
}

/// WSLg can expose a partial Mesa/Zink device to WebKitGTK. The resulting
/// EGL probe is noisy and may leave the webview without a usable compositor,
/// even though WSLg's software path works reliably. Opt into software Cairo
/// rendering only inside WSL; native Linux and Windows keep their defaults.
#[cfg(target_os = "linux")]
fn configure_linux_graphics_for_wsl() {
    if !is_wsl() {
        return;
    }

    for (name, value) in [
        ("LIBGL_ALWAYS_SOFTWARE", "1"),
        ("GSK_RENDERER", "cairo"),
        ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
    ] {
        if env::var_os(name).is_none() {
            env::set_var(name, value);
        }
    }
}

#[cfg(target_os = "linux")]
fn is_wsl() -> bool {
    env::var_os("WSL_DISTRO_NAME").is_some()
        || fs::read_to_string("/proc/version")
            .map(|version| {
                let normalized = version.to_ascii_lowercase();
                normalized.contains("microsoft") || normalized.contains("wsl")
            })
            .unwrap_or(false)
}

#[cfg(not(target_os = "linux"))]
fn configure_linux_graphics_for_wsl() {}

#[cfg(not(target_os = "linux"))]
fn is_wsl() -> bool {
    false
}

fn initialize_desktop_app(app: &AppHandle) -> Result<(), String> {
    let app_data_dir = desktop_app_data_dir(app)?;
    let resource_dir = app.path().resource_dir().unwrap_or_else(|_| {
        app.path()
            .resolve("../dist", tauri::path::BaseDirectory::Resource)
            .unwrap_or_else(|_| {
                project_root()
                    .unwrap_or_else(|_| app_data_dir.clone())
                    .join("dist")
            })
    });
    fs::create_dir_all(&app_data_dir).map_err(|error| {
        format!(
            "Failed to create app data dir {}: {error}",
            app_data_dir.display()
        )
    })?;
    let instance_lock = AppInstanceLock::acquire(&app_data_dir)?;
    let settings_path = app_data_dir.join("settings.json");
    let database_path = desktop_database_path(&app_data_dir);
    let settings = load_settings(&settings_path)?;
    let (hardware_acceleration_applied, hardware_acceleration_configurable, graphics_mode) =
        initial_graphics_state(&settings);
    logging::configure_logging(&settings.logging_preferences);
    log::info!(target: "geochat::lifecycle", "GeoChat desktop shell is starting");
    let credential_store =
        PlatformCredentialStore::new(&app_data_dir).map_err(|error| error.to_string())?;
    let credential_vault = Arc::new(CredentialVault::new(Arc::new(credential_store)));
    let mut renderer_storage = RendererStorage::load(&app_data_dir)?;
    let credential_state = CredentialCommandState::new(credential_vault.clone(), &app_data_dir);
    credential_state
        .reconcile_startup(&mut renderer_storage)
        .map_err(|error| error.to_string())?;
    let local_backend_auth_token = local_runtime_auth_token();
    let runtime_authorized = access_allows_runtime_use();
    let credential_broker = CredentialBrokerRuntime::start(credential_vault.clone())?;
    // Only activate packaged assets when the runtime actually uses them;
    // ordinary source/Vite development must not inspect stale release output.
    // Resolve once at startup and pass the verified bundle into the sidecar
    // launcher to avoid hashing the entire bundle twice synchronously.
    let active_app_bundle = resolve_startup_app_bundle(
        &app_data_dir,
        &resource_dir,
        env!("CARGO_PKG_VERSION"),
        should_use_built_backend(),
    );
    let backend = start_backend(
        &app_data_dir,
        &resource_dir,
        active_app_bundle.as_ref(),
        &local_backend_auth_token,
        credential_broker,
    )?;
    app.manage(credential_state);
    let shell_update_state = initial_shell_update_state(settings.update_preferences.clone());
    let app_bundle_update_state = initial_app_bundle_update_state(
        &app_data_dir,
        active_app_bundle
            .as_ref()
            .map(|bundle| bundle.manifest.bundle_version.clone()),
    );
    let problem_bank_cache = ProblemBankCacheRuntime::new(app_data_dir.join("problem-bank-cache"))?;
    app.manage(DesktopState {
        instance_lock: Mutex::new(Some(instance_lock)),
        backend: Mutex::new(backend),
        mcp: Mutex::new(McpRuntime::new()),
        shell_update: Mutex::new(ShellUpdateRuntime::new(shell_update_state)),
        app_bundle_update: Mutex::new(AppBundleUpdateRuntime::new(app_bundle_update_state)),
        problem_bank_cache: Mutex::new(problem_bank_cache),
        renderer_storage: Mutex::new(renderer_storage),
        settings_path,
        app_data_dir: app_data_dir.clone(),
        database_path,
        resource_dir: resource_dir.clone(),
        active_app_bundle: Mutex::new(active_app_bundle),
        update_preferences: Mutex::new(settings.update_preferences.clone()),
        settings: Mutex::new(settings),
        hardware_acceleration_applied,
        hardware_acceleration_configurable,
        graphics_mode,
        local_backend_auth_token,
        runtime_authorized: AtomicBool::new(runtime_authorized),
        renderer_ready: AtomicBool::new(false),
        silent_shell_update_task_running: AtomicBool::new(false),
    });
    if let Some(state) = app.try_state::<DesktopState>() {
        state
            .backend
            .lock()
            .map_err(|error| error.to_string())?
            .start_monitor(app.clone());
    }
    if auto_start_desktop_mcp_requested() {
        if let Some(state) = app.try_state::<DesktopState>() {
            let mut mcp = state.mcp.lock().map_err(|error| error.to_string())?;
            mcp.enable(&state);
        }
    }
    schedule_silent_access_check(app.clone());
    update_flow::schedule_silent_shell_update_check(app.clone());
    Ok(())
}

fn initialize_main_window(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window("main").is_none() {
        let state = app
            .try_state::<DesktopState>()
            .ok_or_else(|| "Desktop state is not initialized.".to_string())?;
        let active_app_bundle = state
            .active_app_bundle
            .lock()
            .map_err(|error| error.to_string())?;
        let hardware_acceleration_enabled = state
            .settings
            .lock()
            .map_err(|error| error.to_string())?
            .graphics_preferences
            .hardware_acceleration;
        let mut window_config = app.config().app.windows[0].clone();
        window_config.url = initial_window_url(active_app_bundle.as_ref())?;
        let window_builder = tauri::WebviewWindowBuilder::from_config(app, &window_config)
            .map_err(|error| error.to_string())?
            .incognito(true);
        #[cfg(target_os = "windows")]
        let window_builder = if hardware_acceleration_enabled {
            window_builder
        } else {
            window_builder.additional_browser_args(
                "--disable-gpu --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection",
            )
        };
        let window = window_builder.build().map_err(|error| error.to_string())?;
        apply_linux_hardware_acceleration(&window, hardware_acceleration_enabled)?;
    }
    show_main_window(app);
    Ok(())
}

fn initial_graphics_state(settings: &DesktopSettings) -> (bool, bool, DesktopGraphicsMode) {
    if cfg!(target_os = "macos") {
        return (true, false, DesktopGraphicsMode::SystemManaged);
    }
    if is_wsl() {
        return (false, false, DesktopGraphicsMode::Compatibility);
    }
    (
        settings.graphics_preferences.hardware_acceleration,
        true,
        DesktopGraphicsMode::Configurable,
    )
}

#[cfg(target_os = "linux")]
fn apply_linux_hardware_acceleration(
    window: &tauri::WebviewWindow,
    enabled: bool,
) -> Result<(), String> {
    if is_wsl() {
        return Ok(());
    }
    window
        .with_webview(move |webview| {
            use webkit2gtk::{HardwareAccelerationPolicy, SettingsExt, WebViewExt};
            if let Some(settings) = webview.inner().settings() {
                settings.set_hardware_acceleration_policy(if enabled {
                    HardwareAccelerationPolicy::Always
                } else {
                    HardwareAccelerationPolicy::Never
                });
            }
        })
        .map_err(|error| error.to_string())
}

#[cfg(not(target_os = "linux"))]
fn apply_linux_hardware_acceleration(
    _window: &tauri::WebviewWindow,
    _enabled: bool,
) -> Result<(), String> {
    Ok(())
}

const DEFAULT_DEV_URL: &str = "http://127.0.0.1:1421";

fn initial_window_url(
    active_bundle: Option<&ActiveAppBundle>,
) -> Result<tauri::WebviewUrl, String> {
    if cfg!(debug_assertions) {
        // The dev URL is built here rather than read from tauri.conf.json's
        // devUrl, so a --config override cannot move it. GEOCHAT_DEV_URL lets a
        // second renderer be previewed in the shell without editing this file.
        let dev_url =
            std::env::var("GEOCHAT_DEV_URL").unwrap_or_else(|_| DEFAULT_DEV_URL.to_string());
        return Url::parse(&dev_url)
            .map(tauri::WebviewUrl::External)
            .map_err(|error| error.to_string());
    }
    if let Some(bundle) = active_bundle {
        return Url::parse(&format!(
            "{APP_BUNDLE_PROTOCOL}://localhost/{}",
            bundle.manifest.renderer.entry
        ))
        .map(tauri::WebviewUrl::CustomProtocol)
        .map_err(|error| error.to_string());
    }
    Ok(tauri::WebviewUrl::App("index.html".into()))
}

fn desktop_app_data_dir<R: tauri::Runtime, M: Manager<R>>(app: &M) -> Result<PathBuf, String> {
    if let Some(configured) = configured_string(&[env::var("GEOCHAT_DESKTOP_USER_DATA_DIR").ok()]) {
        return Ok(PathBuf::from(configured));
    }
    app.path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve app data dir: {error}"))
}

fn handle_app_bundle_protocol_request<R: tauri::Runtime>(
    context: tauri::UriSchemeContext<'_, R>,
    request: http::Request<Vec<u8>>,
) -> http::Response<Vec<u8>> {
    let Some(state) = context.app_handle().try_state::<DesktopState>() else {
        return app_bundle_protocol_response(
            http::StatusCode::SERVICE_UNAVAILABLE,
            "text/plain; charset=utf-8",
            b"app state is not ready".to_vec(),
        );
    };
    let Some(request_path) = app_bundle_protocol_request_path(request.uri().path()) else {
        return app_bundle_protocol_response(
            http::StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
            b"invalid app bundle path".to_vec(),
        );
    };
    let active_bundle = state
        .active_app_bundle
        .lock()
        .ok()
        .and_then(|bundle| bundle.clone());
    let Some(bundle) = active_bundle else {
        return app_bundle_protocol_response(
            http::StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            b"active app bundle is unavailable".to_vec(),
        );
    };
    if !bundle
        .manifest
        .assets
        .iter()
        .any(|asset| asset.path == request_path)
    {
        return app_bundle_protocol_response(
            http::StatusCode::FORBIDDEN,
            "text/plain; charset=utf-8",
            b"app bundle asset is not listed in the manifest".to_vec(),
        );
    }
    let asset_path = match resolve_contained_bundle_asset_path(&bundle.root, &request_path) {
        Ok(path) => path,
        Err(AppBundleAssetPathError::EscapesRoot) => {
            return app_bundle_protocol_response(
                http::StatusCode::FORBIDDEN,
                "text/plain; charset=utf-8",
                b"app bundle asset escapes bundle root".to_vec(),
            );
        }
        Err(AppBundleAssetPathError::NotFound) => {
            return app_bundle_protocol_response(
                http::StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                b"app bundle asset was not found".to_vec(),
            );
        }
        Err(AppBundleAssetPathError::Io(error)) => {
            return app_bundle_protocol_response(
                http::StatusCode::INTERNAL_SERVER_ERROR,
                "text/plain; charset=utf-8",
                format!("failed to resolve app bundle asset: {error}").into_bytes(),
            );
        }
    };
    match fs::read(&asset_path) {
        Ok(bytes) if request_path == bundle.manifest.renderer.entry => {
            app_bundle_renderer_response(bytes)
        }
        Ok(bytes) => app_bundle_protocol_response(
            http::StatusCode::OK,
            app_bundle_content_type(&request_path),
            bytes,
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => app_bundle_protocol_response(
            http::StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            b"app bundle asset was not found".to_vec(),
        ),
        Err(error) => app_bundle_protocol_response(
            http::StatusCode::INTERNAL_SERVER_ERROR,
            "text/plain; charset=utf-8",
            format!("failed to read app bundle asset: {error}").into_bytes(),
        ),
    }
}

fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        eprintln!("GeoChat Tauri shell did not find the main window during initialization.");
        return;
    };
    if let Err(error) = window.show() {
        eprintln!("GeoChat Tauri shell failed to show the main window: {error}");
    }
    if let Err(error) = window.set_focus() {
        eprintln!("GeoChat Tauri shell failed to focus the main window: {error}");
    }
}

fn now_iso() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

fn local_runtime_auth_token() -> String {
    if cfg!(debug_assertions) {
        if let Ok(configured) = env::var("GEOCHAT_DESKTOP_BACKEND_AUTH_TOKEN") {
            let trimmed = configured.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    Uuid::new_v4().simple().to_string()
}

#[cfg(test)]
mod tests {
    use super::{
        app_bundle::{AppBundleAsset, AppBundleEntry, AppBundleManifest},
        app_bundle_content_type, app_bundle_protocol_request_path, initial_window_url,
        mcp::auto_start_desktop_mcp_requested_for,
        ActiveAppBundle, AppInstanceLock, DEFAULT_DEV_URL,
    };
    use std::{fs, path::PathBuf};
    use uuid::Uuid;

    #[test]
    fn profile_instance_lock_rejects_a_second_process_owner() {
        let root = std::env::temp_dir().join(format!("geochat-instance-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create profile root");
        let first = AppInstanceLock::acquire(&root).expect("acquire first instance lock");

        let error = AppInstanceLock::acquire(&root)
            .err()
            .expect("second instance must be rejected");

        assert!(error.contains("Another GeoChat instance"));
        drop(first);
        AppInstanceLock::acquire(&root).expect("lock should release with owner");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn release_instance_lock_allows_immediate_reacquisition_before_process_exit() {
        use super::{
            desktop_database_path, initial_app_bundle_update_state, initial_graphics_state,
            initial_shell_update_state, settings::default_settings, AppBundleUpdateRuntime,
            BackendRuntime, DesktopState, McpRuntime, ProblemBankCacheRuntime, RendererStorage,
            ShellUpdateRuntime,
        };
        use std::sync::{atomic::AtomicBool, Mutex};

        let root =
            std::env::temp_dir().join(format!("geochat-instance-release-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create profile root");
        let instance_lock = AppInstanceLock::acquire(&root).expect("acquire instance lock");
        let settings = default_settings();
        let (hardware_acceleration_applied, hardware_acceleration_configurable, graphics_mode) =
            initial_graphics_state(&settings);
        let state = DesktopState {
            instance_lock: Mutex::new(Some(instance_lock)),
            backend: Mutex::new(BackendRuntime::detached("http://127.0.0.1:0".to_string())),
            mcp: Mutex::new(McpRuntime::new()),
            shell_update: Mutex::new(ShellUpdateRuntime::new(initial_shell_update_state(
                settings.update_preferences.clone(),
            ))),
            app_bundle_update: Mutex::new(AppBundleUpdateRuntime::new(
                initial_app_bundle_update_state(&root, None),
            )),
            problem_bank_cache: Mutex::new(
                ProblemBankCacheRuntime::new(root.join("problem-bank-cache"))
                    .expect("init problem bank cache"),
            ),
            renderer_storage: Mutex::new(
                RendererStorage::load(&root).expect("init renderer storage"),
            ),
            settings_path: root.join("settings.json"),
            app_data_dir: root.clone(),
            database_path: desktop_database_path(&root),
            resource_dir: root.clone(),
            active_app_bundle: Mutex::new(None),
            update_preferences: Mutex::new(settings.update_preferences.clone()),
            settings: Mutex::new(settings),
            hardware_acceleration_applied,
            hardware_acceleration_configurable,
            graphics_mode,
            local_backend_auth_token: "test-token".to_string(),
            runtime_authorized: AtomicBool::new(true),
            renderer_ready: AtomicBool::new(false),
            silent_shell_update_task_running: AtomicBool::new(false),
        };

        assert!(
            AppInstanceLock::acquire(&root).is_err(),
            "second lock must fail while DesktopState still holds the lock"
        );

        state.release_instance_lock();
        // Calling release a second time (e.g. during RunEvent::Exit) must remain a safe no-op.
        state.release_instance_lock();

        let reacquired = AppInstanceLock::acquire(&root)
            .expect("second AppInstanceLock::acquire must immediately succeed after release");
        drop(reacquired);
        drop(state);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn app_bundle_protocol_accepts_manifest_relative_paths() {
        assert_eq!(
            app_bundle_protocol_request_path("/renderer/index.html"),
            Some("renderer/index.html".to_string())
        );
        assert_eq!(
            app_bundle_protocol_request_path("/renderer/assets/app%2Dchunk.js"),
            Some("renderer/assets/app-chunk.js".to_string())
        );
    }

    #[test]
    fn app_bundle_protocol_rejects_unsafe_paths() {
        assert_eq!(app_bundle_protocol_request_path("/"), None);
        assert_eq!(
            app_bundle_protocol_request_path("/renderer/../settings.json"),
            None
        );
        assert_eq!(
            app_bundle_protocol_request_path("/renderer\\index.html"),
            None
        );
        assert_eq!(
            app_bundle_protocol_request_path("/renderer/C:%5Cwindows%5Csystem.ini"),
            None
        );
        assert_eq!(app_bundle_protocol_request_path("/renderer/%ZZ"), None);
    }

    #[test]
    fn desktop_debug_mcp_auto_start_is_debug_only_and_opt_in() {
        assert!(!auto_start_desktop_mcp_requested_for(
            true,
            None,
            [] as [&str; 0]
        ));
        assert!(auto_start_desktop_mcp_requested_for(
            true,
            Some("1"),
            [] as [&str; 0]
        ));
        assert!(auto_start_desktop_mcp_requested_for(
            true,
            Some("true"),
            [] as [&str; 0]
        ));
        assert!(auto_start_desktop_mcp_requested_for(true, None, ["--mcp"]));
        assert!(auto_start_desktop_mcp_requested_for(
            true,
            None,
            ["--desktop-mcp"]
        ));
        assert!(!auto_start_desktop_mcp_requested_for(
            false,
            Some("1"),
            ["--mcp"]
        ));
        assert!(!auto_start_desktop_mcp_requested_for(
            true,
            Some("0"),
            ["--not-mcp"]
        ));
    }

    #[test]
    fn app_bundle_protocol_serves_expected_content_types() {
        assert_eq!(
            app_bundle_content_type("renderer/index.html"),
            "text/html; charset=utf-8"
        );
        assert_eq!(
            app_bundle_content_type("renderer/assets/app.js"),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(
            app_bundle_content_type("renderer/assets/app.css"),
            "text/css; charset=utf-8"
        );
    }

    #[test]
    fn debug_window_url_uses_vite_even_when_app_bundle_exists() {
        let active_bundle = ActiveAppBundle {
            root: PathBuf::from("/tmp/geochat-app-bundle"),
            source: "development",
            manifest: AppBundleManifest {
                kind: "geochat-app-bundle".to_string(),
                bundle_version: "0.0.0+test".to_string(),
                shell_version: "0.0.0".to_string(),
                min_shell_version: None,
                max_shell_version: None,
                requires_shell_update: None,
                assets: vec![AppBundleAsset {
                    path: "renderer/index.html".to_string(),
                    sha256: "0".repeat(64),
                    url: None,
                }],
                backend: AppBundleEntry {
                    entry: "backend/backend.bundle.js".to_string(),
                },
                renderer: AppBundleEntry {
                    entry: "renderer/index.html".to_string(),
                },
            },
        };

        let url = initial_window_url(Some(&active_bundle)).expect("initial window URL");

        match url {
            tauri::WebviewUrl::External(url) => {
                assert_eq!(url.as_str(), format!("{DEFAULT_DEV_URL}/"));
            }
            other => panic!("expected Vite dev URL, got {other:?}"),
        }
    }
}
