-- READ-ONLY report. Run it ONLY against a COPY of the database:
--   cp data/dumpbox.db /tmp/dumpbox-copy.db
--   sqlite3 -readonly /tmp/dumpbox-copy.db < scripts/share-ownership-report.sql
-- It changes nothing and prints no share tokens.
.headers on
.mode column

.print '== 1. Bundles: what the opt-in backfill WOULD do =='
WITH item_owner AS (
  SELECT i.bundle_id AS bundle_id,
         CASE i.item_type WHEN 'file' THEN f.user_id ELSE fo.user_id END AS owner
  FROM share_bundle_items i
  LEFT JOIN files f ON i.item_type='file' AND f.id=i.file_id
  LEFT JOIN folders fo ON i.item_type='folder' AND fo.id=i.folder_id
)
SELECT b.id, b.created_at, b.expires_at, b.revoked_at,
       COUNT(io.bundle_id) AS items,
       COUNT(io.owner) AS items_with_owner,
       COUNT(DISTINCT io.owner) AS distinct_owners,
       MIN(io.owner) AS candidate_owner,
       CASE WHEN COUNT(io.bundle_id)>0
             AND COUNT(io.bundle_id)=COUNT(io.owner)
             AND COUNT(DISTINCT io.owner)=1
            THEN 'WOULD_ASSIGN' ELSE 'STAYS_UNOWNED' END AS verdict
FROM share_bundles b LEFT JOIN item_owner io ON io.bundle_id=b.id
GROUP BY b.id ORDER BY verdict, b.id;

.print '== 2. Folder shares on folders with NO owner (will answer 410 after the patch) =='
SELECT s.id AS share_id, f.id AS folder_id, f.path, s.created_at, s.expires_at, s.revoked_at
FROM folder_shares s JOIN folders f ON f.id=s.folder_id
WHERE f.user_id IS NULL;

.print '== 3. Folder shares that CURRENTLY expose files of other owners =='
SELECT s.id AS share_id, f.path, f.user_id AS folder_owner,
       COUNT(DISTINCT x.user_id) AS distinct_file_owners,
       SUM(x.user_id IS NOT f.user_id) AS foreign_or_unowned_files,
       s.revoked_at
FROM folder_shares s JOIN folders f ON f.id=s.folder_id
JOIN files x ON x.trashed_at IS NULL AND (x.folder=f.path OR x.folder LIKE f.path||'/%')
GROUP BY s.id HAVING foreign_or_unowned_files > 0;

.print '== 4. Rows with no owner =='
SELECT (SELECT COUNT(*) FROM files   WHERE user_id IS NULL) AS files_no_owner,
       (SELECT COUNT(*) FROM folders WHERE user_id IS NULL) AS folders_no_owner,
       (SELECT COUNT(*) FROM share_bundles WHERE revoked_at IS NULL) AS active_bundles;

.print '== 5. File shares per file owner (no creator column exists, so provenance cannot be proven) =='
SELECT f.user_id AS file_owner, COUNT(*) AS file_shares,
       SUM(s.revoked_at IS NULL) AS not_revoked
FROM shares s JOIN files f ON f.id=s.file_id GROUP BY f.user_id;

.print '== 6. Foreign keys that currently reference share rows (informational) =='
PRAGMA foreign_key_list(share_bundle_items);
PRAGMA foreign_key_list(shares);
PRAGMA foreign_key_list(folder_shares);

.print '== 7. Ownerless FOLDERS (created by older code paths; folder shares on them answer 410 after the patch) =='
SELECT id, path, created_at FROM folders WHERE user_id IS NULL ORDER BY path;

.print '== 8. Ownerless FILES by folder (invisible in the file manager today; WebDAV/shares/notes need an owner) =='
SELECT folder, COUNT(*) AS files, MIN(created_at) AS first_created, MAX(created_at) AS last_created
FROM files WHERE user_id IS NULL GROUP BY folder ORDER BY files DESC;

.print '== 9. Ownerless files attached to notes, with the owner(s) of the notes that reference them =='
SELECT f.id AS file_id, f.original_name, f.folder,
       COUNT(DISTINCT n.user_id) AS referencing_owners,
       MIN(n.user_id) AS candidate_owner,
       GROUP_CONCAT(DISTINCT n.user_id) AS all_referencing_owners
FROM files f
JOIN note_attachments a ON a.file_id=f.id
JOIN notes n ON n.id=a.note_id
WHERE f.user_id IS NULL
GROUP BY f.id ORDER BY f.id;

.print '== 10. Existing note attachments that point at a file owned by ANOTHER user (residue of the attach bug; rows are kept) =='
SELECT a.note_id, n.user_id AS note_owner, a.file_id, f.user_id AS file_owner, a.source, a.created_at
FROM note_attachments a
JOIN notes n ON n.id=a.note_id
JOIN files f ON f.id=a.file_id
WHERE f.user_id IS NOT NULL AND f.user_id <> n.user_id;

.print '== 11. Active public note shares (informational) =='
SELECT s.note_id, n.user_id AS note_owner, s.created_at, s.expires_at, s.revoked_at
FROM note_shares s JOIN notes n ON n.id=s.note_id WHERE s.revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- NOTHING BELOW IS EXECUTED. Assigning owners is a manual decision, never automatic.
-- If, after reading sections 7-9, you are certain all ownerless rows belong to one
-- account (for example a single-user install), you may run something like this
-- yourself on a COPY first, with the numeric user id substituted:
--
--   UPDATE files   SET user_id = <ID> WHERE user_id IS NULL;
--   UPDATE folders SET user_id = <ID> WHERE user_id IS NULL;
--
-- Do not run it if rows may belong to different people.
-- ---------------------------------------------------------------------------
