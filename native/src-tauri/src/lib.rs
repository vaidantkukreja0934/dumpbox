use std::{
    collections::HashMap,
    io,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;

#[derive(Default)]
struct ActiveDownloads(Mutex<HashMap<String, Arc<AtomicBool>>>);

fn valid_download_id(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn safe_download_name(value: &str) -> Result<String, String> {
    let name = value.trim();
    let mut components = Path::new(name).components();
    if name.is_empty()
        || name.len() > 240
        || name.contains(['/', '\\', '\0'])
        || name.chars().any(char::is_control)
        || !matches!(components.next(), Some(Component::Normal(_)))
        || components.next().is_some()
    {
        return Err("The server returned an invalid filename.".into());
    }
    Ok(name.to_owned())
}

fn download_temp_options() -> tokio::fs::OpenOptions {
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        options.mode(0o600);
    }
    options
}

async fn publish_without_overwrite(temporary: &Path, destination: &Path) -> io::Result<()> {
    let result = tokio::fs::hard_link(temporary, destination).await;
    let _ = tokio::fs::remove_file(temporary).await;
    result
}

/// Temporary download names are `.NAME.dumpbox-PID-DOWNLOAD_ID.partial`.
/// Extract the download id from such a name; return None for anything else.
fn partial_download_id(name: &str) -> Option<String> {
    let rest = name.strip_prefix('.')?.strip_suffix(".partial")?;
    let start = rest.find(".dumpbox-")? + ".dumpbox-".len();
    let rest = &rest[start..];
    let (pid, id) = rest.split_once('-')?;
    if pid.is_empty() || !pid.bytes().all(|b| b.is_ascii_digit()) || id.is_empty() {
        return None;
    }
    Some(id.to_string())
}

/// Remove leftover temporary files from earlier crashed sessions in the chosen
/// destination folder. Only files matching our exact temp pattern that are not
/// part of an active download and are older than `min_age_secs` are removed,
/// so live transfers and unrelated user files are never touched.
async fn cleanup_stale_partials(parent: &Path, active: &ActiveDownloads, min_age_secs: u64) {
    let Ok(mut entries) = tokio::fs::read_dir(parent).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(download_id) = partial_download_id(name) else {
            continue;
        };
        let active_now = active
            .0
            .lock()
            .map(|values| values.contains_key(&download_id))
            .unwrap_or(true);
        if active_now {
            continue;
        }
        let Ok(metadata) = entry.metadata().await else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        let Ok(age) = modified.elapsed() else {
            continue;
        };
        if age.as_secs() < min_age_secs {
            continue;
        }
        let _ = tokio::fs::remove_file(entry.path()).await;
    }
}

fn emit_download_progress<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    download_id: &str,
    phase: &str,
    received: u64,
    total: Option<u64>,
) {
    let _ = app.emit_to(
        "main",
        "native-download-progress",
        serde_json::json!({
            "downloadId": download_id,
            "phase": phase,
            "received": received,
            "total": total,
        }),
    );
}

fn finish_download<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    active: &ActiveDownloads,
    download_id: &str,
    phase: &str,
    received: u64,
    total: Option<u64>,
) {
    active
        .0
        .lock()
        .ok()
        .map(|mut values| values.remove(download_id));
    emit_download_progress(app, download_id, phase, received, total);
}

