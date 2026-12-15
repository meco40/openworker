-- Registrations contain no memory text. Only newly inserted rows are enrolled.
-- Existing data requires explicit, scoped enrollment by the operator.
CREATE TABLE IF NOT EXISTS world_model_hindsight (
 user_id text NOT NULL, persona_id text NOT NULL, workspace_id text NOT NULL,
 document_id text NOT NULL, fingerprint text, retry_at timestamptz, lease uuid,
 PRIMARY KEY (user_id,persona_id,workspace_id,document_id)
);
ALTER TABLE world_model_hindsight ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS wm_scope_policy ON world_model_hindsight;
CREATE POLICY wm_scope_policy ON world_model_hindsight USING (
 current_setting('world_model.user_id',true)=user_id AND
 current_setting('world_model.persona_id',true)=persona_id AND
 current_setting('world_model.workspace_id',true)=workspace_id
);
GRANT SELECT, INSERT ON world_model_hindsight TO world_model_app,world_model_worker;
GRANT UPDATE ON world_model_hindsight TO world_model_worker;

CREATE OR REPLACE FUNCTION wm_hindsight_register() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO world_model_hindsight(user_id,persona_id,workspace_id,document_id)
 VALUES(NEW.user_id,NEW.persona_id,NEW.workspace_id,TG_ARGV[0]||NEW.id::text)
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;

DO $$
DECLARE entry text[];
BEGIN
 FOREACH entry SLICE 1 IN ARRAY ARRAY[
 ['memory_items','memory-'],['assertions','assertion-'],['entity_relations','relation-'],
 ['events','event-'],['tasks','task-'],['open_loops','loop-']
 ] LOOP
 EXECUTE format('CREATE OR REPLACE TRIGGER wm_hindsight_insert AFTER INSERT ON %I
 FOR EACH ROW EXECUTE FUNCTION wm_hindsight_register(%L)','world_model_'||entry[1],entry[2]);
 END LOOP;
END $$;

-- Always recheck the original row under the caller's RLS policy, even for
-- successful Hindsight hits. Historical and deleted records cannot be recalled.
CREATE OR REPLACE VIEW world_model_hindsight_sources WITH (security_invoker=true) AS
SELECT user_id,persona_id,workspace_id,'memory-'||id AS document_id,
 content,created_at AS occurred_at
FROM world_model_memory_items
WHERE deleted_at IS NULL AND lifecycle_status IN ('new','confirmed')
UNION ALL
SELECT a.user_id,a.persona_id,a.workspace_id,'assertion-'||a.id,
 concat_ws(' ',s.canonical_name,CASE a.polarity WHEN -1 THEN 'NICHT' END,
 a.predicate,coalesce(o.canonical_name,a.object_value)),a.valid_from
FROM world_model_assertions a
JOIN world_model_entities s ON s.id=a.subject_id AND (s.user_id,s.persona_id,s.workspace_id)=(a.user_id,a.persona_id,a.workspace_id)
LEFT JOIN world_model_entities o ON o.id=a.object_id AND (o.user_id,o.persona_id,o.workspace_id)=(a.user_id,a.persona_id,a.workspace_id)
WHERE a.status='active' AND a.polarity<>0 AND (a.object_id IS NULL OR o.id IS NOT NULL)
 AND a.known_from<=now() AND a.known_to IS NULL AND a.valid_from<=now() AND (a.valid_to IS NULL OR a.valid_to>now())
UNION ALL
SELECT r.user_id,r.persona_id,r.workspace_id,'relation-'||r.id,
 concat_ws(' ',s.canonical_name,r.relation_type,t.canonical_name),r.valid_from
FROM world_model_entity_relations r
JOIN world_model_entities s ON s.id=r.source_entity_id AND (s.user_id,s.persona_id,s.workspace_id)=(r.user_id,r.persona_id,r.workspace_id)
JOIN world_model_entities t ON t.id=r.target_entity_id AND (t.user_id,t.persona_id,t.workspace_id)=(r.user_id,r.persona_id,r.workspace_id)
WHERE r.known_from<=now() AND r.known_to IS NULL AND r.valid_from<=now() AND (r.valid_to IS NULL OR r.valid_to>now())
UNION ALL
SELECT user_id,persona_id,workspace_id,'task-'||id,
 concat_ws(' ','Aufgabe',title,status,due_at),created_at FROM world_model_tasks
WHERE status IN ('planned','in_progress','waiting','proposed')
UNION ALL
SELECT user_id,persona_id,workspace_id,'event-'||id,
 concat_ws(' ','Termin',title,status,scheduled_for),created_at FROM world_model_events
WHERE status IN ('planned','in_progress','completed','proposed')
UNION ALL
SELECT user_id,persona_id,workspace_id,'loop-'||id,
 concat_ws(' ','Offene Frage',question,missing_information),created_at FROM world_model_open_loops
WHERE status IN ('open','scheduled','asked') AND (do_not_ask_before IS NULL OR do_not_ask_before<=now());
GRANT SELECT ON world_model_hindsight_sources TO world_model_app,world_model_worker;

CREATE OR REPLACE VIEW world_model_hindsight_current WITH (security_invoker=true) AS
SELECT h.*,s.content,to_char(s.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp,
 CASE WHEN s.content IS NULL THEN '' ELSE
 encode(sha256(convert_to(jsonb_build_array(s.content,extract(epoch FROM s.occurred_at))::text,'UTF8')),'hex')
 END AS revision
FROM world_model_hindsight h LEFT JOIN world_model_hindsight_sources s
 USING(user_id,persona_id,workspace_id,document_id);
GRANT SELECT ON world_model_hindsight_current TO world_model_app,world_model_worker;
