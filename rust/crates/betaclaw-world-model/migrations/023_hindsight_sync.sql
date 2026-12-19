-- Managed databases may provide their own monitoring or lack preload support.
DO $$
BEGIN
 IF 'pg_stat_statements' = ANY(regexp_split_to_array(current_setting('shared_preload_libraries'), '\s*,\s*'))
    AND (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) THEN
   CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
 END IF;
END $$;

-- Only a wake-up signal. The scheduler still discovers scopes and checks RLS.
CREATE FUNCTION wm_hindsight_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pg_notify('wm_hindsight_changed','');
 RETURN NULL;
END $$;

CREATE TRIGGER wm_hindsight_wake AFTER INSERT OR UPDATE OF pinned,archived_at,restored_at
 ON world_model_hindsight FOR EACH ROW EXECUTE FUNCTION wm_hindsight_wake();
DO $$
DECLARE source text;
BEGIN
 FOREACH source IN ARRAY ARRAY['memory_items','assertions','entity_relations','events','tasks','entities'] LOOP
   EXECUTE format('CREATE TRIGGER wm_hindsight_wake AFTER UPDATE OR DELETE ON %I
     FOR EACH ROW EXECUTE FUNCTION wm_hindsight_wake()', 'world_model_'||source);
 END LOOP;
END $$;

-- The prospective worker updates leases and retry times even when nothing changes.
CREATE OR REPLACE TRIGGER wm_hindsight_wake
 AFTER UPDATE OF question,missing_information,status,do_not_ask_before,created_at OR DELETE
 ON world_model_open_loops FOR EACH ROW EXECUTE FUNCTION wm_hindsight_wake();

-- The review view underestimates ready rows. Avoid quadratic rescans only here.
CREATE FUNCTION wm_hindsight_claim(text,text,text)
RETURNS TABLE(document_id text, lease text, revision text, content text, stamp text, kind text, remove boolean)
LANGUAGE plpgsql SECURITY INVOKER SET enable_nestloop=off AS $$
BEGIN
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
