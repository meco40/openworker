-- Run through psql with -X -v user_id=... -v persona_id=... -v workspace_id=...
-- Inventory by default. -v apply=1 explicitly enrolls current sources in one scope.
\set ON_ERROR_STOP on
\if :{?apply}
\else
\set apply 0
\endif
BEGIN;
SELECT world_model_set_scope(:'user_id', :'persona_id', :'workspace_id');
CREATE TEMP TABLE eligible ON COMMIT DROP AS
 SELECT user_id,persona_id,workspace_id,document_id
 FROM world_model_memory_review
 WHERE user_id=:'user_id' AND persona_id=:'persona_id' AND workspace_id=:'workspace_id'
   AND user_id<>'' AND persona_id<>''
   AND decision IN ('ready','duplicate')
 EXCEPT
 SELECT user_id,persona_id,workspace_id,document_id FROM world_model_hindsight
 WHERE user_id=:'user_id' AND persona_id=:'persona_id' AND workspace_id=:'workspace_id';
SELECT split_part(document_id,'-',1) AS kind,count(*) FROM eligible GROUP BY kind ORDER BY kind;
\if :apply
 INSERT INTO world_model_hindsight(user_id,persona_id,workspace_id,document_id)
 SELECT user_id,persona_id,workspace_id,document_id FROM eligible ON CONFLICT DO NOTHING;
 COMMIT;
\else
 ROLLBACK;
\endif
