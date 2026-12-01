#!/usr/bin/env bash
# Isolated DumpBox PDF-preview + nested-folder regression test. Boots a
# throwaway server on temp dirs and verifies:
#   - PDF upload with generic MIME is inferred as application/pdf
#   - /api/v1/files/:id/preview responds with Content-Type application/pdf,
#     Content-Disposition inline, Accept-Ranges bytes, X-Frame-Options
#     SAMEORIGIN, and requires authentication (401 without session)
#   - ranges (206) still stream correctly
#   - nested-folder listing returns files with folder paths so frontend
#     category tabs can search recursively
set -u
PORT=${PORT:-3998}
ROOT=$(CDPATH="" cd -- "$(dirname -- "$0")/.." && pwd)
DATADIR=/tmp/opencode/dumpbox-pdf-data
STORDIR=/tmp/opencode/dumpbox-pdf-storage
FIX=/tmp/opencode/dumpbox-pdf-fixtures
COOKIE=/tmp/opencode/dumpbox-pdf-cookie.txt
rm -rf "$DATADIR" "$STORDIR" "$FIX" "$COOKIE"
mkdir -p "$DATADIR" "$STORDIR" "$FIX"

# Minimal but valid PDF (1 page, 100 bytes payload) — real PDF magic, small.
printf '%%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 200 200]>>endobj\nxref\n0 4\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n0\n%%%%EOF\n' > "$FIX/sample.pdf"

OLD=$(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -oP 'pid=\K[0-9]+' | head -1)
[ -n "${OLD:-}" ] && kill "$OLD" 2>/dev/null && sleep 1

( cd "$ROOT" && exec env PORT=$PORT DUMPBOX_DATA_DIR="$DATADIR" DUMPBOX_STORAGE_DIR="$STORDIR" \
  DUMPBOX_REGISTRATION_ENABLED=true DUMPBOX_TEST_FIXTURE=1 \
  node backend/server.js > /tmp/opencode/dumpbox-pdf-server.log 2>&1 ) &
SRV=$!
trap 'kill $SRV 2>/dev/null; rm -rf "$DATADIR" "$STORDIR" "$FIX" "$COOKIE"' EXIT

for i in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
  if [ "$i" = 60 ]; then echo "SERVER DID NOT START"; tail -40 /tmp/opencode/dumpbox-pdf-server.log; exit 1; fi
done
echo "== server healthy on :$PORT"

fail() { echo "FAIL: $1"; exit 1; }
BASE="http://127.0.0.1:$PORT"

curl -fsS -X POST "$BASE/api/v1/auth/register" \
  -H 'Content-Type: application/json' -d '{"username":"pdfuser","password":"S3curePass123!"}' >/dev/null || fail "register"
curl -fsS -c "$COOKIE" -X POST "$BASE/api/v1/auth/login" \
  -H 'Content-Type: application/json' -d '{"username":"pdfuser","password":"S3curePass123!"}' >/dev/null || fail "login"

# 1. upload PDF with generic MIME into a nested folder
RESP=$(curl -fsS -b "$COOKIE" -H "Origin: $BASE" -X POST "$BASE/api/v1/files" \
  -F "folder=Pdfs/Bio Pdfs/Ch 1" \
  -F "files=@$FIX/sample.pdf;type=application/octet-stream") || fail "upload pdf"
ID=$(echo "$RESP" | python3 -c 'import json,sys; f=json.load(sys.stdin)["data"]["files"][0]; print(f["id"]); import sys as s; s.stderr.write("mime="+str(f["mimeType"])+"\n")')
echo "  uploaded pdf id=$ID"
echo "$RESP" | python3 -c 'import json,sys; f=json.load(sys.stdin)["data"]["files"][0]; assert f["mimeType"]=="application/pdf", ("mime", f["mimeType"]); assert f.get("folderPath")=="Pdfs/Bio Pdfs/Ch 1", ("folderPath", f.get("folderPath")); print("  upload mime+folder OK")'

