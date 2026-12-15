-- Preserve the originals and history. Eligibility is recalculated at read and sync time.
ALTER TABLE world_model_hindsight
 ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS archived_at timestamptz,
 ADD COLUMN IF NOT EXISTS restored_at timestamptz,
 ADD COLUMN IF NOT EXISTS last_used_at timestamptz,
 ADD COLUMN IF NOT EXISTS uses bigint NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS failures integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS last_error text,
 ADD COLUMN IF NOT EXISTS synced_at timestamptz;
GRANT UPDATE (pinned,archived_at,restored_at,last_used_at,uses) ON world_model_hindsight TO world_model_app;

CREATE OR REPLACE VIEW world_model_memory_review WITH (security_invoker=true) AS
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
), assessed AS (
 SELECT classified.*,
 disposition='eligible' AND (
 (slot IS NOT NULL AND min(answer) OVER slot_group<>max(answer) OVER slot_group)
 OR (predicate IS NOT NULL AND min(polarity) OVER polarity_group<>max(polarity) OVER polarity_group)
 ) AS conflict,
 row_number() OVER duplicate_group AS position,
 count(*) OVER duplicate_group AS support,
 first_value(document_id) OVER duplicate_group AS primary_id
 FROM classified
 WINDOW slot_group AS (PARTITION BY user_id,persona_id,workspace_id,subject,slot,disposition),
 polarity_group AS (PARTITION BY user_id,persona_id,workspace_id,subject,predicate,coalesce(target,phrase),disposition),
 duplicate_group AS (PARTITION BY user_id,persona_id,workspace_id,kind,purpose,subject,slot,disposition,normalized
 ORDER BY enrolled DESC,pinned DESC,confirmed DESC,confidence DESC,importance DESC,occurred_at DESC,document_id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
)
SELECT assessed.*,
 CASE WHEN disposition<>'eligible' THEN disposition WHEN conflict THEN 'conflict'
      WHEN position>1 THEN 'duplicate' ELSE 'ready' END AS decision
FROM assessed;
GRANT SELECT ON world_model_memory_review TO world_model_app,world_model_worker;

CREATE OR REPLACE VIEW world_model_hindsight_current WITH (security_invoker=true) AS
SELECT h.user_id,h.persona_id,h.workspace_id,h.document_id,h.fingerprint,h.retry_at,h.lease,
 s.content,to_char(s.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp,
 coalesce(s.revision,'') AS revision,s.kind,s.purpose,s.confidence,s.importance,s.pinned,s.confirmed,s.support,
 s.uses,s.subject::text AS subject,
 extract(epoch FROM now()-greatest(s.changed,s.last_used_at))/86400 AS age_days
FROM world_model_hindsight h LEFT JOIN world_model_memory_review s
 ON (h.user_id,h.persona_id,h.workspace_id,h.document_id)=(s.user_id,s.persona_id,s.workspace_id,s.document_id) AND s.decision='ready';
