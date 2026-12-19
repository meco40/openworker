//! Port of `src/server/world-model/projector/normalizeExtraction.ts:1-87`.

use crate::world_model::types::{EventStatus, Modality};

use super::types::{
    ConfidenceSummary, ProjectedAssertion, ProjectedEntity, ProjectedEvent, ProjectedOpenLoop,
    ProjectedOpenLoopType, ProjectedRelation, ProjectedTask, WorldModelProjection,
};

#[derive(Debug, Clone, PartialEq)]
pub struct ExtractionEvent {
    pub event_type: String,
    pub subject: String,
    pub start_date: String,
    pub end_date: String,
    pub source_seq: Vec<i64>,
    pub confirmation_signals: Vec<String>,
    pub is_confirmation: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExtractionRelation {
    pub target_name: String,
    pub relation_type: String,
    /// The relation points from the target to the entity that lists it.
    pub incoming: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExtractionEntity {
    pub name: String,
    pub category: String,
    pub owner: String,
    pub aliases: Option<Vec<String>>,
    pub relations: Vec<ExtractionRelation>,
    pub source_seq: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FactEvidence {
    pub seq: i64,
    pub role: String,
    pub quote: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct KnowledgeExtraction {
    pub fact_evidence: std::collections::BTreeMap<String, FactEvidence>,
    pub facts: Vec<String>,
    pub fact_subjects: std::collections::BTreeMap<String, String>,
    /// The [`FACT_KEYS`](crate::world_model::vocabulary::FACT_KEYS) entry of a single-valued fact.
    pub fact_keys: std::collections::BTreeMap<String, String>,
    pub events: Vec<ExtractionEvent>,
    pub entities: Vec<ExtractionEntity>,
    pub action_items: Vec<String>,
    pub open_points: Vec<String>,
    pub confidence: f64,
    pub episode: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NormalizeExtractionInput {
    pub result: KnowledgeExtraction,
    pub workspace_id: String,
    pub user_id: String,
    pub persona_id: String,
}

pub(super) const CONVERSATION_SUBJECT: &str = "Gesprächskontext";

fn valid_name(input: &NormalizeExtractionInput, name: &str) -> bool {
    let name = name.trim();
    !name.is_empty()
        && !name.eq_ignore_ascii_case(&input.persona_id)
        && !name.eq_ignore_ascii_case(&input.user_id)
        && uuid::Uuid::parse_str(name).is_err()
}

// Only resolve names attested by this extraction. Never treat a scope ID
// as a person, even when replaying an old window without subject metadata.
fn fact_subject<'a>(input: &'a NormalizeExtractionInput, fact: &str) -> &'a str {
    let Some(name) = input.result.fact_subjects.get(fact) else {
        return CONVERSATION_SUBJECT;
    };
    let name = name.trim().to_lowercase();
    if !valid_name(input, &name) {
        return CONVERSATION_SUBJECT;
    }
    // If both "Herr Name" and "Name" are present with reciprocal aliases,
    // use the exact form. The scoped person lookup reconciles both later.
    let mut exact = input
        .result
        .entities
        .iter()
        .filter(|e| e.name.to_lowercase() == name);
    if let (Some(entity), None) = (exact.next(), exact.next()) {
        return &entity.name;
    }
    let mut matches = input.result.entities.iter().filter(|entity| {
        valid_name(input, &entity.name)
            && (entity.name.to_lowercase() == name
                || entity
                    .aliases
                    .iter()
                    .flatten()
                    .any(|alias| alias.to_lowercase() == name))
    });
    match (matches.next(), matches.next()) {
        (Some(entity), None) => &entity.name,
        _ => CONVERSATION_SUBJECT,
    }
}

/// `normalizeExtraction(input)` — `normalizeExtraction.ts:25-95`.
pub fn normalize_extraction(input: &NormalizeExtractionInput) -> WorldModelProjection {
    let result = &input.result;
    let base_seq = result
        .events
        .first()
        .and_then(|event| event.source_seq.first())
        .copied()
        .unwrap_or(0);
    let confidence = if result.confidence == 0.0 || result.confidence.is_nan() {
        0.7
    } else {
        result.confidence
    };
    let assertions = result
        .facts
        .iter()
        .enumerate()
        .map(|(index, fact)| {
            let subject = fact_subject(input, fact);
            // A key replaces the previous fact of the same subject. The shared
            // conversation subject stands for many people, so it never takes one.
            let predicate = match result.fact_keys.get(fact) {
                Some(key) if subject != CONVERSATION_SUBJECT => key.clone(),
                _ => "fact".into(),
            };
            ProjectedAssertion {
                subject: subject.to_owned(),
                predicate,
                object_value: Some(fact.clone()),
                modality: Modality::Reported,
                confidence,
                source_message_seq: result
                    .fact_evidence
                    .get(fact)
                    .map_or(base_seq + index as i64, |source| source.seq),
            }
        })
        .collect();
    let events = result
        .events
        .iter()
        .map(|event| ProjectedEvent {
            title: if event.subject.is_empty() {
                event.event_type.clone()
            } else {
                event.subject.clone()
            },
            event_type: event.event_type.clone(),
            scheduled_for: (!event.start_date.is_empty()).then(|| event.start_date.clone()),
            ends_at: (!event.end_date.is_empty()).then(|| event.end_date.clone()),
            status: EventStatus::Planned,
            replaces_event_id: None,
            source_message_seq: event.source_seq.first().copied().unwrap_or(0),
        })
        .collect::<Vec<_>>();
    let entities = result
        .entities
        .iter()
        .filter(|entity| valid_name(input, &entity.name))
        .map(|entity| ProjectedEntity {
            canonical_name: entity.name.clone(),
            category: entity.category.clone(),
            owner: entity.owner.clone(),
            aliases: entity.aliases.clone().unwrap_or_default(),
            source_message_seq: entity.source_seq.first().copied().unwrap_or(0),
        })
        .collect();
    let relations = result
        .entities
        .iter()
        .flat_map(|entity| {
            entity.relations.iter().map(|relation| {
                let (source, target) = (entity.name.clone(), relation.target_name.clone());
                let (source_entity, target_entity) = if relation.incoming {
                    (target, source)
                } else {
                    (source, target)
                };
                ProjectedRelation {
                    source_entity,
                    target_entity,
                    relation_type: crate::world_model::vocabulary::canonical_relation_type(
                        &relation.relation_type,
                    ),
                    confidence: if entity.source_seq.first().copied().unwrap_or(0) != 0 {
                        0.8
                    } else {
                        0.7
                    },
                    source_message_seq: entity.source_seq.first().copied().unwrap_or(0),
                }
            })
        })
        .collect();
    let tasks = result
        .action_items
        .iter()
        .enumerate()
        .map(|(index, title)| ProjectedTask {
            title: title.clone(),
            requester: input.user_id.clone(),
            assignee: input.persona_id.clone(),
            source_message_seq: base_seq + index as i64,
        })
        .collect();
    let open_loops = result
        .open_points
        .iter()
        .enumerate()
        .map(|(index, question)| ProjectedOpenLoop {
            loop_type: ProjectedOpenLoopType::MissingContext,
            question: Some(question.clone()),
            deduplication_key: question.clone(),
            source_message_seq: base_seq + index as i64,
        })
        .collect();
    let total = result.facts.len()
        + result.events.len()
        + result.entities.len()
        + relations_len(&result.entities)
        + result.action_items.len();
    WorldModelProjection {
        assertions,
        events: events.clone(),
        entities,
        relations,
        open_loops,
        tasks,
        confidence_summary: ConfidenceSummary {
            total,
            confident: events.len(),
        },
    }
}

fn relations_len(entities: &[ExtractionEntity]) -> usize {
    entities.iter().map(|entity| entity.relations.len()).sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_unique_aliases_but_never_turns_ids_or_ambiguous_names_into_people() {
        let person = |name: &str, alias: &str| ExtractionEntity {
            name: name.into(),
            category: "person".into(),
            owner: "persona".into(),
            aliases: Some(vec![alias.into()]),
            relations: vec![],
            source_seq: vec![1],
        };
        let input = NormalizeExtractionInput {
            workspace_id: "w".into(),
            user_id: "u".into(),
            persona_id: "p".into(),
            result: KnowledgeExtraction {
                fact_evidence: Default::default(),
                facts: vec!["a".into(), "b".into(), "c".into(), "d".into()],
                fact_keys: Default::default(),
                fact_subjects: [
                    ("a".into(), "mutter".into()),
                    ("b".into(), "Max".into()),
                    ("c".into(), "p".into()),
                    ("d".into(), "Unbekannt".into()),
                ]
                .into(),
                entities: vec![
                    person("Karin", "Mutter"),
                    person("Max A", "Max"),
                    person("Max B", "Max"),
                    person("p", "Pia"),
                ],
                events: vec![],
                action_items: vec![],
                open_points: vec![],
                confidence: 1.0,
                episode: None,
            },
        };
        let projection = normalize_extraction(&input);
        assert_eq!(projection.entities.len(), 3);
        assert_eq!(projection.assertions.len(), 4);
        assert_eq!(projection.assertions[0].subject, "Karin");
        assert!(projection.assertions[1..]
            .iter()
            .all(|a| a.subject == CONVERSATION_SUBJECT));
    }

    #[test]
    fn extraction_uses_conservative_facts_and_keeps_only_event_confidence() {
        let input = NormalizeExtractionInput {
            workspace_id: "w1".into(),
            user_id: "u1".into(),
            persona_id: "p1".into(),
            result: KnowledgeExtraction {
                fact_evidence: Default::default(),
                facts: vec!["A".into(), "B".into()],
                fact_keys: [("A".into(), "wohnort".into()), ("B".into(), "beruf".into())].into(),
                fact_subjects: [("A".into(), "Kai".into())].into(),
                events: vec![ExtractionEvent {
                    event_type: "meeting".into(),
                    subject: String::new(),
                    start_date: String::new(),
                    end_date: "2026-10-12".into(),
                    source_seq: vec![4],
                    confirmation_signals: vec![],
                    is_confirmation: false,
                }],
                entities: vec![ExtractionEntity {
                    name: "Kai".into(),
                    category: "person".into(),
                    owner: "shared".into(),
                    aliases: None,
                    relations: vec![
                        ExtractionRelation {
                            target_name: "Mia".into(),
                            relation_type: "knows".into(),
                            incoming: false,
                        },
                        ExtractionRelation {
                            target_name: "Ute".into(),
                            relation_type: "Mother_Of".into(),
                            incoming: true,
                        },
                    ],
                    source_seq: vec![0],
                }],
                action_items: vec!["Call".into()],
                open_points: vec!["When?".into()],
                confidence: 0.0,
                episode: None,
            },
        };
        let projected = normalize_extraction(&input);
        assert_eq!(projected.assertions[0].subject, "Kai");
        assert_eq!(projected.assertions[1].subject, CONVERSATION_SUBJECT);
        assert_eq!(projected.assertions[0].predicate, "wohnort");
        assert_eq!(
            projected.assertions[1].predicate, "fact",
            "the shared subject never takes a key"
        );
        assert_eq!(projected.relations[0].relation_type, "kennt");
        let incoming = &projected.relations[1];
        assert_eq!(
            (
                incoming.source_entity.as_str(),
                incoming.target_entity.as_str()
            ),
            ("Ute", "Kai")
        );
        assert_eq!(incoming.relation_type, "mutter von");
        assert_eq!(projected.assertions[0].modality, Modality::Reported);
        assert_eq!(projected.assertions[0].confidence, 0.7);
        assert_eq!(projected.events[0].title, "meeting");
        assert_eq!(projected.events[0].scheduled_for, None);
        assert_eq!(projected.events[0].ends_at.as_deref(), Some("2026-10-12"));
        assert_eq!(
            projected.relations[0].confidence, 0.7,
            "sequence zero is JS-falsy"
        );
        assert_eq!(projected.tasks[0].source_message_seq, 4);
        assert_eq!(projected.open_loops[0].source_message_seq, 4);
        assert_eq!(
            projected.confidence_summary,
            ConfidenceSummary {
                total: 7,
                confident: 1
            }
        );
    }
}
