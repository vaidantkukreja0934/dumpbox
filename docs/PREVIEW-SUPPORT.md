# DumpBox preview support matrix (v1.1.1)

This document describes exactly what the built-in viewer can and cannot do in
supported browsers (Chromium/Chrome/Edge, Firefox, Safari/iPadOS). It is the
source of truth for “previewable” claims — do not claim support that is not in
this table without evidence.

## Architecture

* Every preview streams through the authenticated endpoint
  `/dumpbox/api/files/:id/preview` (the app also accepts the equivalent
  unprefixed path). Serving uses the managed-file HTTP layer:
  * `Accept-Ranges: bytes`, `ETag`, `Last-Modified`, `If-Range`,
    `Content-Range`, HTTP 206 partial responses and HTTP 416 for invalid
    ranges — all handled without buffering the file in memory (streamed from a
    root-confined file descriptor).
  * `Content-Disposition: inline; filename*=UTF-8''...` for inline previews.
  * Unauthenticated preview/download requests return 401.
  * SVG and HTML-class MIME types receive a sandbox CSP on the preview response
    (`sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline';
    frame-ancestors 'self'`).
* Kind classification comes from the MIME type first, then the file extension
  (see `frontend/src/ui.jsx` `kindOf`). Backend MIME inference is in
  `backend/core/mime-infer.js`.

## Matrix

| Category | Extensions (worked example) | In-app behavior | Browser notes / fallback |
| --- | --- | --- | --- |
| **PDF** | `.pdf` | Rendered with local PDF.js 4.10 (worker bundled, one page at a time, zoom/scroll, page navigation). Error state shows the message + Download button. | Works in all supported browsers (incl. older Chrome/Firefox; main-thread fallback polyfill retained). Large PDFs are streamed; PDF.js uses range requests when available. |
| **Images** | `.jpg .jpeg .png .gif .webp .bmp .svg .tif .tiff .heic .heif .avif .ico` | `<img>` preview (and thumbnails). | SVG is rendered inside `<img>` (no script/active-content execution, per HTML spec). HEIC/AVIF depend on browser codec support (Safari/iPadOS yes; Chromium on Linux requires OS support). |
| **Video** | `.mp4 .m4v .webm .mov .mkv .avi .wmv .flv .m4v .ogv .ts .3gp` | HTML5 `<video>` with controls, autoplay (muted allowed), inline playback on iPad. | Playback depends on the browser's codec/container support (H.264/AAC in MP4 and VP8/VP9 in WebM are safest). If the media cannot start, an explicit “Could not play this video…” state with Download replaces the silent broken player. |
| **Audio** | `.mp3 .wav .flac .ogg .oga .opus .m4a .aac .wma .aiff .aif .mid .midi` | HTML5 `<audio>` with controls + autoplay. | Same unsupported-state fallback as video. |
| **Documents (text/office)** | `.txt .md .csv .json .log .yaml .yml .docx .doc .odt .rtf .xlsx .xls .pptx .ppt` | No in-app renderer: opening shows “No preview available for this file type.” with a Download button. | Download is the correct fallback; no active content is ever rendered. |
| **Archives** | `.zip .rar .7z .tar .gz .bz2 .xz` | No in-app preview → Download. | — |
| Anything else | any | No in-app preview → Download. | — |

## Safety notes

* HTML files are **never** previewed or rendered (`kind` = `doc` for `text/*`
  only when the extension matches none of the preview categories; an `.html`
  file falls into `file` → Download). No `dangerouslySetInnerHTML` exists in
  the viewer.
* SVG previews are served with the sandbox CSP and rendered via `<img>`;
  SVG-as-document execution is not supported by design.
* Preview and download endpoints are session-authenticated; public share
  previews (`/api/public/share/:token/preview`) re-use the same HTTP layer and
  remain token-scoped.

## Verification hooks

`test/integration/preview-flows.test.mjs` asserts: 401 unauth; real-PDF inline
headers; `Accept-Ranges`/206/416/HEAD; large-stream range integrity; SVG CSP;
text inline. `PdfViewer.jsx` and `MediaPreview.jsx` are covered by build and
manual browser checks on desktop and iPad (representative real files).
