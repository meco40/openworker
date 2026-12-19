-- The review decision is stored per document. The sync worker refreshes it once per
-- claim, so recall reads stored columns instead of ranking the whole scope per request.
-- A newer statement about a single-valued fact supersedes an older one. Only a tie
-- at the newest time stays a conflict for manual review.
ALTER TABLE world_model_hindsight
 ADD COLUMN IF NOT EXISTS decision text,
 ADD COLUMN IF NOT EXISTS assessed text,
 ADD COLUMN IF NOT EXISTS kind text,
 ADD COLUMN IF NOT EXISTS purpose text,
 ADD COLUMN IF NOT EXISTS confidence real,
 ADD COLUMN IF NOT EXISTS importance integer,
 ADD COLUMN IF NOT EXISTS confirmed boolean,
 ADD COLUMN IF NOT EXISTS support bigint,
 ADD COLUMN IF NOT EXISTS subject text,
 ADD COLUMN IF NOT EXISTS changed timestamptz;

DROP VIEW IF EXISTS world_model_hindsight_current;
DROP VIEW IF EXISTS world_model_memory_review;

CREATE VIEW world_model_memory_review WITH (security_invoker=true) AS
WITH raw AS (
 SELECT s.*, h.document_id IS NOT NULL AS enrolled, coalesce(h.pinned,false) AS pinned,
 h.archived_at,h.restored_at,h.last_used_at,coalesce(h.uses,0) AS uses,
 h.fingerprint,h.retry_at,h.lease,h.synced_at,h.last_error,coalesce(h.failures,0) AS failures,
 coalesce(m.importance,3) AS importance,coalesce(m.confidence,a.confidence,r.confidence,0.8) AS confidence,
 coalesce(m.lifecycle_status='confirmed',false) AS confirmed,
 coalesce(m.updated_at,s.occurred_at) AS changed,
 CASE WHEN m.metadata->>'purpose'='goal' THEN 'goal'
      WHEN m.memory_type='preference' THEN 'preference'
      WHEN m.memory_type='avoidance' THEN 'avoidance' ELSE 'knowledge' END AS purpose,
 CASE WHEN m.metadata->>'purpose'='goal' OR s.document_id LIKE 'task-%' OR s.document_id LIKE 'loop-%' THEN 'prospective'
      WHEN m.memory_type IN ('preference','avoidance','personality_trait') THEN 'personal'
      WHEN m.memory_type IN ('lesson','workflow_pattern') THEN 'procedural'
      WHEN s.document_id LIKE 'event-%' THEN 'episodic'
      WHEN r.id IS NOT NULL OR a.object_id IS NOT NULL THEN 'relational'
      ELSE 'semantic' END AS kind,
 coalesce(a.subject_id,r.source_entity_id) AS subject,
 lower(trim(regexp_replace(s.content,'[[:space:]]+',' ','g'))) AS normalized,
 lower(trim(coalesce(a.object_value,m.content))) AS phrase,
 lower(trim(coalesce(a.predicate,r.relation_type))) AS predicate,
 coalesce(a.polarity,1) AS polarity,
 coalesce(a.object_id,r.target_entity_id)::text AS target,
 nullif(lower(trim(m.metadata->>'factKey')),'') AS explicit_key,
 coalesce(m.source_observation_id,a.source_observation_id,r.source_observation_id) AS observation_id
 FROM world_model_hindsight_sources s
 LEFT JOIN world_model_hindsight h USING(user_id,persona_id,workspace_id,document_id)
 LEFT JOIN world_model_memory_items m ON s.document_id='memory-'||m.id AND (s.user_id,s.persona_id,s.workspace_id)=(m.user_id,m.persona_id,m.workspace_id)
 LEFT JOIN world_model_assertions a ON s.document_id='assertion-'||a.id AND (s.user_id,s.persona_id,s.workspace_id)=(a.user_id,a.persona_id,a.workspace_id)
 LEFT JOIN world_model_entity_relations r ON s.document_id='relation-'||r.id AND (s.user_id,s.persona_id,s.workspace_id)=(r.user_id,r.persona_id,r.workspace_id)
), classified AS (
 SELECT raw.*,
 CASE WHEN content ~* '(-----BEGIN [A-Z ]*PRIVATE KEY|bearer[[:space:]]+[a-z0-9._-]{12,}|(passwort|password|api[_ -]?key|secret|access[_ -]?token)[[:space:]]*[:=]|sk-[a-zA-Z0-9_-]{16,})' THEN 'sensitive'
      WHEN document_id LIKE 'memory-%' AND EXISTS (
          SELECT 1 FROM world_model_memory_items m WHERE 'memory-'||m.id=raw.document_id
          AND (m.user_id,m.persona_id,m.workspace_id)=(raw.user_id,raw.persona_id,raw.workspace_id)
          AND (m.metadata->>'securityFlag' IN ('blocked','suspicious')
             OR (m.metadata->>'expiresAt' IS NOT NULL AND CASE
               WHEN pg_input_is_valid(m.metadata->>'expiresAt','timestamp with time zone')
               THEN (m.metadata->>'expiresAt')::timestamptz<=now() ELSE true END))) THEN 'sensitive'
      WHEN archived_at IS NOT NULL THEN 'archived'
      WHEN NOT pinned AND NOT confirmed AND importance<=2 AND kind IN ('semantic','episodic')
       AND greatest(changed,restored_at,last_used_at)<now()-interval '180 days' THEN 'inactive'
      ELSE 'eligible' END AS disposition,
 CASE WHEN explicit_key IS NOT NULL THEN 'explicit:'||explicit_key
      WHEN predicate IN ('birthdate','date_of_birth','geburtsdatum','current_address','primary_email','current_location','current_city','headquarters','wohnort','hauptsitz','timezone','preferred_language','office_location','lives_in') THEN predicate
      WHEN purpose IN ('preference','avoidance') THEN 'choice:'||phrase
      ELSE substring(phrase from '^((?:mein[e]? |my |ich |i )?(?:wohnort|geburtsdatum|hauptsitz|firmensitz|zeitzone|muttersprache|lieblingsfarbe|büro|bürostandort|home city|birthdate|timezone|primary email|wohne in|live in))(?: ist | is |:|=| )')
 END AS slot,
 CASE WHEN purpose IN ('preference','avoidance') THEN purpose
 ELSE concat_ws(':',polarity,coalesce(target,regexp_replace(phrase,'[. ]+$',''))) END AS answer,
 encode(sha256(convert_to(jsonb_build_array(content,extract(epoch FROM occurred_at))::text,'UTF8')),'hex') AS revision
 FROM raw
), latest AS (
 SELECT classified.*,
 max(occurred_at) OVER slot_group AS slot_newest,
 max(occurred_at) OVER polarity_group AS polarity_newest
 FROM classified
 WINDOW slot_group AS (PARTITION BY user_id,persona_id,workspace_id,subject,slot,disposition),
 polarity_group AS (PARTITION BY user_id,persona_id,workspace_id,subject,predicate,coalesce(target,phrase),disposition)
), assessed AS (
 SELECT latest.*,
 disposition='eligible' AND (
 (slot IS NOT NULL AND min(answer) FILTER (WHERE occurred_at=slot_newest) OVER slot_group
   <>max(answer) FILTER (WHERE occurred_at=slot_newest) OVER slot_group)
 OR (predicate IS NOT NULL AND min(polarity) FILTER (WHERE occurred_at=polarity_newest) OVER polarity_group
   <>max(polarity) FILTER (WHERE occurred_at=polarity_newest) OVER polarity_group)
 ) AS conflict,
 disposition='eligible' AND (
 (slot IS NOT NULL AND occurred_at<slot_newest
   AND answer<>max(answer) FILTER (WHERE occurred_at=slot_newest) OVER slot_group)
 OR (predicate IS NOT NULL AND occurred_at<polarity_newest
   AND polarity<>max(polarity) FILTER (WHERE occurred_at=polarity_newest) OVER polarity_group)
 ) AS superseded,
 row_number() OVER duplicate_group AS position,
 count(*) OVER duplicate_group AS support,
 first_value(document_id) OVER duplicate_group AS primary_id
 FROM latest
 WINDOW slot_group AS (PARTITION BY user_id,persona_id,workspace_id,subject,slot,disposition),
 polarity_group AS (PARTITION BY user_id,persona_id,workspace_id,subject,predicate,coalesce(target,phrase),disposition),
 duplicate_group AS (PARTITION BY user_id,persona_id,workspace_id,kind,purpose,subject,slot,disposition,normalized
 ORDER BY enrolled DESC,pinned DESC,confirmed DESC,confidence DESC,importance DESC,occurred_at DESC,document_id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
)
SELECT assessed.*,
 CASE WHEN disposition<>'eligible' THEN disposition WHEN conflict THEN 'conflict'
      WHEN superseded THEN 'superseded'
      WHEN position>1 THEN 'duplicate' ELSE 'ready' END AS decision
FROM assessed;
GRANT SELECT ON world_model_memory_review TO world_model_app,world_model_worker;

-- A document is recallable only while its stored assessment matches the live source.
-- A source that changed after the assessment has an empty revision until the next claim.
CREATE VIEW world_model_hindsight_current WITH (security_invoker=true) AS
SELECT h.user_id,h.persona_id,h.workspace_id,h.document_id,h.fingerprint,h.retry_at,h.lease,
 CASE WHEN live.ready THEN s.content END AS content,
 CASE WHEN live.ready THEN to_char(s.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS stamp,
 CASE WHEN live.ready THEN h.assessed ELSE '' END AS revision,
 h.kind,h.purpose,h.confidence,h.importance,h.pinned,h.confirmed,h.support,h.uses,h.subject,
 extract(epoch FROM now()-greatest(h.changed,h.last_used_at))/86400 AS age_days
FROM world_model_hindsight h
LEFT JOIN world_model_hindsight_sources s USING(user_id,persona_id,workspace_id,document_id)
CROSS JOIN LATERAL (SELECT h.decision='ready' AND s.content IS NOT NULL AND h.assessed=
 encode(sha256(convert_to(jsonb_build_array(s.content,extract(epoch FROM s.occurred_at))::text,'UTF8')),'hex')
 AS ready) live;
GRANT SELECT ON world_model_hindsight_current TO world_model_app,world_model_worker;

-- Refreshes the stored assessment of one scope. Rows without a source keep their
-- columns; the live revision check above already excludes them.
CREATE FUNCTION wm_hindsight_assess(text,text,text) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET enable_nestloop=off AS $$
DECLARE changed_rows integer;
BEGIN
 UPDATE world_model_hindsight h SET decision=r.decision,assessed=r.revision,kind=r.kind,
   purpose=r.purpose,confidence=r.confidence,importance=r.importance,confirmed=r.confirmed,
   support=r.support,subject=r.subject::text,changed=r.changed
 FROM world_model_memory_review r
 WHERE h.user_id=$1 AND h.persona_id=$2 AND h.workspace_id=$3
   AND r.user_id=$1 AND r.persona_id=$2 AND r.workspace_id=$3 AND r.document_id=h.document_id
   AND (h.decision,h.assessed,h.kind,h.purpose,h.confidence,h.importance,h.confirmed,h.support,h.subject,h.changed)
   IS DISTINCT FROM (r.decision,r.revision,r.kind,r.purpose,r.confidence,r.importance,r.confirmed,r.support,r.subject::text,r.changed);
 GET DIAGNOSTICS changed_rows = ROW_COUNT;
 RETURN changed_rows;
END $$;
REVOKE ALL ON FUNCTION wm_hindsight_assess(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wm_hindsight_assess(text,text,text) TO world_model_worker;

-- The claim assesses first, so it never projects or removes on a stale decision.
CREATE OR REPLACE FUNCTION wm_hindsight_claim(text,text,text)
RETURNS TABLE(document_id text, lease text, revision text, content text, stamp text, kind text, remove boolean)
LANGUAGE plpgsql SECURITY INVOKER SET enable_nestloop=off AS $$
BEGIN
 PERFORM wm_hindsight_assess($1,$2,$3);
 RETURN QUERY
 WITH candidate AS (
   SELECT v.document_id,v.revision,v.content,v.stamp,v.kind,f.failures,
          (v.fingerprint<>'' OR v.lease IS NOT NULL OR f.failures>0) AS remove
   FROM world_model_hindsight_current v JOIN world_model_hindsight f
     USING(user_id,persona_id,workspace_id,document_id)
   WHERE v.user_id=$1 AND v.persona_id=$2 AND v.workspace_id=$3
     AND v.revision IS DISTINCT FROM v.fingerprint AND (v.retry_at IS NULL OR v.retry_at<=now())
   ORDER BY (v.revision='') DESC, v.retry_at NULLS FIRST, v.document_id LIMIT 6
 ), selected AS (
   SELECT c.* FROM candidate c WHERE
     CASE WHEN EXISTS (SELECT 1 FROM candidate WHERE failures>0)
     THEN c.document_id=(SELECT min(x.document_id) FROM candidate x WHERE x.failures>0)
     ELSE true END
 )
 UPDATE world_model_hindsight h SET lease=gen_random_uuid(),retry_at=now()+interval '3 minutes',fingerprint=NULL
 FROM selected s WHERE h.user_id=$1 AND h.persona_id=$2 AND h.workspace_id=$3
 AND h.document_id=s.document_id AND (h.retry_at IS NULL OR h.retry_at<=now())
 RETURNING h.document_id,h.lease::text,s.revision,s.content,s.stamp,s.kind,s.remove;
END $$;
REVOKE ALL ON FUNCTION wm_hindsight_claim(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wm_hindsight_claim(text,text,text) TO world_model_worker;

-- Existing rows get their assessment now, so recall stays correct before the next claim.
UPDATE world_model_hindsight h SET decision=r.decision,assessed=r.revision,kind=r.kind,
  purpose=r.purpose,confidence=r.confidence,importance=r.importance,confirmed=r.confirmed,
  support=r.support,subject=r.subject::text,changed=r.changed
FROM world_model_memory_review r
WHERE (r.user_id,r.persona_id,r.workspace_id,r.document_id)=(h.user_id,h.persona_id,h.workspace_id,h.document_id);
