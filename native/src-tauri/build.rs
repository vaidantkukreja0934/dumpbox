fn main() {
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new()
                .commands(&["save_native_download", "cancel_native_download"]),
        ),
    )
    .expect("failed to build the Tauri command permission manifest");
}
