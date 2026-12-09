use super::{
    manifest::{assert_bundle_asset_url_path, safe_bundle_path, AppBundleAsset, AppBundleManifest},
    sha256_hex,
};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::Duration,
};
use url::Url;

const APP_BUNDLE_ASSET_DOWNLOAD_CONCURRENCY: usize = 16;
const APP_BUNDLE_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const APP_BUNDLE_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const APP_BUNDLE_MAX_REDIRECTS: usize = 5;
const APP_BUNDLE_MAX_ASSET_BYTES: u64 = 64 * 1024 * 1024;

pub(crate) fn download_app_bundle_assets(
    manifest_url: &str,
    manifest: &AppBundleManifest,
    staging_root: &Path,
    reuse_roots: &[PathBuf],
) -> Result<(), String> {
    let client = Arc::new(build_http_client()?);
    let reuse_roots = Arc::<[PathBuf]>::from(reuse_roots.to_vec());
    for chunk in manifest
        .assets
        .chunks(APP_BUNDLE_ASSET_DOWNLOAD_CONCURRENCY)
    {
        let mut handles = Vec::with_capacity(chunk.len());
        for asset in chunk {
            let client = Arc::clone(&client);
            let asset = asset.clone();
            let manifest_url = manifest_url.to_string();
            let staging_root = staging_root.to_path_buf();
            let reuse_roots = Arc::clone(&reuse_roots);
            handles.push(thread::spawn(move || {
                download_app_bundle_asset(
                    &client,
                    &manifest_url,
                    &asset,
                    &staging_root,
                    &reuse_roots,
                )
            }));
        }
        let mut first_error: Option<String> = None;
        for handle in handles {
            let outcome = match handle.join() {
                Ok(result) => result,
                Err(_) => Err("App bundle asset download worker panicked.".to_string()),
            };
            if let Err(error) = outcome {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        if let Some(error) = first_error {
            return Err(error);
        }
    }
    Ok(())
}

pub(crate) fn read_url_bytes(url: &str) -> Result<Vec<u8>, String> {
    let parsed = Url::parse(url).map_err(|error| error.to_string())?;
    validate_app_bundle_download_url(&parsed, allow_insecure_app_bundle_url_schemes())?;
    match parsed.scheme() {
        "file" => read_local_file_bytes(&parsed, url),
        "http" | "https" => {
            let client = build_http_client()?;
            fetch_url_bytes(&client, parsed)
        }
        protocol => Err(format!("Unsupported app bundle URL protocol: {protocol}")),
    }
}

fn allow_insecure_app_bundle_url_schemes() -> bool {
    allow_insecure_app_bundle_url_schemes_for(
        cfg!(debug_assertions),
        cfg!(feature = "installed-client-smoke"),
    )
}

fn allow_insecure_app_bundle_url_schemes_for(
    debug_assertions: bool,
    installed_client_smoke_feature: bool,
) -> bool {
    debug_assertions || installed_client_smoke_feature
}

fn validate_app_bundle_download_url(parsed: &Url, allow_insecure: bool) -> Result<(), String> {
    match parsed.scheme() {
        "https" => Ok(()),
        "http" | "file" if allow_insecure => Ok(()),
        "http" | "file" => Err(format!(
            "Release builds require https:// for app bundle downloads; rejected {} URL.",
            parsed.scheme()
        )),
        protocol => Err(format!("Unsupported app bundle URL protocol: {protocol}")),
    }
}

fn validate_app_bundle_redirect(previous: &Url, next: &Url) -> Result<(), String> {
    if previous.scheme() == "https" && next.scheme() != "https" {
        return Err(format!(
            "Refusing protocol downgrade redirect from {} to {}.",
            previous.scheme(),
            next.scheme()
        ));
    }
    if previous.origin() != next.origin() {
        return Err(format!(
            "Refusing cross-origin redirect from {} to {}.",
            previous.origin().ascii_serialization(),
            next.origin().ascii_serialization()
        ));
    }
    Ok(())
}

fn app_bundle_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= APP_BUNDLE_MAX_REDIRECTS {
            return attempt.error("Too many redirects while fetching app bundle asset.");
        }
        if let Some(previous) = attempt.previous().last() {
            if let Err(reason) = validate_app_bundle_redirect(previous, attempt.url()) {
                return attempt.error(reason);
            }
        }
        attempt.follow()
    })
}

fn build_http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(APP_BUNDLE_CONNECT_TIMEOUT)
        .timeout(APP_BUNDLE_REQUEST_TIMEOUT)
        .redirect(app_bundle_redirect_policy())
        .build()
        .map_err(|error| error.to_string())
}