# 2. preview headers with auth
PREV=$(curl -fsS -b "$COOKIE" -sI "$BASE/api/v1/files/$ID/preview")
echo "$PREV" | grep -qi '^content-type: application/pdf' || fail "preview content-type"
echo "$PREV" | grep -qi '^content-disposition: inline' || fail "preview content-disposition"
echo "$PREV" | grep -qi '^accept-ranges: bytes' || fail "preview accept-ranges"
echo "$PREV" | grep -qi '^x-frame-options: SAMEORIGIN' || fail "preview x-frame-options"
echo "  preview headers OK"

# 3. preview requires auth
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/api/v1/files/$ID/preview")
[ "$CODE" = "401" ] || fail "preview without auth expected 401, got $CODE"
echo "  unauth preview 401 OK"

# 4. range request streams 206
RANGE=$(curl -fsS -b "$COOKIE" -H 'Range: bytes=0-49' -o /tmp/opencode/dumpbox-pdf-range.bin -D - \
  "$BASE/api/v1/files/$ID/preview" | grep -i '^HTTP/' | head -1)
echo "$RANGE" | grep -q '206' || fail "range expected 206, got: $RANGE"
SIZE=$(stat -c%s /tmp/opencode/dumpbox-pdf-range.bin)
[ "$SIZE" = "50" ] || fail "range body size expected 50, got $SIZE"
echo "  range 206 OK ($SIZE bytes)"

# 5. nested-folder listing includes the file with its folder path
LIST=$(curl -fsS -b "$COOKIE" "$BASE/api/v1/files?trash=0")
echo "$LIST" | python3 -c '
import json,sys
fs=json.load(sys.stdin)["data"]
nested=[f for f in fs if f.get("folderPath")=="Pdfs/Bio Pdfs/Ch 1"]
assert nested, "nested file missing from listing"
print("  nested listing OK (folder path preserved)")
'

# 6. public share preview: create share, then fetch preview without auth
SHRESP=$(curl -fsS -b "$COOKIE" -H "Origin: $BASE" -X POST "$BASE/api/shares" \
  -H 'Content-Type: application/json' \
  -d "{\"type\":\"file\",\"fileId\":$ID,\"expiresAt\":null,\"oneTime\":false,\"maxDownloads\":null,\"password\":null}") || fail "create share"
TOKEN=$(echo "$SHRESP" | python3 -c 'import json,sys; print(json.load(sys.stdin)["share"]["token"])')
PUBPREV=$(curl -fsS -sI "$BASE/api/public/share/$TOKEN/preview")
echo "$PUBPREV" | grep -qi '^content-type: application/pdf' || fail "public preview content-type"
echo "$PUBPREV" | grep -qi '^content-disposition: inline' || fail "public preview content-disposition"
echo "$PUBPREV" | grep -qi '^content-type: application/pdf' || fail "public preview content-type"
PUBRANGE=$(curl -fsS -H 'Range: bytes=0-49' -o /tmp/opencode/dumpbox-pdf-pubrange.bin -D - \
  "$BASE/api/public/share/$TOKEN/preview" | grep -i '^HTTP/' | head -1)
echo "$PUBRANGE" | grep -q '206' || fail "public range expected 206, got: $PUBRANGE"
PUBSIZE=$(stat -c%s /tmp/opencode/dumpbox-pdf-pubrange.bin)
[ "$PUBSIZE" = "50" ] || fail "public range body size expected 50, got $PUBSIZE"
# revoked share must refuse preview (same 410 gate as expiry/limits)
curl -fsS -b "$COOKIE" -H "Origin: $BASE" -X DELETE "$BASE/api/shares/$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1],safe=''))" "$TOKEN")" >/dev/null || fail "revoke share"
REVCODE=$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/api/public/share/$TOKEN/preview")
[ "$REVCODE" = "410" ] || fail "revoked share preview expected 410, got $REVCODE"
echo "  public share PDF preview OK (inline, range 206, revoked refused)"

echo "== PDF preview + nested folder + public share all OK"
