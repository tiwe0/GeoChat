use super::{CredentialError, CredentialStore, SecretValue};
use crate::atomic_json_file::{AtomicJsonFile, AtomicJsonFileLock};
#[cfg(any(windows, test))]
use base64::Engine;
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::fs::File;
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;
use zeroize::Zeroizing;

const CREDENTIAL_FILE_NAME: &str = "provider-credentials.json";
const CREDENTIAL_LOCK_NAME: &str = ".provider-credentials.lock";
const CREDENTIAL_FILE_VERSION: u32 = 1;
const MAX_CREDENTIAL_FILE_BYTES: u64 = 2 * 1024 * 1024;
#[cfg(any(windows, test))]
const DPAPI_ENVELOPE_FORMAT: &str = "dpapi-v1";
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

#[cfg(any(windows, test))]
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DpapiCredentialEnvelope {
    format: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CredentialFile {
    schema_version: u32,
    credentials: BTreeMap<String, SecretValue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CredentialFileRef<'a> {
    schema_version: u32,
    credentials: BTreeMap<&'a str, &'a str>,
}

/// Native-only credential configuration. The renderer stores references, never
/// this file or its cleartext values. Writes never retain a previous snapshot.
pub(crate) struct PlatformCredentialStore {
    path: PathBuf,
}

impl PlatformCredentialStore {
    pub(crate) fn new(app_data_dir: &Path) -> Result<Self, CredentialError> {
        let path = app_data_dir.join(CREDENTIAL_FILE_NAME);
        let store = Self { path };
        let lock = store.lock()?;
        store.remove_orphaned_temporary_files(&lock)?;
        let (document, needs_migration) = store.read_locked_with_migration(&lock)?;
        if needs_migration {
            store.write_locked(&lock, &document)?;
        }
        Ok(store)
    }

    fn lock(&self) -> Result<AtomicJsonFileLock, CredentialError> {
        AtomicJsonFile::new(
            self.path.clone(),
            CREDENTIAL_LOCK_NAME,
            "provider credentials",
        )
        .lock()
        .map_err(|_| CredentialError::StoreFailure)
    }

    fn remove_orphaned_temporary_files(
        &self,
        _lock: &AtomicJsonFileLock,
    ) -> Result<(), CredentialError> {
        let parent = self.path.parent().ok_or(CredentialError::StoreFailure)?;
        let prefix = format!(".{CREDENTIAL_FILE_NAME}-");
        let mut removed = false;
        for entry in fs::read_dir(parent).map_err(|_| CredentialError::StoreFailure)? {
            let entry = entry.map_err(|_| CredentialError::StoreFailure)?;
            let file_name = entry.file_name();
            let Some(identifier) = file_name
                .to_str()
                .and_then(|name| name.strip_prefix(&prefix))
                .and_then(|name| name.strip_suffix(".tmp"))
            else {
                continue;
            };
            if !Uuid::parse_str(identifier)
                .ok()
                .is_some_and(|uuid| uuid.get_version_num() == 4 && uuid.to_string() == identifier)
            {
                continue;
            }
            let path = entry.path();
            let metadata =
                fs::symlink_metadata(&path).map_err(|_| CredentialError::StoreFailure)?;
            if !metadata.file_type().is_file() {
                return Err(CredentialError::CorruptEntry);
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if metadata.permissions().mode() & 0o077 != 0 {
                    return Err(CredentialError::CorruptEntry);
                }
            }
            fs::remove_file(path).map_err(|_| CredentialError::StoreFailure)?;
            removed = true;
        }
        if removed {
            sync_directory(parent)?;
        }
        Ok(())
    }

    fn read_locked(&self, lock: &AtomicJsonFileLock) -> Result<CredentialFile, CredentialError> {
        self.read_locked_with_migration(lock)
            .map(|(document, _)| document)
    }

    fn read_locked_with_migration(
        &self,
        _lock: &AtomicJsonFileLock,
    ) -> Result<(CredentialFile, bool), CredentialError> {
        let metadata = match fs::symlink_metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok((
                    CredentialFile {
                        schema_version: CREDENTIAL_FILE_VERSION,
                        credentials: BTreeMap::new(),
                    },
                    false,
                ));
            }
            Err(_) => return Err(CredentialError::StoreFailure),
        };
        if !metadata.file_type().is_file() || metadata.len() > MAX_CREDENTIAL_FILE_BYTES {
            return Err(CredentialError::CorruptEntry);
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let file = options
            .open(&self.path)
            .map_err(|_| CredentialError::StoreFailure)?;
        let opened = file.metadata().map_err(|_| CredentialError::StoreFailure)?;
        if !opened.is_file() || opened.len() > MAX_CREDENTIAL_FILE_BYTES {
            return Err(CredentialError::CorruptEntry);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if metadata.dev() != opened.dev()
                || metadata.ino() != opened.ino()
                || opened.mode() & 0o077 != 0
            {
                return Err(CredentialError::CorruptEntry);
            }
        }
        let mut bytes = Zeroizing::new(Vec::with_capacity(opened.len() as usize));
        file.take(MAX_CREDENTIAL_FILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| CredentialError::StoreFailure)?;
        if bytes.len() as u64 > MAX_CREDENTIAL_FILE_BYTES {
            return Err(CredentialError::CorruptEntry);
        }
        #[cfg(windows)]
        {
            decode_dpapi_or_legacy_credential_file(&bytes, dpapi::unprotect_bytes)
        }
        #[cfg(not(windows))]
        {
            parse_and_validate_credential_file(&bytes).map(|document| (document, false))
        }
    }

    fn write_locked(
        &self,
        _lock: &AtomicJsonFileLock,
        document: &CredentialFile,
    ) -> Result<(), CredentialError> {
        let credentials = document
            .credentials
            .iter()
            .map(|(reference, value)| (reference.as_str(), value.expose_secret()))
            .collect();
        let plaintext = Zeroizing::new(
            serde_json::to_vec_pretty(&CredentialFileRef {
                schema_version: CREDENTIAL_FILE_VERSION,
                credentials,
            })
            .map_err(|_| CredentialError::StoreFailure)?,
        );
        #[cfg(windows)]
        let bytes = encode_dpapi_envelope(&plaintext, dpapi::protect_bytes)?;
        #[cfg(not(windows))]
        let bytes = plaintext;
        if bytes.len() as u64 > MAX_CREDENTIAL_FILE_BYTES {
            return Err(CredentialError::InvalidInput);
        }
        let parent = self.path.parent().ok_or(CredentialError::StoreFailure)?;
        let temporary = parent.join(format!(".{CREDENTIAL_FILE_NAME}-{}.tmp", Uuid::new_v4()));
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = options
                .open(&temporary)
                .map_err(|_| CredentialError::StoreFailure)?;
            file.write_all(&bytes)
                .and_then(|_| file.sync_all())
                .map_err(|_| CredentialError::StoreFailure)?;
            drop(file);
            replace_credentials_file(&temporary, &self.path)?;
            sync_directory(parent)
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }
}