#[tauri::command]
async fn save_native_download(
    app: tauri::AppHandle,
    gateway: State<'_, dumpbox_native_transport::GatewayState>,
    active: State<'_, ActiveDownloads>,
    file_id: Option<i64>,
    zip_files: Option<Vec<i64>>,
    zip_folders: Option<Vec<String>>,
    file_name: String,
    download_id: String,
) -> Result<u64, String> {
    if !valid_download_id(&download_id) {
        return Err("Invalid download request.".into());
    }
    let zip = zip_files.is_some() || zip_folders.is_some();
    if zip == file_id.is_some() {
        return Err("Choose one file or one ZIP selection.".into());
    }
    if let Some(file_id) = file_id {
        if file_id <= 0 {
            return Err("Invalid file selection.".into());
        }
    }
    let file_name = safe_download_name(&file_name)?;
    let cancelled = Arc::new(AtomicBool::new(false));
    {
        let mut downloads = active
            .0
            .lock()
            .map_err(|_| "Download state is unavailable.".to_owned())?;
        if downloads.contains_key(&download_id) {
            return Err("This download is already active.".into());
        }
        downloads.insert(download_id.clone(), cancelled.clone());
    }
    emit_download_progress(&app, &download_id, "choosing", 0, None);
    let dialog_name = file_name.clone();
    let selected = app
        .dialog()
        .file()
        .set_file_name(&dialog_name)
        .blocking_save_file();
    let Some(selected) = selected else {
        finish_download(&app, &active, &download_id, "cancelled", 0, None);
        return Err("Download cancelled.".into());
    };
    if cancelled.load(Ordering::Acquire) {
        finish_download(&app, &active, &download_id, "cancelled", 0, None);
        return Err("Download cancelled.".into());
    }
    let destination = match selected.into_path() {
        Ok(path) => path,
        Err(_) => {
            finish_download(&app, &active, &download_id, "failed", 0, None);
            return Err("This destination is not available on this platform.".into());
        }
    };
    let Some(parent) = destination.parent().filter(|path| path.is_dir()) else {
        finish_download(&app, &active, &download_id, "failed", 0, None);
        return Err("The selected destination folder is unavailable.".into());
    };
    cleanup_stale_partials(parent, &active, 300).await;
    let Some(destination_name) = destination.file_name().and_then(|value| value.to_str()) else {
        finish_download(&app, &active, &download_id, "failed", 0, None);
        return Err("The selected destination filename is invalid.".into());
    };
    let temporary = parent.join(format!(
        ".{destination_name}.dumpbox-{}-{download_id}.partial",
        std::process::id()
    ));
    let mut output = match download_temp_options().open(&temporary).await {
        Ok(file) => file,
        Err(_) => {
            finish_download(&app, &active, &download_id, "failed", 0, None);
            return Err("Could not create a temporary file in that destination.".into());
        }
    };
    emit_download_progress(&app, &download_id, "downloading", 0, None);
    let progress_app = app.clone();
    let progress_id = download_id.clone();
    let progress = move |received, total| {
        emit_download_progress(&progress_app, &progress_id, "downloading", received, total)
    };
    let result = if let Some(file_id) = file_id {
        dumpbox_native_transport::download_file_to(&gateway, file_id, &mut output, progress, || {
            cancelled.load(Ordering::Acquire)
        })
        .await
    } else {
        dumpbox_native_transport::download_zip_to(
            &gateway,
            zip_files.unwrap_or_default(),
            zip_folders.unwrap_or_default(),
            &mut output,
            {
                let app = app.clone();
                let download_id = download_id.clone();
                move |received, total| {
                    emit_download_progress(&app, &download_id, "downloading", received, total)
                }
            },
            || cancelled.load(Ordering::Acquire),
        )
        .await
    };
    if result.is_ok() && output.sync_all().await.is_err() {
        drop(output);
        let _ = tokio::fs::remove_file(&temporary).await;
        finish_download(&app, &active, &download_id, "failed", 0, None);
        return Err("Could not finish writing the selected file.".into());
    }
    drop(output);
    let bytes = match result {
        Ok(bytes) => match publish_without_overwrite(&temporary, &destination).await {
            Ok(()) => bytes,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                finish_download(&app, &active, &download_id, "failed", 0, None);
                return Err("That file already exists. Choose a different filename.".into());
            }
            Err(_) => {
                finish_download(&app, &active, &download_id, "failed", 0, None);
                return Err("Could not save the completed download to that destination.".into());
            }
        },
        Err(message) => {
            let _ = tokio::fs::remove_file(&temporary).await;
            let phase = if message == "Download cancelled." {
                "cancelled"
            } else {
                "failed"
            };
            finish_download(&app, &active, &download_id, phase, 0, None);
            return Err(message);
        }
    };
    finish_download(&app, &active, &download_id, "complete", bytes, Some(bytes));
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::{
        cleanup_stale_partials, download_temp_options, partial_download_id,
        publish_without_overwrite, ActiveDownloads,
    };

    #[cfg(unix)]
    #[tokio::test]
    async fn download_temporary_file_is_owner_only() {
        use std::{
            os::unix::fs::PermissionsExt,
            time::{SystemTime, UNIX_EPOCH},
        };

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "dumpbox-native-download-mode-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).unwrap();
        let path = directory.join("private.partial");
        let file = download_temp_options().open(&path).await.unwrap();
        let mode = file.metadata().await.unwrap().permissions().mode() & 0o777;
        drop(file);
        assert_eq!(mode, 0o600);
        tokio::fs::remove_file(path).await.unwrap();
        tokio::fs::remove_dir(directory).await.unwrap();
    }

    #[tokio::test]
    async fn existing_download_destination_is_preserved_and_temp_removed() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "dumpbox-native-download-no-clobber-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).unwrap();
        let temporary = directory.join("download.partial");
        let destination = directory.join("existing.bin");
        tokio::fs::write(&temporary, b"new contents").await.unwrap();
        tokio::fs::write(&destination, b"preserve these contents")
            .await
            .unwrap();

        let error = publish_without_overwrite(&temporary, &destination)
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"preserve these contents"
        );
        assert!(!temporary.exists());

        tokio::fs::remove_file(destination).await.unwrap();
        tokio::fs::remove_dir(directory).await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn published_native_download_remains_owner_only() {
        use std::{
            os::unix::fs::PermissionsExt,
            time::{SystemTime, UNIX_EPOCH},
        };

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "dumpbox-native-download-published-mode-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).unwrap();
        let temporary = directory.join(".complete.partial");
        let destination = directory.join("complete.bin");
        let mut file = download_temp_options().open(&temporary).await.unwrap();
        tokio::io::AsyncWriteExt::write_all(&mut file, b"synthetic test file")
            .await
            .unwrap();
        file.sync_all().await.unwrap();
        drop(file);

        publish_without_overwrite(&temporary, &destination)
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(&destination)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            tokio::fs::read(&destination).await.unwrap(),
            b"synthetic test file"
        );
        assert!(!temporary.exists());

        tokio::fs::remove_file(destination).await.unwrap();
        tokio::fs::remove_dir(directory).await.unwrap();
    }

    #[test]
    fn stale_partial_names_parse_only_our_temporary_pattern() {
        assert_eq!(
            partial_download_id(".notes.dumpbox-1234-abc-def.partial"),
            Some("abc-def".to_owned())
        );
        assert_eq!(
            partial_download_id(".notes.dumpbox-1234-abc.partial"),
            Some("abc".to_owned())
        );
        assert_eq!(partial_download_id("notes.txt"), None);
        assert_eq!(partial_download_id(".notes.dumpbox-pid-abc.partial"), None);
        assert_eq!(partial_download_id(".notes.dumpbox-1234-.partial"), None);
        assert_eq!(partial_download_id(".notes.dumpbox-1234-abc"), None);
    }

    #[tokio::test]
    async fn stale_partials_are_removed_but_active_files_are_kept() {
        use std::{
            collections::HashMap,
            sync::{
                atomic::AtomicBool,
                {Arc, Mutex},
            },
        };

        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory = std::env::temp_dir().join(format!(
            "dumpbox-native-stale-partials-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir(&directory).unwrap();

        let stale = directory.join(".old.dumpbox-9999-deadbeef.partial");
        let fresh_active = directory.join(".new.dumpbox-8888-cafe.partial");
        tokio::fs::write(&stale, b"x").await.unwrap();
        tokio::fs::write(&fresh_active, b"y").await.unwrap();

        let active = ActiveDownloads(Mutex::new(HashMap::from([(
            "cafe".to_owned(),
            Arc::new(AtomicBool::new(false)),
        )])));
        cleanup_stale_partials(&directory, &active, 0).await;

        assert!(!stale.exists(), "old inactive partial should be removed");
        assert!(
            fresh_active.exists(),
            "active transfer partial must be kept"
        );

        tokio::fs::remove_file(fresh_active).await.unwrap();
        tokio::fs::remove_dir(directory).await.unwrap();
    }
}

#[tauri::command]
fn cancel_native_download(
    active: State<'_, ActiveDownloads>,
    download_id: String,
) -> Result<(), String> {
    if !valid_download_id(&download_id) {
        return Err("Invalid download request.".into());
    }
    if let Some(flag) = active
        .0
        .lock()
        .map_err(|_| "Download state is unavailable.".to_owned())?
        .get(&download_id)
    {
        flag.store(true, Ordering::Release);
    }
    Ok(())
}

fn frontend_root(_app: &tauri::AppHandle) -> Result<PathBuf, Box<dyn std::error::Error>> {
    #[cfg(debug_assertions)]
    {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../app-dist/dumpbox");
        if !path.join("index.html").is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "Build the isolated native web client before launching Tauri.",
            )
            .into());
        }
        Ok(path)
    }
    #[cfg(not(debug_assertions))]
    {
        let path = _app.path().resource_dir()?.join("webview");
        if !path.join("index.html").is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "The bundled dumpbox web client is missing.",
            )
            .into());
        }
        Ok(path)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(ActiveDownloads::default())
        .invoke_handler(tauri::generate_handler![
            save_native_download,
            cancel_native_download
        ])
        .setup(|app| {
            let root = frontend_root(app.handle())?;
            // Persist the remembered server URL separately from the keyring
            // session. No credentials are stored in this file.
            let config_path = app
                .path()
                .app_config_dir()
                .ok()
                .map(|dir| dir.join("connection.json"));
            let gateway = tauri::async_runtime::block_on(
                dumpbox_native_transport::Gateway::bind_with_config(root, config_path),
            )
            .map_err(io::Error::other)?;
            app.manage(gateway.state.clone());
            let url = format!("{}/dumpbox/", gateway.origin);
            tauri::async_runtime::spawn(async move {
                if let Err(error) = gateway.serve().await {
                    eprintln!("dumpbox local gateway stopped: {error}");
                }
            });
            let parsed = url.parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                .title("dumpbox")
                .inner_size(1280.0, 820.0)
                .min_inner_size(360.0, 600.0)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to start dumpbox native shell");
}
