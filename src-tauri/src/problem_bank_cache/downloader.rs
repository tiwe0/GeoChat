use super::{
    catalog::PageLoadContext,
    manifest::{
        parse_dataset_manifest, parse_facets_index, parse_problem_bank_detail_index,
        parse_problem_bank_index, parse_problem_bank_page, parse_release_manifest,
        parse_root_manifest, resolve_url, safe_join_within, sha256_hex, validate_artifact_id,
        validate_bank_slug, validate_record_shard, validate_release_id, CheckedRelease,
        CoreArtifacts, ReleaseManifest,
    },
    state::{atomic_write_bytes, replace_file},
};
use reqwest::header::{CONTENT_RANGE, RANGE};
use reqwest::{blocking::Client, StatusCode};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::Path,
    sync::OnceLock,
    thread,
    time::Duration,
};
use url::Url;

pub(super) const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;
pub(super) const MAX_CORE_INDEX_BYTES: u64 = 16 * 1024 * 1024;
pub(super) const MAX_RECORD_SHARD_BYTES: u64 = 64 * 1024 * 1024;
const PROBLEM_BANK_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const PROBLEM_BANK_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const PROBLEM_BANK_MAX_REDIRECTS: usize = 5;

pub(super) struct DownloadProgress {
    pub(super) phase: String,
    pub(super) completed_items: u64,
    pub(super) total_items: u64,
    pub(super) downloaded_bytes: u64,
    pub(super) total_bytes: u64,
}

pub(super) struct ArtifactExpectation<'a> {
    pub(super) max_bytes: u64,
    pub(super) label: &'a str,
    pub(super) byte_size: Option<u64>,
    pub(super) sha256: Option<&'a str>,
}

pub(super) fn check_remote_release(manifest_url: &str) -> Result<CheckedRelease, String> {
    let root_manifest_bytes = fetch_with_retry(manifest_url)?;
    let root_manifest = parse_root_manifest(&root_manifest_bytes)?;
    let release = root_manifest
        .releases
        .into_iter()
        .find(|release| release.id == root_manifest.current_release_id)
        .ok_or_else(|| {
            "manifest_invalid: currentReleaseId has no matching release entry.".to_string()
        })?;
    let release_url = resolve_url(manifest_url, &release.manifest_url)?;
    let release_manifest_bytes = fetch_with_retry(release_url.as_str())?;
    let release_manifest = parse_release_manifest(&release_manifest_bytes, &release)?;
    Ok(CheckedRelease {
        root_manifest_bytes,
        release_manifest_bytes,
        release_manifest,
        release,
    })
}

pub(super) fn fetch_core_artifacts(
    manifest_url: &str,
    checked: &CheckedRelease,
) -> Result<CoreArtifacts, String> {
    let problem_bank_index_url = resolve_url(
        manifest_url,
        &checked.release_manifest.problem_banks.index_url,
    )?;
    let facets_url = resolve_url(manifest_url, &checked.release_manifest.indexes.facets_url)?;
    let problem_bank_index_bytes = fetch_bounded_with_retry(
        problem_bank_index_url.as_str(),
        MAX_CORE_INDEX_BYTES,
        "core index",
    )?;
    let facets_bytes =
        fetch_bounded_with_retry(facets_url.as_str(), MAX_CORE_INDEX_BYTES, "facets index")?;
    parse_problem_bank_index(&problem_bank_index_bytes, &checked.release.id)?;
    parse_facets_index(&facets_bytes, &checked.release.id)?;
    Ok(CoreArtifacts {
        problem_bank_index_bytes,
        facets_bytes,
    })
}

fn fetch_with_retry(url: &str) -> Result<Vec<u8>, String> {
    fetch_bounded_with_retry(url, MAX_MANIFEST_BYTES, "manifest")
}