impl CredentialStore for PlatformCredentialStore {
    fn put(&self, credential_ref: &str, value: &SecretValue) -> Result<(), CredentialError> {
        super::validate_credential_ref(credential_ref)?;
        let lock = self.lock()?;
        let mut document = self.read_locked(&lock)?;
        if document.credentials.contains_key(credential_ref) {
            return Err(CredentialError::AlreadyExists);
        }
        document.credentials.insert(
            credential_ref.to_owned(),
            SecretValue::new(value.expose_secret().to_owned()),
        );
        self.write_locked(&lock, &document)
    }

    fn get(&self, credential_ref: &str) -> Result<SecretValue, CredentialError> {
        super::validate_credential_ref(credential_ref)?;
        let lock = self.lock()?;
        self.read_locked(&lock)?
            .credentials
            .remove(credential_ref)
            .ok_or(CredentialError::NotFound)
    }

    fn delete(&self, credential_ref: &str) -> Result<(), CredentialError> {
        super::validate_credential_ref(credential_ref)?;
        let lock = self.lock()?;
        let mut document = self.read_locked(&lock)?;
        if document.credentials.remove(credential_ref).is_none() {
            return Err(CredentialError::NotFound);
        }
        self.write_locked(&lock, &document)
    }

    fn exists(&self, credential_ref: &str) -> Result<bool, CredentialError> {
        super::validate_credential_ref(credential_ref)?;
        let lock = self.lock()?;
        Ok(self
            .read_locked(&lock)?
            .credentials
            .contains_key(credential_ref))
    }
}

fn parse_and_validate_credential_file(bytes: &[u8]) -> Result<CredentialFile, CredentialError> {
    let document: CredentialFile =
        serde_json::from_slice(bytes).map_err(|_| CredentialError::CorruptEntry)?;
    if document.schema_version != CREDENTIAL_FILE_VERSION
        || document
            .credentials
            .keys()
            .any(|reference| super::validate_credential_ref(reference).is_err())
    {
        return Err(CredentialError::CorruptEntry);
    }
    Ok(document)
}

