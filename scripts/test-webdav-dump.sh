#!/bin/bash
# WebDAV DUMP-management regression suite (curl-level).
#
# Confirms the @dump virtual root stays protected while its descendants behave
# exactly like FILES: MKCOL/PUT/GET/MOVE/COPY/DELETE with Trash integration,
# traversal rejection, and unchanged FILES behavior.
#
# Env:
#   DAV_BASE   collection URL WITH trailing slash (https://host:8444/dumpbox/webdav/)
#   DAV_USER   WebDAV account username
#   DAV_PASS   WebDAV device password (token)
#   API_URL    optional API root (https://host:8444/dumpbox/api) to verify Trash
#   API_COOKIE optional cookie jar path used with API_URL
set -u
BASE="${DAV_BASE:?set DAV_BASE}"
USER="${DAV_USER:?set DAV_USER}"
PASS="${DAV_PASS:?set DAV_PASS}"
API="${API_URL:-}"
JAR="${API_COOKIE:-}"
SUF="$(date +%s)"
CNT_OK=0; CNT_BAD=0
TMP=$(mktemp -d)

check() { # label expected actual
  if [ "$2" = "$3" ]; then CNT_OK=$((CNT_OK+1)); echo "  OK  [$1] ($2)";
  else CNT_BAD=$((CNT_BAD+1)); echo "  FAIL [$1] expected=$2 actual=$3"; fi
}
code() { curl -s -k -o /dev/null -w '%{http_code}' "$@"; }

echo "== root protection =="
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/DUMP")
check "MKCOL DUMP root 403" 403 "$c"
printf 'root\n' > "$TMP/root.txt"
c=$(code -T "$TMP/root.txt" -u "$USER:$PASS" "$BASE/DUMP")
check "PUT DUMP root 403" 403 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/DUMP")
check "DELETE DUMP root 403" 403 "$c"
c=$(code -X MOVE -H "Destination: $BASE/DUMP/renamed" -u "$USER:$PASS" "$BASE/DUMP")
check "MOVE DUMP root 403" 403 "$c"
c=$(code -X COPY -H "Destination: $BASE/DUMP/copy" -u "$USER:$PASS" "$BASE/DUMP")
check "COPY DUMP root 403" 403 "$c"

echo "== FILES unchanged =="
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/FILES/sanity-$SUF")
check "MKCOL FILES 201" 201 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/FILES/sanity-$SUF")
check "DELETE FILES 204" 204 "$c"

echo "== MKCOL inside DUMP =="
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF")
check "MKCOL DUMP child 201" 201 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF/nested")
check "MKCOL DUMP nested 201" 201 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF")
check "MKCOL duplicate 405" 405 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/DUMP/no-such-parent/$SUF")
check "MKCOL missing parent 409" 409 "$c"

echo "== traversal =="
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/DUMP/..%2Fetc-evil")
case "$c" in 400|404|403) check "traversal rejected" ok ok ;; *) check "traversal rejected (got $c)" ok bad ;; esac

