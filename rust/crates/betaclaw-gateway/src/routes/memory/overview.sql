WITH scope AS MATERIALIZED (
 SELECT document_id AS id, kind, purpose, decision, revision, pinned, confirmed, support, uses, importance,
        confidence, primary_id, occurred_at, last_used_at, synced_at, last_error, failures, retry_at,
        subject, observation_id, CASE WHEN decision<>'sensitive' THEN slot END AS slot,
        CASE WHEN decision<>'sensitive' THEN content END AS content,
        CASE WHEN NOT enrolled THEN 'unregistered'
             WHEN last_error IS NOT NULL THEN 'failed'
             WHEN lease IS NOT NULL THEN 'running'
             WHEN decision='ready' AND fingerprint=revision THEN 'synced'
             WHEN decision<>'ready' AND fingerprint='' THEN 'excluded'
             ELSE 'pending' END AS sync
 FROM world_model_memory_review WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3
), filtered AS (
 SELECT * FROM scope WHERE ($4='' OR decision=$4 OR kind=$4 OR purpose=$4 OR sync=$4
    OR ($4='pinned' AND pinned) OR ($4='review' AND decision IN ('conflict','sensitive')))
    AND ($5='' OR strpos(lower(content),lower($5))>0)
), page AS (
 SELECT id,kind,purpose,decision,revision,pinned,confirmed,support,uses,importance,confidence,primary_id,
        occurred_at AS "occurredAt",last_used_at AS "lastUsedAt",synced_at AS "syncedAt",
        failures,retry_at AS "retryAt",sync,subject,observation_id AS "observationId",slot,content
 FROM filtered
 ORDER BY (decision='conflict') DESC,(sync='failed') DESC,pinned DESC,subject,slot,occurred_at DESC,id
 LIMIT 25 OFFSET $6
), queue AS (
 SELECT count(*) FILTER(WHERE revision IS DISTINCT FROM fingerprint) AS outstanding,
        count(*) FILTER(WHERE last_error IS NOT NULL) AS errors
 FROM world_model_hindsight_current c JOIN
   (SELECT user_id,persona_id,workspace_id,document_id,last_error FROM world_model_hindsight) h
 USING(user_id,persona_id,workspace_id,document_id)
 WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3
)
SELECT jsonb_build_object(
 'items',coalesce((SELECT jsonb_agg(page) FROM page),'[]'::jsonb),
 'total',(SELECT count(*) FROM filtered),
 'summary',jsonb_build_object(
   'ready',count(*) FILTER(WHERE decision='ready'),
   'synced',count(*) FILTER(WHERE sync='synced'),
   'pending',(SELECT outstanding FROM queue),
   'errors',(SELECT errors FROM queue),
   'conflicts',count(*) FILTER(WHERE decision='conflict'),
   'superseded',count(*) FILTER(WHERE decision='superseded'),
   'duplicates',count(*) FILTER(WHERE decision='duplicate'),
   'archived',count(*) FILTER(WHERE decision IN ('archived','inactive')),
   'protected',count(*) FILTER(WHERE decision='sensitive')
 )) AS report FROM scope
