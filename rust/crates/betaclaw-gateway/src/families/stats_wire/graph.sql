WITH edges AS (
 SELECT 'relation-'||id AS id,source_entity_id AS source,target_entity_id AS target,
        relation_type,confidence,valid_from,source_observation_id
 FROM world_model_entity_relations
 WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3
   AND known_from<=$6::timestamptz AND (known_to IS NULL OR known_to>$6)
   AND valid_from<=$6 AND (valid_to IS NULL OR valid_to>$6)
 UNION ALL
 SELECT 'assertion-'||id,subject_id,object_id,predicate,confidence,valid_from,source_observation_id
 FROM world_model_assertions
 WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3 AND polarity=1
   AND (status='active' OR (status='superseded' AND known_to IS NOT NULL))
   AND known_from<=$6 AND (known_to IS NULL OR known_to>$6)
   AND valid_from<=$6 AND (valid_to IS NULL OR valid_to>$6)
), grouped AS (
 SELECT e.*, row_number() OVER (PARTITION BY e.source,e.target,lower(trim(relation_type))
          ORDER BY e.confidence DESC,e.valid_from DESC,e.id) AS position,
        count(*) OVER edge_group AS support,
        bool_or(coalesce(r.conflict,false)) OVER edge_group AS conflict
 FROM edges e
 LEFT JOIN world_model_memory_review r ON r.user_id=$1 AND r.persona_id=$2 AND r.workspace_id=$3
   AND r.document_id=e.id
 WHERE e.source<>e.target AND e.source=ANY($4::uuid[]) AND e.target=ANY($4::uuid[])
   AND (r.archived_at IS NULL OR r.archived_at>$6) AND coalesce(r.decision,'')<>'sensitive'
 WINDOW edge_group AS (PARTITION BY e.source,e.target,lower(trim(relation_type)))
)
SELECT id,source::text,target::text,relation_type AS "relationType",confidence,
       valid_from AS "validFrom",source_observation_id::text AS "sourceObservationId",support,conflict
FROM grouped WHERE position=1
ORDER BY confidence DESC,valid_from DESC,id LIMIT $5
