use super::{
    downloader::{load_or_fetch_artifact, MAX_CORE_INDEX_BYTES, MAX_RECORD_SHARD_BYTES},
    manifest::{
        parse_facets_index, parse_problem_bank_detail_index, parse_problem_bank_index,
        parse_problem_bank_page, parse_release_manifest, safe_join_within, sha256_hex,
        validate_artifact_id, validate_bank_slug, validate_release_id, CachedProblemLookup,
        CheckedRelease, CoreArtifacts, ReleaseManifest, SUPPORTED_SCHEMA_VERSION,
    },
    state::{atomic_write_json, load_active_release, write_synced, ActiveRelease},
};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
};
use url::Url;
use uuid::Uuid;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopProblemBankCatalog {
    pub(crate) release_id: String,
    pub(crate) channel: String,
    pub(crate) cloud_base_url: String,
    pub(crate) banks: Vec<DesktopProblemBankSummary>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopProblemBankSummary {
    pub(crate) bank_id: String,
    pub(crate) bank_slug: String,
    pub(crate) title: String,
    pub(crate) description: Option<String>,
    pub(crate) kind: String,
    pub(crate) problem_count: u64,
    pub(crate) dataset_id: Option<String>,
    pub(crate) reuse_policy: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopProblemBankPage {
    pub(crate) release_id: String,
    pub(crate) bank_slug: String,
    pub(crate) cursor: String,
    pub(crate) next_cursor: Option<String>,
    pub(crate) items: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DesktopProblemDetail {
    pub(crate) release_id: String,
    pub(crate) bank_slug: String,
    pub(crate) problem: serde_json::Value,
}

pub(super) struct PageLoadContext {
    pub(super) root: PathBuf,
    pub(super) manifest_url: String,
    pub(super) active: ActiveRelease,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InstalledRelease {
    schema_version: String,
    release_id: String,
    channel: String,
    root_manifest_sha256: String,
    release_manifest_sha256: String,
    installed_at: String,
}

pub(super) fn install_checked_release(
    root: &Path,
    checked: &CheckedRelease,
    core_artifacts: &CoreArtifacts,
    activated_at: &str,
) -> Result<(), String> {
    let staging = root
        .join("staging")
        .join(format!("{}-{}", checked.release.id, Uuid::new_v4()));
    fs::create_dir_all(&staging).map_err(|error| {
        format!("permission_denied: failed to create staging directory: {error}")
    })?;
    let result = (|| {
        write_synced(
            &staging.join("root-manifest.json"),
            &checked.root_manifest_bytes,
        )?;
        write_synced(
            &staging.join("manifest.json"),
            &checked.release_manifest_bytes,
        )?;
        fs::create_dir_all(staging.join("problem-banks"))
            .and_then(|_| fs::create_dir_all(staging.join("index")))
            .map_err(|error| {
                format!("permission_denied: failed to create core index directories: {error}")
            })?;
        write_synced(
            &staging.join("problem-banks/index.json"),
            &core_artifacts.problem_bank_index_bytes,
        )?;
        write_synced(
            &staging.join("index/facets.json"),
            &core_artifacts.facets_bytes,
        )?;
        atomic_write_json(
            &staging.join("release.json"),
            &InstalledRelease {
                schema_version: SUPPORTED_SCHEMA_VERSION.to_string(),
                release_id: checked.release.id.clone(),
                channel: checked.release.channel.clone(),
                root_manifest_sha256: sha256_hex(&checked.root_manifest_bytes),
                release_manifest_sha256: sha256_hex(&checked.release_manifest_bytes),
                installed_at: activated_at.to_string(),
            },
        )?;

        // Re-parse bytes from disk before activation so a partial/corrupt write
        // can never replace the currently active release.
        let persisted_release = fs::read(staging.join("manifest.json"))
            .map_err(|error| format!("integrity_error: failed to read staged manifest: {error}"))?;
        parse_release_manifest(&persisted_release, &checked.release)?;
        let persisted_catalog =
            fs::read(staging.join("problem-banks/index.json")).map_err(|error| {
                format!("integrity_error: failed to read staged problem-bank index: {error}")
            })?;
        parse_problem_bank_index(&persisted_catalog, &checked.release.id)?;
        let persisted_facets = fs::read(staging.join("index/facets.json")).map_err(|error| {
            format!("integrity_error: failed to read staged facets index: {error}")
        })?;
        parse_facets_index(&persisted_facets, &checked.release.id)?;

        validate_release_id(&checked.release.id)?;
        let release_dir = safe_join_within(&root.join("releases"), &[&checked.release.id])?;
        let existing_is_complete = release_dir.exists()
            && fs::read(release_dir.join("manifest.json"))
                .ok()
                .and_then(|bytes| parse_release_manifest(&bytes, &checked.release).ok())
                .is_some()
            && fs::read(release_dir.join("problem-banks/index.json"))
                .ok()
                .and_then(|bytes| parse_problem_bank_index(&bytes, &checked.release.id).ok())
                .is_some()
            && fs::read(release_dir.join("index/facets.json"))
                .ok()
                .is_some_and(|bytes| parse_facets_index(&bytes, &checked.release.id).is_ok());
        if existing_is_complete {
            fs::remove_dir_all(&staging).map_err(|error| {
                format!("permission_denied: failed to remove duplicate staging directory: {error}")
            })?;
        } else {
            replace_release_directory(&staging, &release_dir)?;
        }

        let active = ActiveRelease {
            release_id: checked.release.id.clone(),
            channel: checked.release.channel.clone(),
            activated_at: activated_at.to_string(),
        };
        atomic_write_json(&root.join("active.json"), &active)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

fn replace_release_directory(staging: &Path, destination: &Path) -> Result<(), String> {
    let backup = destination.with_extension(format!("previous-{}", Uuid::new_v4()));
    let had_destination = destination.exists();
    if had_destination {
        fs::rename(destination, &backup).map_err(|error| {
            format!("permission_denied: failed to stage previous release: {error}")
        })?;
    }
    if let Err(error) = fs::rename(staging, destination) {
        if had_destination {
            let _ = fs::rename(&backup, destination);
        }
        return Err(format!(
            "permission_denied: failed to activate release directory: {error}"
        ));
    }
    if had_destination {
        fs::remove_dir_all(&backup).map_err(|error| {
            format!("permission_denied: failed to remove previous release: {error}")
        })?;
    }
    Ok(())
}

pub(super) fn load_active_catalog(
    root: &Path,
    manifest_url: Option<&str>,
) -> Result<Option<DesktopProblemBankCatalog>, String> {
    let Some(active) = load_active_release(root)? else {
        return Ok(None);
    };
    let release_dir = safe_join_within(&root.join("releases"), &[&active.release_id])?;
    let bytes = fs::read(safe_join_within(
        &release_dir,
        &["problem-banks", "index.json"],
    )?)
    .map_err(|error| {
        format!("integrity_error: failed to read cached problem-bank index: {error}")
    })?;
    let index = parse_problem_bank_index(&bytes, &active.release_id)?;
    let cloud_base_url = manifest_url
        .and_then(|value| Url::parse(value).ok())
        .map(|value| value.origin().ascii_serialization())
        .unwrap_or_default();
    Ok(Some(DesktopProblemBankCatalog {
        release_id: active.release_id,
        channel: active.channel,
        cloud_base_url,
        banks: index
            .banks
            .into_iter()
            .map(|bank| DesktopProblemBankSummary {
                bank_id: bank.bank_id,
                bank_slug: bank.bank_slug,
                title: bank.title,
                description: bank.description,
                kind: bank.kind,
                problem_count: bank.counts.records.unwrap_or(0),
                dataset_id: bank.dataset_id,
                reuse_policy: match bank.commercial_use.as_deref() {
                    Some("allowed") => "allowed",
                    Some("restricted") => "restricted",
                    _ => "unknown",
                }
                .to_string(),
            })
            .collect(),
    }))
}

pub(super) fn load_problem_bank_page(
    context: &PageLoadContext,
    bank_slug: &str,
    cursor: Option<&str>,
) -> Result<DesktopProblemBankPage, String> {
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

    let bank_index_path =
        safe_join_within(&release_dir, &["problem-banks", bank_slug, "index.json"])?;
    let bank_index_bytes = load_or_fetch_artifact(
        &context.manifest_url,
        &bank.index_url,
        &bank_index_path,
        MAX_CORE_INDEX_BYTES,
        "problem-bank detail index",
        None,
        None,
    )?;
    let detail =
        parse_problem_bank_detail_index(&bank_index_bytes, &context.active.release_id, bank_slug)?;
    let page_index = cursor
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| "integrity_error: problem-bank page cursor is invalid.".to_string())?;
    let pointer = detail
        .pages
        .get(page_index)
        .ok_or_else(|| "integrity_error: problem-bank page cursor is out of range.".to_string())?;
    validate_artifact_id(&pointer.id, "problem-bank page id")?;
    let page_file = format!("{}.json", pointer.id);
    let page_path = safe_join_within(
        &release_dir,
        &["problem-banks", bank_slug, "problems", &page_file],
    )?;
    let page_bytes = load_or_fetch_artifact(
        &context.manifest_url,
        &pointer.url,
        &page_path,
        MAX_CORE_INDEX_BYTES,
        "problem-bank page",
        Some(pointer.byte_size),
        Some(&pointer.sha256),
    )?;
    let page = parse_problem_bank_page(
        &page_bytes,
        &context.active.release_id,
        bank_slug,
        pointer.rows,
    )?;
    Ok(DesktopProblemBankPage {
        release_id: page.release_id,
        bank_slug: page.bank_slug,
        cursor: page_index.to_string(),
        next_cursor: (page_index + 1 < detail.pages.len()).then(|| (page_index + 1).to_string()),
        items: page.rows,
    })
}

pub(super) fn load_problem_detail(
    context: &PageLoadContext,
    bank_slug: &str,
    problem_id: &str,
) -> Result<DesktopProblemDetail, String> {
    validate_bank_slug(bank_slug)?;
    validate_release_id(&context.active.release_id)?;
    if problem_id.trim().is_empty() || problem_id.len() > 512 {
        return Err("integrity_error: problem id is invalid.".to_string());
    }
    let release_dir = safe_join_within(
        &context.root.join("releases"),
        &[&context.active.release_id],
    )?;
    let manifest_bytes =
        fs::read(safe_join_within(&release_dir, &["manifest.json"])?).map_err(|error| {
            format!("integrity_error: failed to read cached release manifest: {error}")
        })?;
    let manifest: ReleaseManifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|error| format!("integrity_error: cached release manifest is invalid: {error}"))?;
    if manifest.release_id != context.active.release_id {
        return Err(
            "integrity_error: cached release manifest identity does not match.".to_string(),
        );
    }
    let lookup = &manifest.indexes.problem_id_lookup;
    let normalized_id = source_slug(problem_id);
    let prefix = normalized_id
        .chars()
        .take(lookup.prefix_length)
        .collect::<String>();
    if prefix.is_empty() {
        return Err("integrity_error: problem id cannot be mapped to a lookup prefix.".to_string());
    }
    validate_artifact_id(&prefix, "problem lookup prefix")?;
    let lookup_url = format!("{}/{}.json", lookup.base_url.trim_end_matches('/'), prefix);
    let lookup_file = format!("{prefix}.json");
    let lookup_path = safe_join_within(
        &release_dir,
        &["index", "lookup", "problem-id", &lookup_file],
    )?;
    let lookup_bytes = load_or_fetch_artifact(
        &context.manifest_url,
        &lookup_url,
        &lookup_path,
        MAX_CORE_INDEX_BYTES,
        "problem lookup index",
        None,
        None,
    )?;
    let lookup_index: CachedProblemLookup =
        serde_json::from_slice(&lookup_bytes).map_err(|error| {
            format!("integrity_error: problem lookup index is invalid JSON: {error}")
        })?;
    if lookup_index.release_id != context.active.release_id || lookup_index.prefix != prefix {
        return Err("integrity_error: problem lookup index identity does not match.".to_string());
    }
    let entry = lookup_index.rows.get(problem_id).ok_or_else(|| {
        "integrity_error: problem is not present in the active lookup index.".to_string()
    })?;
    if entry.bank_slug != bank_slug || entry.line == 0 {
        return Err(
            "integrity_error: problem lookup entry does not match the requested bank.".to_string(),
        );
    }
    validate_artifact_id(&entry.dataset_slug, "dataset slug")?;
    validate_artifact_id(&entry.shard_id, "problem record shard id")?;
    let shard_file = format!("{}.jsonl", entry.shard_id);
    let shard_path =
        safe_join_within(&release_dir, &["records", &entry.dataset_slug, &shard_file])?;
    let shard_bytes = load_or_fetch_artifact(
        &context.manifest_url,
        &entry.shard_url,
        &shard_path,
        MAX_RECORD_SHARD_BYTES,
        "problem record shard",
        None,
        None,
    )?;
    let line = shard_bytes
        .split(|byte| *byte == b'\n')
        .nth(entry.line - 1)
        .ok_or_else(|| {
            "integrity_error: problem record line is missing from its shard.".to_string()
        })?;
    let problem: serde_json::Value = serde_json::from_slice(line)
        .map_err(|error| format!("integrity_error: problem record is invalid JSON: {error}"))?;
    if problem.get("id").and_then(serde_json::Value::as_str) != Some(problem_id)
        || problem.get("releaseId").and_then(serde_json::Value::as_str)
            != Some(context.active.release_id.as_str())
    {
        return Err("integrity_error: problem record identity does not match.".to_string());
    }
    Ok(DesktopProblemDetail {
        release_id: context.active.release_id.clone(),
        bank_slug: bank_slug.to_string(),
        problem,
    })
}

fn source_slug(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            let lower = character.to_ascii_lowercase();
            if lower.is_ascii_alphanumeric() {
                lower
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}