fn shared_http_client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Result<Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .user_agent("GeoChat-Desktop/problem-bank-cache")
                .connect_timeout(PROBLEM_BANK_CONNECT_TIMEOUT)
                .timeout(PROBLEM_BANK_REQUEST_TIMEOUT)
                .redirect(problem_bank_redirect_policy())
                .build()
                .map_err(|error| {
                    format!("network_unavailable: failed to create HTTP client: {error}")
                })
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn problem_bank_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= PROBLEM_BANK_MAX_REDIRECTS {
            return attempt.error("Too many redirects while fetching problem bank artifact.");
        }
        if let Some(previous) = attempt.previous().last() {
            if let Err(reason) = validate_problem_bank_redirect(previous, attempt.url()) {
                return attempt.error(reason);
            }
        }
        attempt.follow()
    })
}

pub(super) fn validate_problem_bank_redirect(previous: &Url, next: &Url) -> Result<(), String> {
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

fn fetch_bounded_with_retry(url: &str, max_bytes: u64, label: &str) -> Result<Vec<u8>, String> {
    let client = shared_http_client()?;
    let mut last_error = None;
    for (index, delay) in [0_u64, 250, 750, 1_500].into_iter().enumerate() {
        if delay > 0 {
            thread::sleep(Duration::from_millis(delay));
        }
        match client.get(url).send() {
            Ok(response) if response.status().is_success() => {
                if response
                    .content_length()
                    .is_some_and(|size| size > max_bytes)
                {
                    return Err(format!(
                        "integrity_error: {label} response from {url} exceeds {max_bytes} bytes"
                    ));
                }
                let mut bytes = Vec::new();
                response
                    .take(max_bytes + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|error| {
                        format!("network_unavailable: failed to read {url}: {error}")
                    })?;
                if bytes.len() as u64 > max_bytes {
                    return Err(format!(
                        "integrity_error: {label} response from {url} exceeds {max_bytes} bytes"
                    ));
                }
                return Ok(bytes);
            }
            Ok(response) if should_retry(response.status()) && index < 3 => {
                last_error = Some(format!("HTTP {}", response.status()));
            }
            Ok(response) => {
                return Err(format!(
                    "network_unavailable: request to {url} failed with HTTP {}",
                    response.status()
                ));
            }
            Err(error) if index < 3 => last_error = Some(error.to_string()),
            Err(error) => {
                return Err(format!(
                    "network_unavailable: request to {url} failed: {error}"
                ));
            }
        }
    }
    Err(format!(
        "network_unavailable: request to {url} failed after retries: {}",
        last_error.unwrap_or_else(|| "unknown network error".to_string())
    ))
}

fn should_retry(status: StatusCode) -> bool {
    status.is_server_error()
        || status == StatusCode::REQUEST_TIMEOUT
        || status == StatusCode::TOO_MANY_REQUESTS
}

pub(super) fn download_problem_bank_files(
    context: &PageLoadContext,
    bank_slug: &str,
    mut report: impl FnMut(DownloadProgress) -> Result<(), String>,
) -> Result<(), String> {
    validate_bank_slug(bank_slug)?;
    validate_release_id(&context.active.release_id)?;
    let release_dir = safe_join_within(
        &context.root.join("releases"),
        &[&context.active.release_id],
    )?;
    let catalog_bytes = fs::read(safe_join_within(
        &release_dir,
        &["problem-banks", "index.json"],
    )?)
    .map_err(|error| {
        format!("integrity_error: failed to read cached problem-bank index: {error}")
    })?;
    let catalog = parse_problem_bank_index(&catalog_bytes, &context.active.release_id)?;
    let bank = catalog
        .banks
        .into_iter()
        .find(|bank| bank.bank_slug == bank_slug)
        .ok_or_else(|| {
            "integrity_error: requested problem bank is not in the active catalog.".to_string()
        })?;
    let release_manifest_bytes = fs::read(safe_join_within(&release_dir, &["manifest.json"])?)
        .map_err(|error| {
            format!("integrity_error: failed to read cached release manifest: {error}")
        })?;
    let release_manifest: ReleaseManifest = serde_json::from_slice(&release_manifest_bytes)
        .map_err(|error| format!("integrity_error: cached release manifest is invalid: {error}"))?;
    if release_manifest.release_id != context.active.release_id {
        return Err(
            "integrity_error: cached release manifest identity does not match.".to_string(),
        );
    }
    let dataset = release_manifest
        .datasets
        .iter()
        .find(|dataset| {
            dataset.dataset_slug == bank_slug
                || bank.dataset_id.as_deref() == Some(dataset.dataset_id.as_str())
        })
        .ok_or_else(|| {
            "manifest_invalid: release manifest has no dataset for the requested problem bank."
                .to_string()
        })?;
    let dataset_slug = dataset.dataset_slug.clone();
    validate_artifact_id(&dataset_slug, "dataset slug")?;

    let bank_index_path =
        safe_join_within(&release_dir, &["problem-banks", bank_slug, "index.json"])?;
    let bank_index_bytes = load_or_download_resumable(
        &context.manifest_url,
        &bank.index_url,
        &bank_index_path,
        ArtifactExpectation {
            max_bytes: MAX_CORE_INDEX_BYTES,
            label: "problem-bank detail index",
            byte_size: None,
            sha256: None,
        },
        |bytes| {
            parse_problem_bank_detail_index(bytes, &context.active.release_id, bank_slug)
                .map(|_| ())
        },
    )?;
    let bank_index =
        parse_problem_bank_detail_index(&bank_index_bytes, &context.active.release_id, bank_slug)?;

    let dataset_manifest_path =
        safe_join_within(&release_dir, &["datasets", &dataset_slug, "manifest.json"])?;
    let dataset_manifest_bytes = load_or_download_resumable(
        &context.manifest_url,
        &dataset.manifest_url,
        &dataset_manifest_path,
        ArtifactExpectation {
            max_bytes: MAX_CORE_INDEX_BYTES,
            label: "dataset manifest",
            byte_size: None,
            sha256: None,
        },
        |bytes| {
            parse_dataset_manifest(bytes, &context.active.release_id, &dataset_slug).map(|_| ())
        },
    )?;
    let dataset_manifest = parse_dataset_manifest(
        &dataset_manifest_bytes,
        &context.active.release_id,
        &dataset_slug,
    )?;
    let total_items = (bank_index.pages.len() + dataset_manifest.record_shards.len()) as u64;
    let total_bytes = bank_index
        .pages
        .iter()
        .map(|page| page.byte_size)
        .chain(
            dataset_manifest
                .record_shards
                .iter()
                .map(|shard| shard.byte_size),
        )
        .sum();
    let mut completed_items = 0_u64;
    let mut downloaded_bytes = 0_u64;
    report(DownloadProgress {
        phase: "pages".to_string(),
        completed_items,
        total_items,
        downloaded_bytes,
        total_bytes,
    })?;

    for page in &bank_index.pages {
        validate_artifact_id(&page.id, "problem-bank page id")?;
        let page_file = format!("{}.json", page.id);
        let page_path = safe_join_within(
            &release_dir,
            &["problem-banks", bank_slug, "problems", &page_file],
        )?;
        load_or_download_resumable(
            &context.manifest_url,
            &page.url,
            &page_path,
            ArtifactExpectation {
                max_bytes: MAX_CORE_INDEX_BYTES,
                label: "problem-bank page",
                byte_size: Some(page.byte_size),
                sha256: Some(&page.sha256),
            },
            |bytes| {
                parse_problem_bank_page(bytes, &context.active.release_id, bank_slug, page.rows)
                    .map(|_| ())
            },
        )?;
        completed_items += 1;
        downloaded_bytes += page.byte_size;
        report(DownloadProgress {
            phase: "pages".to_string(),
            completed_items,
            total_items,
            downloaded_bytes,
            total_bytes,
        })?;
    }

    for shard in &dataset_manifest.record_shards {
        validate_artifact_id(&shard.id, "problem record shard id")?;
        let shard_file = format!("{}.jsonl", shard.id);
        let shard_path = safe_join_within(&release_dir, &["records", &dataset_slug, &shard_file])?;
        load_or_download_resumable(
            &context.manifest_url,
            &shard.url,
            &shard_path,
            ArtifactExpectation {
                max_bytes: MAX_RECORD_SHARD_BYTES,
                label: "problem record shard",
                byte_size: Some(shard.byte_size),
                sha256: Some(&shard.sha256),
            },
            |bytes| validate_record_shard(bytes, shard.rows),
        )?;
        completed_items += 1;
        downloaded_bytes += shard.byte_size;
        report(DownloadProgress {
            phase: "records".to_string(),
            completed_items,
            total_items,
            downloaded_bytes,
            total_bytes,
        })?;
    }
    Ok(())
}

pub(super) fn load_or_fetch_artifact(
    manifest_url: &str,
    artifact_url: &str,
    cache_path: &Path,
    max_bytes: u64,
    label: &str,
    expected_bytes: Option<u64>,
    expected_sha256: Option<&str>,
) -> Result<Vec<u8>, String> {
    if let Ok(bytes) = fs::read(cache_path) {
        if verify_artifact(&bytes, label, expected_bytes, expected_sha256).is_ok() {
            return Ok(bytes);
        }
        log::warn!(target: "geochat::problem_bank", "Discarding invalid cached {label}: {}", cache_path.display());
        let _ = fs::remove_file(cache_path);
    }
    let url = resolve_url(manifest_url, artifact_url)?;
    let bytes = fetch_bounded_with_retry(url.as_str(), max_bytes, label)?;
    verify_artifact(&bytes, label, expected_bytes, expected_sha256)?;
    atomic_write_bytes(cache_path, &bytes)?;
    Ok(bytes)
}

pub(super) fn load_or_download_resumable(
    manifest_url: &str,
    artifact_url: &str,
    cache_path: &Path,
    expected: ArtifactExpectation<'_>,
    validate: impl Fn(&[u8]) -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    let ArtifactExpectation {
        max_bytes,
        label,
        byte_size: expected_bytes,
        sha256: expected_sha256,
    } = expected;
    if let Ok(bytes) = fs::read(cache_path) {
        if verify_artifact(&bytes, label, expected_bytes, expected_sha256).is_ok()
            && validate(&bytes).is_ok()
        {
            return Ok(bytes);
        }
        log::warn!(target: "geochat::problem_bank", "Discarding invalid cached {label}: {}", cache_path.display());
        let _ = fs::remove_file(cache_path);
    }
    let parent = cache_path
        .parent()
        .ok_or_else(|| "Problem bank cache path has no parent directory.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("permission_denied: failed to create cache directory: {error}"))?;
    let part_path = cache_path.with_file_name(format!(
        "{}.part",
        cache_path.file_name().unwrap_or_default().to_string_lossy()
    ));
    if part_path
        .metadata()
        .is_ok_and(|metadata| metadata.len() > expected_bytes.unwrap_or(max_bytes))
    {
        fs::remove_file(&part_path).map_err(|error| {
            format!("permission_denied: failed to reset oversized partial download: {error}")
        })?;
    }
    let url = resolve_url(manifest_url, artifact_url)?;
    let client = shared_http_client()?;
    let mut last_error = None;

    for (attempt, delay) in [0_u64, 250, 750, 1_500].into_iter().enumerate() {
        if delay > 0 {
            thread::sleep(Duration::from_millis(delay));
        }
        let existing_bytes = part_path
            .metadata()
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        let mut request = client.get(url.as_str());
        if existing_bytes > 0 {
            request = request.header(RANGE, format!("bytes={existing_bytes}-"));
        }
        let response = match request.send() {
            Ok(response) => response,
            Err(error) if attempt < 3 => {
                last_error = Some(error.to_string());
                continue;
            }
            Err(error) => {
                return Err(format!(
                    "network_unavailable: request to {url} failed: {error}"
                ));
            }
        };
        let status = response.status();
        if status == StatusCode::RANGE_NOT_SATISFIABLE && existing_bytes > 0 {
            let bytes = fs::read(&part_path).map_err(|error| {
                format!("integrity_error: failed to read partial {label}: {error}")
            })?;
            if verify_artifact(&bytes, label, expected_bytes, expected_sha256).is_ok()
                && validate(&bytes).is_ok()
            {
                replace_file(&part_path, cache_path)?;
                return Ok(bytes);
            }
            fs::remove_file(&part_path).map_err(|error| {
                format!("permission_denied: failed to reset partial {label}: {error}")
            })?;
            last_error = Some(format!("HTTP {status} with an incomplete partial file"));
            continue;
        }
        if !status.is_success() {
            if should_retry(status) && attempt < 3 {
                last_error = Some(format!("HTTP {status}"));
                continue;
            }
            return Err(format!(
                "network_unavailable: request to {url} failed with HTTP {status}"
            ));
        }

        let append = existing_bytes > 0 && status == StatusCode::PARTIAL_CONTENT;
        if append {
            let expected_prefix = format!("bytes {existing_bytes}-");
            let range_matches = response
                .headers()
                .get(CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.starts_with(&expected_prefix));
            if !range_matches {
                fs::remove_file(&part_path).map_err(|error| {
                    format!("permission_denied: failed to reset partial {label}: {error}")
                })?;
                last_error = Some("server returned an invalid Content-Range".to_string());
                continue;
            }
        }
        let write_offset = if append { existing_bytes } else { 0 };
        let response_bytes = response.content_length();
        let response_total = response_bytes.map(|size| write_offset.saturating_add(size));
        if response_total.is_some_and(|size| size > max_bytes)
            || expected_bytes.is_some_and(|size| response_total.is_some_and(|total| total > size))
        {
            return Err(format!(
                "integrity_error: {label} response from {url} exceeds the expected size"
            ));
        }
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(&part_path)
            .map_err(|error| {
                format!("permission_denied: failed to open partial {label}: {error}")
            })?;
        let mut limited = response.take(max_bytes.saturating_sub(write_offset) + 1);
        let mut buffer = [0_u8; 64 * 1024];
        let mut written = write_offset;
        let copy_result = (|| -> Result<(), String> {
            loop {
                let count = limited.read(&mut buffer).map_err(|error| {
                    format!("network_unavailable: failed to read {url}: {error}")
                })?;
                if count == 0 {
                    break;
                }
                written = written.saturating_add(count as u64);
                if written > max_bytes || expected_bytes.is_some_and(|size| written > size) {
                    return Err(format!(
                        "integrity_error: {label} response from {url} exceeds the expected size"
                    ));
                }
                file.write_all(&buffer[..count]).map_err(|error| {
                    format!("permission_denied: failed to write partial {label}: {error}")
                })?;
            }
            file.sync_all().map_err(|error| {
                format!("permission_denied: failed to sync partial {label}: {error}")
            })
        })();
        if let Err(error) = copy_result {
            if error.starts_with("network_unavailable:") && attempt < 3 {
                last_error = Some(error);
                continue;
            }
            return Err(error);
        }
        if response_total.is_some_and(|total| total != written) {
            last_error = Some(format!(
                "response ended at {written} of {response_total:?} bytes"
            ));
            if attempt < 3 {
                continue;
            }
        }
        let bytes = fs::read(&part_path)
            .map_err(|error| format!("integrity_error: failed to read partial {label}: {error}"))?;
        match verify_artifact(&bytes, label, expected_bytes, expected_sha256)
            .and_then(|_| validate(&bytes))
        {
            Ok(()) => {
                replace_file(&part_path, cache_path)?;
                return Ok(bytes);
            }
            Err(error) if attempt < 3 => {
                last_error = Some(error);
            }
            Err(error) => return Err(error),
        }
    }
    Err(format!(
        "network_unavailable: request to {url} failed after retries: {}",
        last_error.unwrap_or_else(|| "unknown network error".to_string())
    ))
}

fn verify_artifact(
    bytes: &[u8],
    label: &str,
    expected_bytes: Option<u64>,
    expected_sha256: Option<&str>,
) -> Result<(), String> {
    if expected_bytes.is_some_and(|size| size != bytes.len() as u64) {
        return Err(format!(
            "integrity_error: {label} byte size does not match."
        ));
    }
    if expected_sha256.is_some_and(|digest| !digest.eq_ignore_ascii_case(&sha256_hex(bytes))) {
        return Err(format!("integrity_error: {label} checksum does not match."));
    }
    Ok(())
}
