-- Relation types follow the closed vocabulary of `world_model/vocabulary.rs`.
-- Stored types get the same spelling, so the graph merges their edges. A row whose
-- new spelling would repeat an edge of the same observation is closed instead.
-- Of a single-valued type only the newest target of a source stays current.
WITH mapped AS (
  SELECT r.id,r.source_observation_id,r.source_entity_id,r.target_entity_id,
    coalesce(m.canonical,n.spelled) AS canonical
  FROM world_model_entity_relations r
  CROSS JOIN LATERAL (SELECT lower(regexp_replace(btrim(replace(r.relation_type,'_',' ')),'\s+',' ','g')) AS spelled) n
  LEFT JOIN (VALUES
  ('mother of','mutter von'),
  ('father of','vater von'),
  ('brother of','bruder von'),
  ('sister of','schwester von'),
  ('son of','sohn von'),
  ('daughter of','tochter von'),
  ('married to','verheiratet mit'),
  ('ehemann von','verheiratet mit'),
  ('ehefrau von','verheiratet mit'),
  ('ehepartner von','verheiratet mit'),
  ('partner of','partner von'),
  ('partnerin von','partner von'),
  ('lebensgefährte von','partner von'),
  ('lebensgefährtin von','partner von'),
  ('ex partner von','ex-partner von'),
  ('ex-partnerin von','ex-partner von'),
  ('ex-freund von','ex-partner von'),
  ('ex-freundin von','ex-partner von'),
  ('ex of','ex-partner von'),
  ('friend of','freund von'),
  ('friend','freund von'),
  ('freundin von','freund von'),
  ('befreundet mit','freund von'),
  ('bester freund von','freund von'),
  ('beste freundin von','freund von'),
  ('colleague of','kollege von'),
  ('kollegin von','kollege von'),
  ('boss of','vorgesetzter von'),
  ('manager of','vorgesetzter von'),
  ('chef von','vorgesetzter von'),
  ('chefin von','vorgesetzter von'),
  ('vorgesetzte von','vorgesetzter von'),
  ('knows','kennt'),
  ('bekannt mit','kennt'),
  ('works at','arbeitet bei'),
  ('works for','arbeitet bei'),
  ('employed by','arbeitet bei'),
  ('employed at','arbeitet bei'),
  ('arbeitet für','arbeitet bei'),
  ('angestellt bei','arbeitet bei'),
  ('beschäftigt bei','arbeitet bei'),
  ('works on','arbeitet an'),
  ('beteiligt an','arbeitet an'),
  ('leads','leitet'),
  ('manages','leitet'),
  ('leiter von','leitet'),
  ('leiterin von','leitet'),
  ('member of','mitglied von'),
  ('mitglied bei','mitglied von'),
  ('customer of','kunde von'),
  ('kundin von','kunde von'),
  ('owns','besitzt'),
  ('part of','teil von'),
  ('lives in','wohnt in'),
  ('lebt in','wohnt in'),
  ('wohnhaft in','wohnt in'),
  ('headquartered in','sitzt in'),
  ('located in','sitzt in'),
  ('hauptsitz in','sitzt in'),
  ('befindet sich in','sitzt in'),
  ('liegt in','sitzt in'),
  ('born in','geboren in'),
  ('comes from','stammt aus'),
  ('kommt aus','stammt aus')
  ) AS m(synonym,canonical) ON m.synonym=n.spelled
  WHERE coalesce(m.canonical,n.spelled)<>r.relation_type),
ranked AS (
  SELECT *,row_number() OVER (PARTITION BY source_observation_id,source_entity_id,target_entity_id,canonical ORDER BY id) AS position
  FROM mapped),
renamed AS (
  UPDATE world_model_entity_relations r SET relation_type=k.canonical
  FROM ranked k
  WHERE r.id=k.id AND (k.position=1 OR k.source_observation_id IS NULL)
    AND NOT EXISTS (SELECT 1 FROM world_model_entity_relations d
      WHERE d.source_observation_id=k.source_observation_id AND d.source_entity_id=k.source_entity_id
        AND d.target_entity_id=k.target_entity_id AND d.relation_type=k.canonical)
  RETURNING r.id)
UPDATE world_model_entity_relations r SET known_to=coalesce(r.known_to,r.known_from)
FROM ranked k
WHERE r.id=k.id AND r.id NOT IN (SELECT id FROM renamed);

UPDATE world_model_entity_relations prior SET known_to=latest.known_from
FROM world_model_entity_relations latest
WHERE prior.relation_type IN ('verheiratet mit','arbeitet bei','wohnt in','sitzt in','geboren in','stammt aus')
  AND latest.relation_type=prior.relation_type AND latest.source_entity_id=prior.source_entity_id
  AND (latest.user_id,latest.persona_id,latest.workspace_id)=(prior.user_id,prior.persona_id,prior.workspace_id)
  AND latest.target_entity_id<>prior.target_entity_id
  AND prior.known_to IS NULL AND latest.known_to IS NULL
  AND (latest.known_from,latest.id::text)>(prior.known_from,prior.id::text);