echo "== PUT/GET inside DUMP =="
printf 'top-content-%s\n' "$SUF" > "$TMP/top.txt"
c=$(code -T "$TMP/top.txt" -u "$USER:$PASS" "$BASE/DUMP/top-$SUF.txt")
check "PUT DUMP file 201" 201 "$c"
c=$(code -u "$USER:$PASS" "$BASE/DUMP/top-$SUF.txt")
check "GET DUMP file 200" 200 "$c"
curl -s -k -u "$USER:$PASS" "$BASE/DUMP/top-$SUF.txt" -o "$TMP/got-top.txt"
cmp -s "$TMP/top.txt" "$TMP/got-top.txt" && check "GET byte-compare" ok ok || check "GET byte-compare" ok bad
printf 'inner-content-%s\n' "$SUF" > "$TMP/inner.txt"
c=$(code -T "$TMP/inner.txt" -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF/nested/inner.txt")
check "PUT DUMP nested 201" 201 "$c"
c=$(code -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF/nested/inner.txt")
check "GET DUMP nested 200" 200 "$c"
curl -s -k -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF/nested/inner.txt" -o "$TMP/got-inner.txt"
cmp -s "$TMP/inner.txt" "$TMP/got-inner.txt" && check "nested byte-compare" ok ok || check "nested byte-compare" ok bad

echo "== MOVE/COPY inside DUMP =="
c=$(code -X MOVE -H "Destination: $BASE/DUMP/top-moved-$SUF.txt" -u "$USER:$PASS" "$BASE/DUMP/top-$SUF.txt")
check "MOVE file 201" 201 "$c"
c=$(code -u "$USER:$PASS" "$BASE/DUMP/top-moved-$SUF.txt")
check "MOVE dest readable 200" 200 "$c"
c=$(code -u "$USER:$PASS" "$BASE/DUMP/top-$SUF.txt")
check "MOVE source gone 404" 404 "$c"
c=$(code -X COPY -H "Destination: $BASE/DUMP/copied-$SUF.txt" -u "$USER:$PASS" "$BASE/DUMP/top-moved-$SUF.txt")
check "COPY file 201" 201 "$c"
c=$(code -u "$USER:$PASS" "$BASE/DUMP/copied-$SUF.txt")
check "COPY dest readable 200" 200 "$c"
c=$(code -X COPY -H "Destination: $BASE/DUMP/copied-$SUF.txt" -H "Overwrite: F" -u "$USER:$PASS" "$BASE/DUMP/top-moved-$SUF.txt")
check "COPY no-overwrite 412" 412 "$c"
c=$(code -X MOVE -H "Destination: $BASE/DUMP/dumpdir-$SUF/renamed" -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF/nested")
check "MOVE dir child 201" 201 "$c"
c=$(code -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF/renamed/inner.txt")
check "MOVE dir child readable 200" 200 "$c"

echo "== DELETE + Trash =="
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/DUMP/dumpdir-$SUF")
check "DELETE DUMP dir 204" 204 "$c"
c=$(code -X PROPFIND -H 'Depth: 1' -u "$USER:$PASS" "$BASE/DUMP")
check "PROPFIND DUMP 207" 207 "$c"
h1=$(curl -s -k -u "$USER:$PASS" -X PROPFIND -H 'Depth: 1' "$BASE/DUMP")
echo "$h1" | grep -q "dumpdir-$SUF" && check "deleted dir absent" ok bad || check "deleted dir absent" ok ok
echo "$h1" | grep -q "copied-$SUF.txt" && check "remaining file present" ok ok || check "remaining file present" ok bad
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/DUMP/copied-$SUF.txt")
check "DELETE DUMP file 204" 204 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/DUMP/top-moved-$SUF.txt")
check "DELETE DUMP file2 204" 204 "$c"

if [ -n "$API" ] && [ -n "$JAR" ]; then
  echo "== Trash integration (API) =="
  curl -s -k -b "$JAR" "$API/v1/trash" -o "$TMP/trash.json"
  python3 - "$TMP/trash.json" "$SUF" <<'EOF'
import json,sys
data=json.load(open(sys.argv[1]))
items=data.get('data',data) if isinstance(data,dict) else data
names=[]
for it in items:
    if isinstance(it,dict): names.append(it.get('name') or it.get('originalName') or '')
found=[n for n in names if sys.argv[2] in n]
print('trash_contains_suffix=1' if found else 'trash_contains_suffix=0')
for it in items:
    if isinstance(it,dict) and sys.argv[2] in (it.get('name') or it.get('originalName') or ''):
        print('trash_item_id='+str(it.get('id')))
EOF
else
  echo "  skip (API_URL/API_COOKIE not provided)"
fi

rm -rf "$TMP"
echo "RESULT pass=$CNT_OK fail=$CNT_BAD"
[ "$CNT_BAD" -eq 0 ]
