#!/bin/bash
# WebDAV regression matrix (curl-level) for the DumpBox server.
#
# Env:
#   DAV_BASE   collection URL WITH trailing slash, e.g.
#              https://host:8444/dumpbox/webdav/
#   DAV_USER   WebDAV device username (dumpbox account)
#   DAV_PASS   WebDAV device password (token)
#   DAV_HREF   expected prefix of every <D:href> (e.g. /dumpbox/webdav/ or /webdav/)
set -u
BASE="${DAV_BASE:?set DAV_BASE}"
USER="${DAV_USER:?set DAV_USER}"
PASS="${DAV_PASS:?set DAV_PASS}"
HREF="${DAV_HREF:-}"
NOSLASH="${BASE%/}"
TMP=$(mktemp -d)
CNT_OK=0; CNT_BAD=0

check() { # label expected actual
  if [ "$2" = "$3" ]; then CNT_OK=$((CNT_OK+1)); echo "  OK  [$1] ($2)";
  else CNT_BAD=$((CNT_BAD+1)); echo "  FAIL [$1] expected=$2 actual=$3"; fi
}

code() { curl -s -k -o /dev/null -w '%{http_code}' "$@"; }

echo "== OPTIONS =="
h=$(curl -s -k -i -X OPTIONS -u "$USER:$PASS" "$BASE" -D - -o /dev/null)
c=$(echo "$h" | head -1 | awk '{print $2}')
check "OPTIONS 200" 200 "$c"
echo "$h" | grep -qi '^DAV: 1, 2' && check "DAV header" ok ok || check "DAV header" ok missing

echo "== PROPFIND Depth 0 =="
c=$(code -X PROPFIND -H 'Depth: 0' -H 'Content-Type: application/xml' --data '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>' -u "$USER:$PASS" "$BASE")
check "Depth0 207" 207 "$c"
h0=$(curl -s -k -u "$USER:$PASS" -X PROPFIND -H 'Depth: 0' "$BASE")
echo "$h0" | grep -q "<D:href>${HREF}</D:href>" && check "Depth0 href canonical" ok ok || check "Depth0 href canonical" ok missing

echo "== PROPFIND Depth 1 =="
c=$(code -X PROPFIND -H 'Depth: 1' -u "$USER:$PASS" "$BASE")
check "Depth1 207" 207 "$c"
h1=$(curl -s -k -u "$USER:$PASS" -X PROPFIND -H 'Depth: 1' "$BASE")
for h in $(echo "$h1" | grep -o '<D:href>[^<]*</D:href>' | sed 's#</\?D:href>##g'); do
  case "$h" in
    "${HREF}"*) check "href prefix" ok ok ;;
    *) check "href prefix ($h)" ok bad ;;
  esac
done

echo "== canonical redirect (GET/HEAD on non-slash root) =="
if [ "$NOSLASH" != "$BASE" ]; then
  c=$(code -I -u "$USER:$PASS" "$NOSLASH")
  check "HEAD no-slash redirect" 308 "$c"
  loc=$(curl -s -k -I -u "$USER:$PASS" "$NOSLASH" | grep -i '^location:' | tr -d '\r' | awk '{print $2}')
  case "$loc" in
    */) check "redirect Location trailing slash" ok ok ;;
    *) check "redirect Location trailing slash ($loc)" ok bad ;;
  esac
else
  echo "  skip (base already has slash)"
fi

echo "== MKCOL =="
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/mkcol-a")
check "MKCOL no-slash 201" 201 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/mkcol-b/")
check "MKCOL trailing 201" 201 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/FILES/nested-1/")
check "MKCOL nested 201" 201 "$c"
c=$(code -X MKCOL -H 'Content-Type: application/xml' --data '<?xml version="1.0"?><D:mkcol xmlns:D="DAV:"><D:set><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:set></D:mkcol>' -u "$USER:$PASS" "$BASE/mkcol-c")
check "MKCOL xml-body 201" 201 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/mkcol-ü-测试")
check "MKCOL unicode 201" 201 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/mkcol-a")
check "MKCOL duplicate 405" 405 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/mkcol-b")
check "MKCOL duplicate2 405" 405 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/nope/nested-2")
check "MKCOL missing parent 409" 409 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/")
check "MKCOL root rejected 403/409" 403 "$c"
c=$(code -X MKCOL -u "$USER:$PASS" "$BASE/FILES")
case "$c" in 403|405) check "MKCOL existing folder rejected" ok ok ;; *) check "MKCOL existing folder rejected (got $c)" ok bad ;; esac

echo "== PUT/GET/MOVE/DELETE =="
printf 'dav-matrix-probe\n' > "$TMP/put.txt"
c=$(code -T "$TMP/put.txt" -u "$USER:$PASS" "$BASE/mkcol-a/probe.txt")
check "PUT 201" 201 "$c"
c=$(code -u "$USER:$PASS" "$BASE/mkcol-a/probe.txt")
check "GET 200" 200 "$c"
curl -s -k -u "$USER:$PASS" "$BASE/mkcol-a/probe.txt" -o "$TMP/got.txt"
cmp -s "$TMP/put.txt" "$TMP/got.txt" && check "GET byte-compare" ok ok || check "GET byte-compare" ok bad
c=$(code -X MOVE -H "Destination: $BASE/mkcol-a/moved.txt" -u "$USER:$PASS" "$BASE/mkcol-a/probe.txt")
check "MOVE 201" 201 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/mkcol-a/moved.txt")
check "DELETE file 204" 204 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/mkcol-a")
check "DELETE dir 204" 204 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/mkcol-b")
check "DELETE dir2 204" 204 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/FILES/nested-1")
check "DELETE nested 204" 204 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/mkcol-c")
check "DELETE dir3 204" 204 "$c"
c=$(code -X DELETE -u "$USER:$PASS" "$BASE/mkcol-ü-测试")
check "DELETE unicode 204" 204 "$c"

echo "== auth negatives =="
c=$(code -X PROPFIND -H 'Depth: 0' "$BASE")
check "no auth 401" 401 "$c"
c=$(code -X PROPFIND -H 'Depth: 0' -u "$USER:wrong-password" "$BASE")
check "wrong auth 401" 401 "$c"

rm -rf "$TMP"
echo "RESULT pass=$CNT_OK fail=$CNT_BAD"
[ "$CNT_BAD" -eq 0 ]