#[cfg(any(windows, test))]
fn encode_dpapi_envelope(
    plaintext: &[u8],
    protect: impl FnOnce(&[u8]) -> Result<Vec<u8>, CredentialError>,
) -> Result<Zeroizing<Vec<u8>>, CredentialError> {
    let ciphertext = protect(plaintext)?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(&ciphertext);
    let envelope = DpapiCredentialEnvelope {
        format: DPAPI_ENVELOPE_FORMAT.to_owned(),
        ciphertext: encoded,
    };
    serde_json::to_vec_pretty(&envelope)
        .map(Zeroizing::new)
        .map_err(|_| CredentialError::StoreFailure)
}

#[cfg(any(windows, test))]
fn decode_dpapi_or_legacy_credential_file(
    bytes: &[u8],
    unprotect: impl FnOnce(&[u8]) -> Result<Zeroizing<Vec<u8>>, CredentialError>,
) -> Result<(CredentialFile, bool), CredentialError> {
    if let Ok(envelope) = serde_json::from_slice::<DpapiCredentialEnvelope>(bytes) {
        if envelope.format != DPAPI_ENVELOPE_FORMAT {
            return Err(CredentialError::CorruptEntry);
        }
        let ciphertext = base64::engine::general_purpose::STANDARD
            .decode(envelope.ciphertext.as_bytes())
            .map_err(|_| CredentialError::CorruptEntry)?;
        let plaintext = unprotect(&ciphertext)?;
        let document = parse_and_validate_credential_file(&plaintext)?;
        return Ok((document, false));
    }
    // Seamless backwards-compatible read of legacy plaintext credential files on Windows.
    let document = parse_and_validate_credential_file(bytes)?;
    Ok((document, true))
}

