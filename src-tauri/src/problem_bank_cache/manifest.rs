use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
};
use url::Url;

pub(super) const SUPPORTED_SCHEMA_VERSION: &str = "problem-bank.r2.v1";

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RootManifest {
    pub(super) schema_version: String,
    pub(super) current_release_id: String,
    pub(super) releases: Vec<ReleasePointer>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReleasePointer {
    pub(super) id: String,
    pub(super) channel: String,
    pub(super) manifest_url: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReleaseManifest {
    pub(super) schema_version: String,
    pub(super) release_id: String,
    pub(super) channel: String,
    pub(super) problem_banks: ReleaseProblemBanks,
    pub(super) indexes: ReleaseIndexes,
    #[serde(default)]
    pub(super) datasets: Vec<ReleaseDatasetPointer>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReleaseDatasetPointer {
    pub(super) dataset_id: String,
    pub(super) dataset_slug: String,
    pub(super) manifest_url: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReleaseProblemBanks {
    pub(super) index_url: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReleaseIndexes {
    pub(super) facets_url: String,
    pub(super) problem_id_lookup: ReleaseProblemIdLookup,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReleaseProblemIdLookup {
    pub(super) prefix_length: usize,
    pub(super) base_url: String,
}

pub(super) struct CheckedRelease {
    pub(super) root_manifest_bytes: Vec<u8>,
    pub(super) release_manifest_bytes: Vec<u8>,
    pub(super) release_manifest: ReleaseManifest,
    pub(super) release: ReleasePointer,
}

pub(super) struct CoreArtifacts {
    pub(super) problem_bank_index_bytes: Vec<u8>,
    pub(super) facets_bytes: Vec<u8>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedProblemBankIndex {
    pub(super) release_id: String,
    pub(super) banks: Vec<CachedProblemBank>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedProblemBank {
    pub(super) bank_id: String,
    pub(super) bank_slug: String,
    pub(super) title: String,
    pub(super) description: Option<String>,
    pub(super) kind: String,
    pub(super) index_url: String,
    pub(super) dataset_id: Option<String>,
    pub(super) commercial_use: Option<String>,
    pub(super) counts: CachedProblemBankCounts,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct CachedProblemBankCounts {
    pub(super) records: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedFacetsIndex {
    pub(super) release_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedProblemBankDetailIndex {
    pub(super) release_id: String,
    pub(super) bank_slug: String,
    pub(super) pages: Vec<CachedProblemBankPagePointer>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedProblemBankPagePointer {
    pub(super) id: String,
    pub(super) url: String,
    pub(super) rows: usize,
    pub(super) sha256: String,
    pub(super) byte_size: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedDatasetManifest {
    pub(super) release_id: String,
    pub(super) dataset_slug: String,
    pub(super) record_shards: Vec<CachedArtifactPointer>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedArtifactPointer {
    pub(super) id: String,
    pub(super) url: String,
    pub(super) rows: usize,
    pub(super) sha256: String,
    pub(super) byte_size: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedProblemBankPage {
    pub(super) release_id: String,
    pub(super) bank_slug: String,
    pub(super) rows: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize)]
pub(super) struct CachedProblemLookup {
    #[serde(rename = "releaseId")]
    pub(super) release_id: String,
    pub(super) prefix: String,
    pub(super) rows: HashMap<String, CachedProblemLookupEntry>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedProblemLookupEntry {
    pub(super) bank_slug: String,
    pub(super) dataset_slug: String,
    pub(super) shard_url: String,
    pub(super) shard_id: String,
    pub(super) line: usize,
}

pub(super) fn parse_root_manifest(bytes: &[u8]) -> Result<RootManifest, String> {
    let manifest: RootManifest = serde_json::from_slice(bytes)
        .map_err(|error| format!("manifest_invalid: root manifest is invalid JSON: {error}"))?;
    validate_schema(&manifest.schema_version)?;
    if manifest.current_release_id.trim().is_empty() {
        return Err("manifest_invalid: currentReleaseId is empty.".to_string());
    }
    validate_release_id(&manifest.current_release_id)?;
    Ok(manifest)
}

pub(super) fn parse_release_manifest(
    bytes: &[u8],
    pointer: &ReleasePointer,
) -> Result<ReleaseManifest, String> {
    let manifest: ReleaseManifest = serde_json::from_slice(bytes)
        .map_err(|error| format!("manifest_invalid: release manifest is invalid JSON: {error}"))?;
    validate_schema(&manifest.schema_version)?;
    if manifest.release_id != pointer.id {
        return Err(
            "integrity_error: release manifest id does not match root pointer.".to_string(),
        );
    }
    if manifest.channel != pointer.channel {
        return Err(
            "integrity_error: release manifest channel does not match root pointer.".to_string(),
        );
    }
    if manifest.problem_banks.index_url.trim().is_empty()
        || manifest.indexes.facets_url.trim().is_empty()
        || manifest
            .indexes
            .problem_id_lookup
            .base_url
            .trim()
            .is_empty()
        || manifest.indexes.problem_id_lookup.prefix_length == 0
        || manifest.indexes.problem_id_lookup.prefix_length > 16
    {
        return Err("manifest_invalid: release manifest is missing core index URLs.".to_string());
    }
    Ok(manifest)
}

pub(super) fn parse_problem_bank_index(
    bytes: &[u8],
    expected_release_id: &str,
) -> Result<CachedProblemBankIndex, String> {
    let index: CachedProblemBankIndex = serde_json::from_slice(bytes)
        .map_err(|error| format!("integrity_error: problem-bank index is invalid JSON: {error}"))?;
    if index.release_id != expected_release_id {
        return Err("integrity_error: problem-bank index release id does not match.".to_string());
    }
    let mut slugs = HashSet::new();
    for bank in &index.banks {
        if bank.bank_id.trim().is_empty()
            || bank.bank_slug.trim().is_empty()
            || bank.title.trim().is_empty()
            || !slugs.insert(bank.bank_slug.as_str())
        {
            return Err(
                "integrity_error: problem-bank index contains an invalid or duplicate bank."
                    .to_string(),
            );
        }
        validate_bank_slug(&bank.bank_slug)?;
    }
    Ok(index)
}

pub(super) fn parse_facets_index(bytes: &[u8], expected_release_id: &str) -> Result<(), String> {
    let index: CachedFacetsIndex = serde_json::from_slice(bytes)
        .map_err(|error| format!("integrity_error: facets index is invalid JSON: {error}"))?;
    if index.release_id != expected_release_id {
        return Err("integrity_error: facets index release id does not match.".to_string());
    }
    Ok(())
}

pub(super) fn parse_dataset_manifest(
    bytes: &[u8],
    expected_release_id: &str,
    expected_dataset_slug: &str,
) -> Result<CachedDatasetManifest, String> {
    let manifest: CachedDatasetManifest = serde_json::from_slice(bytes)
        .map_err(|error| format!("integrity_error: dataset manifest is invalid JSON: {error}"))?;
    if manifest.release_id != expected_release_id || manifest.dataset_slug != expected_dataset_slug
    {
        return Err("integrity_error: dataset manifest identity does not match.".to_string());
    }
    validate_artifact_id(&manifest.dataset_slug, "dataset slug")?;
    for shard in &manifest.record_shards {
        if shard.id.is_empty()
            || shard.url.is_empty()
            || shard.sha256.len() != 64
            || shard.byte_size == 0
        {
            return Err("integrity_error: dataset manifest contains an invalid shard.".to_string());
        }
        validate_artifact_id(&shard.id, "problem record shard id")?;
    }
    Ok(manifest)
}

pub(super) fn validate_record_shard(bytes: &[u8], expected_rows: usize) -> Result<(), String> {
    let row_count = bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .count();
    if row_count != expected_rows {
        return Err("integrity_error: problem record shard row count does not match.".to_string());
    }
    Ok(())
}

pub(super) fn parse_problem_bank_detail_index(
    bytes: &[u8],
    expected_release_id: &str,
    expected_bank_slug: &str,
) -> Result<CachedProblemBankDetailIndex, String> {
    let index: CachedProblemBankDetailIndex = serde_json::from_slice(bytes).map_err(|error| {
        format!("integrity_error: problem-bank detail index is invalid JSON: {error}")
    })?;
    if index.release_id != expected_release_id || index.bank_slug != expected_bank_slug {
        return Err(
            "integrity_error: problem-bank detail index identity does not match.".to_string(),
        );
    }
    for page in &index.pages {
        if page.id.is_empty()
            || page.url.is_empty()
            || page.sha256.len() != 64
            || page.byte_size == 0
        {
            return Err(
                "integrity_error: problem-bank detail index contains an invalid page.".to_string(),
            );
        }
        validate_artifact_id(&page.id, "problem-bank page id")?;
    }
    Ok(index)
}

pub(super) fn parse_problem_bank_page(
    bytes: &[u8],
    expected_release_id: &str,
    expected_bank_slug: &str,
    expected_rows: usize,
) -> Result<CachedProblemBankPage, String> {
    let page: CachedProblemBankPage = serde_json::from_slice(bytes)
        .map_err(|error| format!("integrity_error: problem-bank page is invalid JSON: {error}"))?;
    if page.release_id != expected_release_id || page.bank_slug != expected_bank_slug {
        return Err("integrity_error: problem-bank page identity does not match.".to_string());
    }
    if page.rows.len() != expected_rows {
        return Err("integrity_error: problem-bank page row count does not match.".to_string());
    }
    Ok(page)
}

fn validate_schema(schema_version: &str) -> Result<(), String> {
    if schema_version != SUPPORTED_SCHEMA_VERSION {
        return Err(format!(
            "schema_unsupported: expected {SUPPORTED_SCHEMA_VERSION}, received {schema_version}."
        ));
    }
    Ok(())
}

pub(super) fn resolve_url(base: &str, candidate: &str) -> Result<Url, String> {
    let base = Url::parse(base)
        .map_err(|error| format!("manifest_invalid: invalid root manifest URL: {error}"))?;
    if candidate.trim() != candidate || candidate.contains('\\') {
        return Err(
            "manifest_invalid: release manifest URL must use the root manifest origin.".to_string(),
        );
    }
    let resolved = if let Ok(absolute) = Url::parse(candidate) {
        absolute
    } else {
        let trimmed = candidate.trim_start_matches('/');
        if let Some(public_path) = trimmed.strip_prefix("problem-bank/") {
            if base.path().starts_with("/problem-bank/") {
                base.join(&format!("/{trimmed}")).map_err(|error| {
                    format!("manifest_invalid: invalid release manifest URL: {error}")
                })?
            } else {
                // Production manifests store bucket-root-relative R2 keys. The dedicated
                // public origin already represents the problem-bank namespace, so avoid
                // exposing that private storage prefix in the canonical URL.
                base.join(&format!("/{public_path}")).map_err(|error| {
                    format!("manifest_invalid: invalid release manifest URL: {error}")
                })?
            }
        } else {
            // Ordinary relative references follow URL semantics and stay alongside the
            // root manifest (for example /v1/manifest.json -> /v1/releases/...).
            base.join(trimmed).map_err(|error| {
                format!("manifest_invalid: invalid release manifest URL: {error}")
            })?
        }
    };

    if matches!(resolved.scheme(), "http" | "https")
        && resolved.origin() == base.origin()
        && resolved.scheme() == base.scheme()
    {
        Ok(resolved)
    } else {
        Err("manifest_invalid: release manifest URL must use the root manifest origin.".to_string())
    }
}

fn is_safe_path_component(value: &str, max_len: usize) -> bool {
    if value.is_empty() || value.len() > max_len {
        return false;
    }
    if matches!(value, "." | "..")
        || value.starts_with('.')
        || value.ends_with('.')
        || value.contains("..")
        || value.contains('/')
        || value.contains('\\')
    {
        return false;
    }
    value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

pub(super) fn validate_bank_slug(bank_slug: &str) -> Result<(), String> {
    if !is_safe_path_component(bank_slug, 160) {
        return Err("integrity_error: problem-bank slug is not a safe path component.".to_string());
    }
    Ok(())
}

pub(super) fn validate_artifact_id(value: &str, label: &str) -> Result<(), String> {
    if !is_safe_path_component(value, 160) {
        return Err(format!(
            "integrity_error: {label} is not a safe path component."
        ));
    }
    Ok(())
}

pub(super) fn validate_release_id(release_id: &str) -> Result<(), String> {
    if !is_safe_path_component(release_id, 128) {
        return Err("manifest_invalid: release id is not a safe path component.".to_string());
    }
    Ok(())
}

fn normalize_lexical_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

pub(super) fn safe_join_within(base_dir: &Path, segments: &[&str]) -> Result<PathBuf, String> {
    let normalized_base = normalize_lexical_path(base_dir);
    let mut candidate = normalized_base.clone();
    for segment in segments {
        if !is_safe_path_component(segment, 240) {
            return Err(format!(
                "integrity_error: unsafe path segment in problem-bank cache path: {segment}"
            ));
        }
        candidate.push(segment);
    }
    let normalized = normalize_lexical_path(&candidate);
    if !normalized.starts_with(&normalized_base) || normalized == normalized_base {
        return Err(
            "integrity_error: resolved problem-bank cache path escapes release directory."
                .to_string(),
        );
    }
    if let Ok(canonical_base) = fs::canonicalize(&normalized_base) {
        let mut ancestor = normalized.as_path();
        while let Some(parent) = ancestor.parent() {
            if parent.exists() {
                if let Ok(canonical_parent) = fs::canonicalize(parent) {
                    if !canonical_parent.starts_with(&canonical_base) {
                        return Err(
                            "integrity_error: canonical problem-bank cache path escapes release directory."
                                .to_string(),
                        );
                    }
                }
                break;
            }
            ancestor = parent;
        }
    }
    Ok(normalized)
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