fn download_app_bundle_asset(
    client: &reqwest::blocking::Client,
    manifest_url: &str,
    asset: &AppBundleAsset,
    staging_root: &Path,
    reuse_roots: &[PathBuf],
) -> Result<(), String> {
    let target = safe_bundle_path(staging_root, &asset.path)?;
    if try_reuse_local_asset(reuse_roots, asset, &target)? {
        return Ok(());
    }
    let asset_url = resolve_app_bundle_asset_url(manifest_url, asset)?;
    let bytes = read_url_bytes_with_client(client, &asset_url)?;
    if sha256_hex(&bytes) != asset.sha256.to_lowercase() {
        return Err(format!("App bundle asset hash mismatch: {}", asset.path));
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(target, bytes).map_err(|error| error.to_string())
}

fn try_reuse_local_asset(
    reuse_roots: &[PathBuf],
    asset: &AppBundleAsset,
    target: &Path,
) -> Result<bool, String> {
    let expected_hash = asset.sha256.to_ascii_lowercase();
    for root in reuse_roots {
        let Ok(candidate) = safe_bundle_path(root, &asset.path) else {
            continue;
        };
        let Ok(metadata) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if !metadata.file_type().is_file() || metadata.len() > APP_BUNDLE_MAX_ASSET_BYTES {
            continue;
        }
        if let (Ok(canonical_root), Ok(canonical_candidate)) =
            (fs::canonicalize(root), fs::canonicalize(&candidate))
        {
            if !canonical_candidate.starts_with(&canonical_root) {
                continue;
            }
        }
        let Ok(bytes) = fs::read(&candidate) else {
            continue;
        };
        if sha256_hex(&bytes) != expected_hash {
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        if fs::hard_link(&candidate, target).is_err() {
            fs::write(target, &bytes).map_err(|error| error.to_string())?;
        }
        return Ok(true);
    }
    Ok(false)
}

fn read_url_bytes_with_client(
    client: &reqwest::blocking::Client,
    url: &str,
) -> Result<Vec<u8>, String> {
    let parsed = Url::parse(url).map_err(|error| error.to_string())?;
    validate_app_bundle_download_url(&parsed, allow_insecure_app_bundle_url_schemes())?;
    match parsed.scheme() {
        "file" => read_local_file_bytes(&parsed, url),
        "http" | "https" => fetch_url_bytes(client, parsed),
        protocol => Err(format!("Unsupported app bundle URL protocol: {protocol}")),
    }
}

fn read_local_file_bytes(parsed: &Url, raw_url: &str) -> Result<Vec<u8>, String> {
    let path = parsed
        .to_file_path()
        .map_err(|_| format!("Invalid file URL: {raw_url}"))?;
    let metadata = fs::metadata(&path).map_err(|error| error.to_string())?;
    if metadata.len() > APP_BUNDLE_MAX_ASSET_BYTES {
        return Err(format!(
            "App bundle asset {raw_url} exceeds maximum allowed size of {APP_BUNDLE_MAX_ASSET_BYTES} bytes."
        ));
    }
    fs::read(path).map_err(|error| error.to_string())
}

fn fetch_url_bytes(client: &reqwest::blocking::Client, url: Url) -> Result<Vec<u8>, String> {
    fetch_url_bytes_with_limit(client, url, APP_BUNDLE_MAX_ASSET_BYTES)
}

fn fetch_url_bytes_with_limit(
    client: &reqwest::blocking::Client,
    url: Url,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let url_text = url.to_string();
    let response = client.get(url).send().map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Failed to fetch app bundle URL {url_text}: HTTP {}",
            response.status()
        ));
    }
    if response
        .content_length()
        .is_some_and(|size| size > max_bytes)
    {
        return Err(format!(
            "App bundle asset {url_text} exceeds maximum allowed size of {max_bytes} bytes."
        ));
    }
    let mut bytes = Vec::new();
    response
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > max_bytes {
        return Err(format!(
            "App bundle asset {url_text} exceeds maximum allowed size of {max_bytes} bytes."
        ));
    }
    Ok(bytes)
}

