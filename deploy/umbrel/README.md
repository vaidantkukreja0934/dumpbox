# dumpbox on UmbrelOS — STATUS: NOT SUPPORTED

The files in this directory are a **scaffolding template only**. They are not
validated against the UmbrelOS store, there is no published image, and we do
not claim UmbrelOS support.

What exists:
- `dumpbox-umbrel-manifest.yml.template` — draft manifest with `<CHANGE_ME>`
  placeholders; header documents the validation checklist.
- No generated store package, no icon assets, no tested image.

Until the checklist in the manifest header is completed (build image per
`docs/DOCKER.md`, validate against current store format, run on a real
UmbrelOS device, record acceptance), treat **UmbrelOS as unsupported**.
The product's supported paths are the Linux `install.sh` flow and Docker (see
`docs/PLATFORM-MATRIX.md`).
