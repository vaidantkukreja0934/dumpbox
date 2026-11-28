import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

function createDownloadId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `dbx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Shared native save adapter. The webview sends only a server file id and a
 * display name; Rust owns authentication, the native save dialog, and writes.
 * Mobile implementations can keep this call shape while handling content URIs
 * in their platform-specific Rust adapter.
 */
export async function saveNativeFile(
  fileId,
  fileName,
  { signal, onProgress, zipFiles, zipFolders, downloadId } = {},
) {
  const id = downloadId ?? createDownloadId();
  const unlisten = await listen("native-download-progress", ({ payload }) => {
    if (payload?.downloadId === id) onProgress?.(payload);
  });
  const cancel = () => {
    void invoke("cancel_native_download", { downloadId: id }).catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  try {
    return await invoke("save_native_download", {
      fileId,
      zipFiles,
      zipFolders,
      fileName,
      downloadId: id,
    });
  } finally {
    signal?.removeEventListener("abort", cancel);
    unlisten();
  }
}