pub(super) fn resolve_app_bundle_asset_url(
    manifest_url: &str,
    asset: &AppBundleAsset,
) -> Result<String, String> {
    let base = Url::parse(manifest_url).map_err(|error| error.to_string())?;
    let path = asset.url.as_deref().unwrap_or(&asset.path);
    if asset.url.is_some() {
        assert_bundle_asset_url_path(path, &asset.path)?;
    }
    base.join(path)
        .map(|url| url.to_string())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::TcpListener};

    #[test]
    fn release_builds_require_https_for_app_bundle_downloads() {
        assert!(!allow_insecure_app_bundle_url_schemes_for(false, false));
        assert!(allow_insecure_app_bundle_url_schemes_for(true, false));
        assert!(allow_insecure_app_bundle_url_schemes_for(false, true));

        let https = Url::parse("https://updates.example.test/app-bundle-manifest.json").unwrap();
        let http = Url::parse("http://updates.example.test/app-bundle-manifest.json").unwrap();
        let file = Url::parse("file:///tmp/app-bundle-manifest.json").unwrap();

        assert!(validate_app_bundle_download_url(&https, false).is_ok());
        assert!(validate_app_bundle_download_url(&http, false)
            .unwrap_err()
            .contains("require https://"));
        assert!(validate_app_bundle_download_url(&file, false)
            .unwrap_err()
            .contains("require https://"));
        assert!(validate_app_bundle_download_url(&http, true).is_ok());
        assert!(validate_app_bundle_download_url(&file, true).is_ok());
    }

    #[test]
    fn redirect_policy_rejects_cross_origin_and_https_downgrades() {
        let origin = Url::parse("https://updates.example.test/v1/manifest.json").unwrap();
        let same_origin = Url::parse("https://updates.example.test/v2/manifest.json").unwrap();
        let downgrade = Url::parse("http://updates.example.test/v2/manifest.json").unwrap();
        let cross_origin = Url::parse("https://evil.example.test/v2/manifest.json").unwrap();

        assert!(validate_app_bundle_redirect(&origin, &same_origin).is_ok());
        assert!(validate_app_bundle_redirect(&origin, &downgrade)
            .unwrap_err()
            .contains("protocol downgrade"));
        assert!(validate_app_bundle_redirect(&origin, &cross_origin)
            .unwrap_err()
            .contains("cross-origin"));
    }

    #[test]
    fn fetch_rejects_oversized_assets() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0_u8; 1024];
            let _ = stream.read(&mut request);
            let body = vec![b'x'; 256];
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&body);
        });

        let client = build_http_client().unwrap();
        let url = Url::parse(&format!("http://{address}/asset.bin")).unwrap();
        let error = fetch_url_bytes_with_limit(&client, url, 128).unwrap_err();
        server.join().unwrap();
        assert!(error.contains("exceeds maximum allowed size"));
    }

    #[test]
    fn incremental_download_reuses_unchanged_local_assets_without_http() {
        use crate::app_bundle::manifest::AppBundleEntry;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = std::env::temp_dir().join(format!(
            "geochat-incremental-bundle-{}",
            uuid::Uuid::new_v4()
        ));
        let existing_root = root.join("existing");
        let staging_root = root.join("staging");
        fs::create_dir_all(existing_root.join("vendor/geogebra")).unwrap();
        fs::create_dir_all(existing_root.join("backend")).unwrap();
        fs::create_dir_all(existing_root.join("renderer")).unwrap();
        fs::create_dir_all(&staging_root).unwrap();

        let vendor_bytes = b"unchanged-46mb-geogebra-vendor-payload".to_vec();
        let updated_backend_bytes = b"new-backend-v2".to_vec();
        let renderer_bytes = b"<html>unchanged</html>".to_vec();

        fs::write(existing_root.join("vendor/geogebra/web.js"), &vendor_bytes).unwrap();
        fs::write(existing_root.join("backend/backend.bundle.js"), b"old-v1").unwrap();
        fs::write(existing_root.join("renderer/index.html"), &renderer_bytes).unwrap();

        let manifest = AppBundleManifest {
            kind: "geochat-app-bundle".to_string(),
            bundle_version: "0.7.1".to_string(),
            shell_version: "0.7.0".to_string(),
            min_shell_version: None,
            max_shell_version: None,
            requires_shell_update: None,
            assets: vec![
                AppBundleAsset {
                    path: "vendor/geogebra/web.js".to_string(),
                    sha256: sha256_hex(&vendor_bytes),
                    url: None,
                },
                AppBundleAsset {
                    path: "backend/backend.bundle.js".to_string(),
                    sha256: sha256_hex(&updated_backend_bytes),
                    url: None,
                },
                AppBundleAsset {
                    path: "renderer/index.html".to_string(),
                    sha256: sha256_hex(&renderer_bytes),
                    url: None,
                },
            ],
            backend: AppBundleEntry {
                entry: "backend/backend.bundle.js".to_string(),
            },
            renderer: AppBundleEntry {
                entry: "renderer/index.html".to_string(),
            },
        };

        // HTTP server expects ONLY ONE request (for backend/backend.bundle.js).
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let requests_server = Arc::clone(&requests);
        let expected_body = updated_backend_bytes.clone();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            requests_server.fetch_add(1, Ordering::SeqCst);
            let mut request = [0_u8; 2048];
            let count = stream.read(&mut request).unwrap();
            let request_text = String::from_utf8_lossy(&request[..count]);
            assert!(
                request_text.starts_with("GET /backend/backend.bundle.js "),
                "unexpected HTTP request: {request_text}"
            );
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                expected_body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&expected_body);
        });

        let manifest_url = format!("http://{address}/app-bundle-manifest.json");
        download_app_bundle_assets(&manifest_url, &manifest, &staging_root, &[existing_root])
            .unwrap();
        server.join().unwrap();

        assert_eq!(requests.load(Ordering::SeqCst), 1);
        assert_eq!(
            fs::read(staging_root.join("vendor/geogebra/web.js")).unwrap(),
            vendor_bytes
        );
        assert_eq!(
            fs::read(staging_root.join("backend/backend.bundle.js")).unwrap(),
            updated_backend_bytes
        );
        assert_eq!(
            fs::read(staging_root.join("renderer/index.html")).unwrap(),
            renderer_bytes
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_download_joins_all_chunk_workers_before_returning_err() {
        use crate::app_bundle::manifest::AppBundleEntry;
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            mpsc,
        };

        let root = std::env::temp_dir().join(format!(
            "geochat-download-join-all-{}",
            uuid::Uuid::new_v4()
        ));
        let staging_root = root.join("staging");
        fs::create_dir_all(&staging_root).unwrap();

        let slow_bytes = b"slow-worker-payload-written-before-err-returns".to_vec();
        let manifest = AppBundleManifest {
            kind: "geochat-app-bundle".to_string(),
            bundle_version: "0.7.1".to_string(),
            shell_version: "0.7.0".to_string(),
            min_shell_version: None,
            max_shell_version: None,
            requires_shell_update: None,
            assets: vec![
                AppBundleAsset {
                    path: "backend/fast-fail.js".to_string(),
                    sha256: sha256_hex(b"never-served"),
                    url: None,
                },
                AppBundleAsset {
                    path: "renderer/slow-ok.js".to_string(),
                    sha256: sha256_hex(&slow_bytes),
                    url: None,
                },
            ],
            backend: AppBundleEntry {
                entry: "backend/fast-fail.js".to_string(),
            },
            renderer: AppBundleEntry {
                entry: "renderer/slow-ok.js".to_string(),
            },
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let slow_response_completed = Arc::new(AtomicBool::new(false));
        let slow_response_completed_server = Arc::clone(&slow_response_completed);
        let slow_body = slow_bytes.clone();

        let server = thread::spawn(move || {
            let (fast_done_tx, fast_done_rx) = mpsc::channel::<()>();
            let fast_done_rx = Arc::new(std::sync::Mutex::new(fast_done_rx));
            let mut handlers = Vec::with_capacity(2);
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let fast_done_tx = fast_done_tx.clone();
                let fast_done_rx = Arc::clone(&fast_done_rx);
                let slow_response_completed_server = Arc::clone(&slow_response_completed_server);
                let slow_body = slow_body.clone();
                handlers.push(thread::spawn(move || {
                    let mut request = [0_u8; 2048];
                    let count = stream.read(&mut request).unwrap();
                    let request_text = String::from_utf8_lossy(&request[..count]);
                    if request_text.starts_with("GET /backend/fast-fail.js ") {
                        let response = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(response.as_bytes());
                        let _ = stream.flush();
                        drop(stream);
                        let _ = fast_done_tx.send(());
                    } else if request_text.starts_with("GET /renderer/slow-ok.js ") {
                        let _ = fast_done_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(5));
                        thread::sleep(Duration::from_millis(80));
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            slow_body.len()
                        );
                        let _ = stream.write_all(header.as_bytes());
                        let _ = stream.write_all(&slow_body);
                        let _ = stream.flush();
                        slow_response_completed_server.store(true, Ordering::SeqCst);
                    } else {
                        panic!("unexpected HTTP request: {request_text}");
                    }
                }));
            }
            for handler in handlers {
                handler.join().unwrap();
            }
        });

        let manifest_url = format!("http://{address}/app-bundle-manifest.json");
        let error =
            download_app_bundle_assets(&manifest_url, &manifest, &staging_root, &[]).unwrap_err();
        assert!(error.contains("404"), "unexpected error: {error}");

        // Verify the sibling worker fully settled and wrote its staged file BEFORE
        // download_app_bundle_assets returned Err, so cleanup cannot race with it.
        assert!(
            slow_response_completed.load(Ordering::SeqCst),
            "sibling worker response must finish before returning Err"
        );
        assert_eq!(
            fs::read(staging_root.join("renderer/slow-ok.js")).unwrap(),
            slow_bytes,
            "sibling worker must finish staging its file before returning Err"
        );
        fs::remove_dir_all(&staging_root).unwrap();
        server.join().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
