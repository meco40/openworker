WITH target AS (
 SELECT primary_id,decision FROM world_model_memory_review
 WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3
   AND document_id=$4 AND revision=$5 AND enrolled AND decision<>'sensitive'
), members AS (
 SELECT v.document_id FROM world_model_memory_review v JOIN target t ON t.primary_id=v.primary_id
 WHERE v.user_id=$1 AND v.persona_id=$2 AND v.workspace_id=$3 AND v.enrolled
 AND (v.document_id=$4 OR $6='archive')
)
UPDATE world_model_hindsight h SET
 pinned=CASE $6 WHEN 'pin' THEN true WHEN 'unpin' THEN false WHEN 'archive' THEN false ELSE pinned END,
 archived_at=CASE $6 WHEN 'archive' THEN now() WHEN 'restore' THEN NULL ELSE archived_at END,
 restored_at=CASE WHEN $6='restore' THEN now() ELSE restored_at END
FROM members m WHERE h.user_id=$1 AND h.persona_id=$2 AND h.workspace_id=$3 AND h.document_id=m.document_id
RETURNING h.document_id