#[cfg(windows)]
mod dpapi {
    use super::CredentialError;
    use std::{ffi::c_void, ptr, slice};
    use zeroize::{Zeroize, Zeroizing};

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x0000_0001;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    unsafe extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *const c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    pub(super) fn protect_bytes(plaintext: &[u8]) -> Result<Vec<u8>, CredentialError> {
        let len = u32::try_from(plaintext.len()).map_err(|_| CredentialError::InvalidInput)?;
        let input = DataBlob {
            cb_data: len,
            pb_data: plaintext.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        // SAFETY: `input` points to valid read-only memory of length `len`; `output` is
        // populated by DPAPI with a LocalAlloc buffer that we free with `LocalFree`.
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pb_data.is_null() {
            return Err(CredentialError::StoreFailure);
        }
        // SAFETY: DPAPI returned success with a non-null buffer of `output.cb_data` bytes.
        let ciphertext =
            unsafe { slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
        // SAFETY: `output.pb_data` was allocated by `CryptProtectData` and must be freed via `LocalFree`.
        unsafe {
            LocalFree(output.pb_data.cast::<c_void>());
        }
        Ok(ciphertext)
    }

    pub(super) fn unprotect_bytes(
        ciphertext: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, CredentialError> {
        let len = u32::try_from(ciphertext.len()).map_err(|_| CredentialError::CorruptEntry)?;
        let input = DataBlob {
            cb_data: len,
            pb_data: ciphertext.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        // SAFETY: `input` points to valid read-only ciphertext of length `len`; `output` is
        // populated by DPAPI with a LocalAlloc buffer that we zeroize and free with `LocalFree`.
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pb_data.is_null() {
            return Err(CredentialError::CorruptEntry);
        }
        // SAFETY: DPAPI returned success with a non-null buffer of `output.cb_data` bytes.
        let out_slice =
            unsafe { slice::from_raw_parts_mut(output.pb_data, output.cb_data as usize) };
        let plaintext = Zeroizing::new(out_slice.to_vec());
        out_slice.zeroize();
        // SAFETY: `output.pb_data` was allocated by `CryptUnprotectData` and must be freed via `LocalFree`.
        unsafe {
            LocalFree(output.pb_data.cast::<c_void>());
        }
        Ok(plaintext)
    }
}

#[cfg(not(windows))]
fn replace_credentials_file(source: &Path, destination: &Path) -> Result<(), CredentialError> {
    fs::rename(source, destination).map_err(|_| CredentialError::StoreFailure)
}

#[cfg(windows)]
fn replace_credentials_file(source: &Path, destination: &Path) -> Result<(), CredentialError> {
    crate::atomic_json_file::move_file_write_through(
        source,
        destination,
        true,
        "provider credentials",
    )
    .map_err(|_| CredentialError::StoreFailure)
}

#[cfg(unix)]
fn sync_directory(parent: &Path) -> Result<(), CredentialError> {
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| CredentialError::StoreFailure)
}

#[cfg(not(unix))]
fn sync_directory(_parent: &Path) -> Result<(), CredentialError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(label: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("geochat-credentials-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create test directory");
        root
    }

    fn reference() -> String {
        Uuid::new_v4().to_string()
    }

    #[test]
    fn persists_credentials_without_backup_and_does_not_revive_deleted_values() {
        let root = root("persist");
        let first = reference();
        let second = reference();
        let store = PlatformCredentialStore::new(&root).unwrap();
        store
            .put(&first, &SecretValue::new("key-first".into()))
            .unwrap();
        store
            .put(&second, &SecretValue::new("key-second".into()))
            .unwrap();
        assert!(matches!(
            store.put(&first, &SecretValue::new("other".into())),
            Err(CredentialError::AlreadyExists)
        ));
        assert_eq!(
            PlatformCredentialStore::new(&root)
                .unwrap()
                .get(&first)
                .unwrap()
                .expose_secret(),
            "key-first"
        );
        store.delete(&first).unwrap();
        let reopened = PlatformCredentialStore::new(&root).unwrap();
        assert!(!reopened.exists(&first).unwrap());
        assert!(matches!(
            reopened.get(&first),
            Err(CredentialError::NotFound)
        ));
        assert_eq!(reopened.get(&second).unwrap().expose_secret(), "key-second");
        assert!(!root.join("provider-credentials.previous").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn corrupt_file_fails_closed_and_is_not_overwritten() {
        let root = root("corrupt");
        let path = root.join(CREDENTIAL_FILE_NAME);
        fs::write(&path, b"{").unwrap();
        assert!(matches!(
            PlatformCredentialStore::new(&root),
            Err(CredentialError::CorruptEntry)
        ));
        assert_eq!(fs::read(&path).unwrap(), b"{");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_writers_keep_every_credential() {
        use std::{sync::Arc, thread};

        let root = root("concurrent");
        let store = Arc::new(PlatformCredentialStore::new(&root).unwrap());
        let references: Vec<_> = (0..12).map(|_| reference()).collect();
        let workers: Vec<_> = references
            .iter()
            .cloned()
            .map(|credential_ref| {
                let store = Arc::clone(&store);
                thread::spawn(move || {
                    store
                        .put(&credential_ref, &SecretValue::new("value".into()))
                        .unwrap();
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        let reopened = PlatformCredentialStore::new(&root).unwrap();
        for credential_ref in references {
            assert!(reopened.exists(&credential_ref).unwrap());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn application_data_directories_isolate_identical_references() {
        let development = root("development");
        let production = root("production");
        let credential_ref = reference();
        let development_store = PlatformCredentialStore::new(&development).unwrap();
        let production_store = PlatformCredentialStore::new(&production).unwrap();
        development_store
            .put(&credential_ref, &SecretValue::new("dev-only".into()))
            .unwrap();
        assert!(!production_store.exists(&credential_ref).unwrap());
        assert!(matches!(
            production_store.delete(&credential_ref),
            Err(CredentialError::NotFound)
        ));
        assert_eq!(
            development_store
                .get(&credential_ref)
                .unwrap()
                .expose_secret(),
            "dev-only"
        );
        fs::remove_dir_all(development).unwrap();
        fs::remove_dir_all(production).unwrap();
    }

    #[test]
    fn restart_removes_only_private_orphaned_credential_temporaries() {
        let root = root("orphaned-temp");
        let credential_ref = reference();
        let store = PlatformCredentialStore::new(&root).unwrap();
        store
            .put(&credential_ref, &SecretValue::new("active".into()))
            .unwrap();
        let orphan = root.join(format!(".{CREDENTIAL_FILE_NAME}-{}.tmp", Uuid::new_v4()));
        fs::write(&orphan, b"orphaned key").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&orphan, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let unrelated = root.join(".provider-credentials.json-not-a-uuid.tmp");
        fs::write(&unrelated, b"not our temporary file").unwrap();
        let reopened = PlatformCredentialStore::new(&root).unwrap();
        assert!(!orphan.exists());
        assert!(unrelated.exists());
        assert_eq!(
            reopened.get(&credential_ref).unwrap().expose_secret(),
            "active"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let symlink_path = root.join(format!(".{CREDENTIAL_FILE_NAME}-{}.tmp", Uuid::new_v4()));
            symlink(&unrelated, &symlink_path).unwrap();
            assert!(matches!(
                PlatformCredentialStore::new(&root),
                Err(CredentialError::CorruptEntry)
            ));
            assert!(unrelated.exists());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn credential_file_is_private_and_symlinks_are_rejected() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = root("permissions");
        let store = PlatformCredentialStore::new(&root).unwrap();
        store
            .put(&reference(), &SecretValue::new("private".into()))
            .unwrap();
        let path = root.join(CREDENTIAL_FILE_NAME);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(
            PlatformCredentialStore::new(&root),
            Err(CredentialError::CorruptEntry)
        ));
        fs::remove_file(&path).unwrap();
        let target = root.join("target.json");
        fs::write(&target, b"{}").unwrap();
        symlink(&target, &path).unwrap();
        assert!(matches!(
            PlatformCredentialStore::new(&root),
            Err(CredentialError::CorruptEntry)
        ));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn dpapi_envelope_round_trips_and_supports_legacy_plaintext_migration() {
        let credential_ref = reference();
        let plaintext = serde_json::to_vec_pretty(&serde_json::json!({
            "schemaVersion": CREDENTIAL_FILE_VERSION,
            "credentials": {
                credential_ref.clone(): "secret-value-123"
            }
        }))
        .unwrap();

        // Simulated XOR protect/unprotect so envelope framing is tested on all platforms.
        let encoded = encode_dpapi_envelope(&plaintext, |bytes| {
            Ok(bytes.iter().map(|b| b ^ 0x5A).collect())
        })
        .unwrap();
        let envelope_json: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(envelope_json["format"], DPAPI_ENVELOPE_FORMAT);
        assert!(!String::from_utf8_lossy(&encoded).contains("secret-value-123"));

        let (decoded, was_legacy) = decode_dpapi_or_legacy_credential_file(&encoded, |bytes| {
            Ok(Zeroizing::new(bytes.iter().map(|b| b ^ 0x5A).collect()))
        })
        .unwrap();
        assert!(!was_legacy);
        assert_eq!(
            decoded
                .credentials
                .get(&credential_ref)
                .unwrap()
                .expose_secret(),
            "secret-value-123"
        );

        // Legacy plaintext JSON must be readable and flagged for migration.
        let (legacy_doc, was_legacy) = decode_dpapi_or_legacy_credential_file(&plaintext, |_| {
            panic!("legacy plaintext must not invoke unprotect")
        })
        .unwrap();
        assert!(was_legacy);
        assert_eq!(
            legacy_doc
                .credentials
                .get(&credential_ref)
                .unwrap()
                .expose_secret(),
            "secret-value-123"
        );

        // Unknown envelope format and invalid base64 fail closed as CorruptEntry.
        let bad_format = br#"{"format":"dpapi-v99","ciphertext":"AAAA"}"#;
        assert!(matches!(
            decode_dpapi_or_legacy_credential_file(bad_format, |_| Ok(Zeroizing::new(Vec::new()))),
            Err(CredentialError::CorruptEntry)
        ));
        let bad_base64 = br#"{"format":"dpapi-v1","ciphertext":"***not-base64***"}"#;
        assert!(matches!(
            decode_dpapi_or_legacy_credential_file(bad_base64, |_| Ok(Zeroizing::new(Vec::new()))),
            Err(CredentialError::CorruptEntry)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn windows_store_encrypts_at_rest_and_migrates_legacy_plaintext() {
        let root = root("windows-dpapi");
        let credential_ref = reference();
        let path = root.join(CREDENTIAL_FILE_NAME);
        let legacy = serde_json::to_vec_pretty(&serde_json::json!({
            "schemaVersion": CREDENTIAL_FILE_VERSION,
            "credentials": {
                credential_ref.clone(): "legacy-windows-secret"
            }
        }))
        .unwrap();
        fs::write(&path, &legacy).unwrap();

        let store = PlatformCredentialStore::new(&root).unwrap();
        assert_eq!(
            store.get(&credential_ref).unwrap().expose_secret(),
            "legacy-windows-secret"
        );
        let migrated = fs::read_to_string(&path).unwrap();
        assert!(migrated.contains("\"format\": \"dpapi-v1\""));
        assert!(!migrated.contains("legacy-windows-secret"));
        fs::remove_dir_all(root).unwrap();
    }
}
