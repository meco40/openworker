//! Reconcile person names inside a single scoped projection transaction.
use super::types::{ProjectedEntity, ProjectedRelation};
use crate::world_model::db::{PgError, PgExecutor, PgStatement, PgValue};
use crate::world_model::repositories::row_text;
use crate::world_model::scope::WorldModelScope;

pub fn without_salutation(name: &str) -> &str {
    let name = name.trim();
    match name.split_once(char::is_whitespace) {
        Some((title, rest))
            if title.eq_ignore_ascii_case("Herr") || title.eq_ignore_ascii_case("Frau") =>
        {
            rest.trim()
        }
        _ => name,
    }
}

fn key(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn title(name: &str) -> Option<String> {
    let (prefix, _) = name.trim().split_once(char::is_whitespace)?;
    (without_salutation(name) != name.trim()).then(|| prefix.to_lowercase())
}

pub fn conflicting_salutations(a: &str, b: &str) -> bool {
    matches!((title(a), title(b)), (Some(left), Some(right)) if left != right)
        && key(without_salutation(a)) == key(without_salutation(b))
}

fn names(person: &ProjectedEntity) -> impl Iterator<Item = &str> {
    std::iter::once(person.canonical_name.as_str()).chain(person.aliases.iter().map(String::as_str))
}

fn matches_known(known: &ProjectedEntity, incoming: &ProjectedEntity) -> bool {
    let name = key(&incoming.canonical_name);
    let bare = key(without_salutation(&name));
    let known_name = key(&known.canonical_name);
    if known_name == name && known.owner == incoming.owner {
        return true;
    }
    // Never infer identity from a shared last name or from a role word
    // such as "Mutter" occurring in two different owners' alias lists.
    let known_title = names(known)
        .filter(|s| key(without_salutation(s)) == bare)
        .find_map(title);
    let new_title = names(incoming)
        .filter(|s| key(without_salutation(s)) == bare)
        .find_map(title);
    if let (Some(a), Some(b)) = (&known_title, &new_title) {
        if a != b {
            return false;
        }
    }
    (key(without_salutation(&known_name)) == bare && (new_title.is_some() || known_title.is_some()))
        || (known.owner == incoming.owner
            && family_role(&name).is_none()
            && known.aliases.iter().any(|a| key(a) == name))
        // A lone first name refers to the full name of the same owner that starts
        // with it. Several such names leave more than one candidate, so no merge.
        || (known.owner == incoming.owner
            && family_role(&name).is_none()
            && !name.contains(' ')
            && known_name.split_once(' ').is_some_and(|(first, _)| first == name))
}

fn reconcile(known: &mut Vec<ProjectedEntity>, incoming: &mut ProjectedEntity) {
    let mut candidates = known
        .iter()
        .filter(|person| matches_known(person, incoming));
    let first = candidates.next();
    if candidates.next().is_some() {
        return;
    }
    let original = incoming.canonical_name.clone();
    if let Some(person) = first {
        incoming.canonical_name.clone_from(&person.canonical_name);
        incoming.owner.clone_from(&person.owner);
        incoming.aliases.extend(person.aliases.iter().cloned());
    } else {
        let bare = without_salutation(&original);
        if known.iter().any(|p| key(&p.canonical_name) == key(bare)) {
            incoming.aliases.retain(|a| key(a) != key(bare));
        } else {
            incoming.canonical_name = bare.to_owned();
        }
    }
    incoming.aliases.push(original);
    let mut seen = std::collections::HashSet::from([incoming.canonical_name.to_lowercase()]);
    incoming
        .aliases
        .retain(|a| !a.trim().is_empty() && seen.insert(a.to_lowercase()));
    if let Some(person) = known
        .iter_mut()
        .find(|p| p.owner == incoming.owner && p.canonical_name == incoming.canonical_name)
    {
        person.aliases.clone_from(&incoming.aliases);
    } else {
        known.push(incoming.clone());
    }
}

type FamilyLinks = Vec<(String, String)>;

fn family_role(name: &str) -> Option<&'static str> {
    match key(name).as_str() {
        "mutter" | "mama" => Some("mutter von"),
        "vater" | "papa" => Some("vater von"),
        "bruder" => Some("bruder von"),
        "schwester" => Some("schwester von"),
        "sohn" => Some("sohn von"),
        "tochter" => Some("tochter von"),
        _ => None,
    }
}

// Require the same relative on both sides. A role alone can refer to several people.
fn family_match(
    known: &[(ProjectedEntity, FamilyLinks)],
    incoming: &ProjectedEntity,
    relations: &[ProjectedRelation],
) -> Option<usize> {
    let name = key(&incoming.canonical_name);
    if incoming.owner == "shared"
        || !names(incoming).any(|n| family_role(n).is_some())
        || known.iter().any(|(p, _)| key(&p.canonical_name) == name)
    {
        return None;
    }
    let mut candidates = known.iter().enumerate().filter(|(_, (person, links))| {
        if person.owner != incoming.owner {
            return false;
        }
        let (role, named) = match (family_role(&person.canonical_name), family_role(&name)) {
            (Some(role), None) => (role, incoming),
            (None, Some(role)) => (role, person),
            _ => return false,
        };
        if !named.aliases.iter().any(|a| family_role(a) == Some(role)) {
            return false;
        }
        let links_from_name = || {
            relations
                .iter()
                .filter(|r| key(&r.source_entity) == name && key(&r.relation_type) == role)
        };
        if family_role(&name).is_some() && links_from_name().next().is_none() {
            return named.aliases.iter().any(|a| key(a) == name)
                && known
                    .iter()
                    .filter(|(p, _)| names(p).any(|a| key(a) == name))
                    .count()
                    == 1;
        }
        links_from_name().any(|r| {
            let target = key(&r.target_entity);
            let link = (role.into(), target.clone());
            links.contains(&link)
                && known
                    .iter()
                    .filter(|(p, _)| key(&p.canonical_name) == target)
                    .count()
                    == 1
                && known
                    .iter()
                    .filter(|(_, edges)| edges.contains(&link))
                    .count()
                    == 1
                && !relations.iter().any(|other| {
                    key(&other.relation_type) == role
                        && key(&other.target_entity) == target
                        && key(&other.source_entity) != name
                        && key(&other.source_entity) != key(&person.canonical_name)
                })
        })
    });
    let (index, _) = candidates.next()?;
    candidates.next().is_none().then_some(index)
}

fn align_family_owner(
    known: &[(ProjectedEntity, FamilyLinks)],
    incoming: &mut ProjectedEntity,
    relations: &[ProjectedRelation],
) {
    let name = key(&incoming.canonical_name);
    let mut matches = known.iter().filter(|(p, _)| key(&p.canonical_name) == name);
    let Some((person, family)) = matches.next() else {
        return;
    };
    if matches.next().is_some()
        || family.is_empty()
        || person.owner == "shared"
        || names(person).any(|a| names(incoming).any(|b| conflicting_salutations(a, b)))
        || family_role(&name).is_some()
    {
        return;
    }
    let mut confirmed = false;
    for relation in relations.iter().filter(|r| key(&r.source_entity) == name) {
        let kind = key(&relation.relation_type);
        if family.iter().any(|(k, _)| k == &kind) {
            if !family.contains(&(kind, key(&relation.target_entity))) {
                return;
            }
            confirmed = true;
        }
    }
    if confirmed || incoming.owner == "shared" {
        incoming.owner.clone_from(&person.owner);
    }
}

pub(super) async fn reconcile_people(
    db: &dyn PgExecutor,
    scope: &WorldModelScope,
    entities: &mut [ProjectedEntity],
    relations: &[ProjectedRelation],
) -> Result<(), PgError> {
    if !entities.iter().any(|e| e.category == "person") {
        return Ok(());
    }
    // A second chat in this scope must see the first chat's committed aliases.
    let parts = scope.parts();
    let params = vec![
        PgValue::text(parts.user_id),
        PgValue::text(parts.persona_id),
        PgValue::text(parts.workspace_id),
    ];
    db.query(PgStatement::with_params(
        "SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(jsonb_build_array($1::text,$2::text,$3::text)::text,0))",
        params.clone(),
    )).await?;
    let rows = db
        .query(PgStatement::with_params(
            "SELECT e.canonical_name,e.owner,e.properties->'aliases' AS aliases,
                (SELECT jsonb_agg(jsonb_build_array(lower(r.relation_type),lower(t.canonical_name)))
                 FROM world_model_entity_relations r
                 JOIN world_model_entities t ON t.id=r.target_entity_id
                 WHERE r.source_entity_id=e.id AND r.known_to IS NULL AND r.valid_to IS NULL
                   AND (r.user_id,r.persona_id,r.workspace_id)=($1,$2,$3)
                   AND (t.user_id,t.persona_id,t.workspace_id)=($1,$2,$3)
                   AND lower(r.relation_type) IN ('bruder von','schwester von','mutter von',
                       'vater von','sohn von','tochter von')) AS family
             FROM world_model_entities e
             WHERE e.user_id=$1 AND e.persona_id=$2 AND e.workspace_id=$3 AND e.category='person'",
            params.clone(),
        ))
        .await?;
    let mut previous: Vec<_> = rows
        .rows
        .iter()
        .map(|row| {
            (
                ProjectedEntity {
                    canonical_name: row_text(row, "canonical_name"),
                    owner: row_text(row, "owner"),
                    category: "person".into(),
                    aliases: row
                        .get("aliases")
                        .and_then(|v| serde_json::from_value(v.clone()).ok())
                        .unwrap_or_default(),
                    source_message_seq: 0,
                },
                row.get("family")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default(),
            )
        })
        .collect();
    for incoming in entities.iter_mut().filter(|e| e.category == "person") {
        align_family_owner(&previous, incoming, relations);
        let Some(index) = family_match(&previous, incoming, relations) else {
            continue;
        };
        let known = &mut previous[index].0;
        if family_role(&incoming.canonical_name).is_some() {
            incoming.aliases.push(std::mem::replace(
                &mut incoming.canonical_name,
                known.canonical_name.clone(),
            ));
        } else {
            // Rename in place so earlier facts, events and relations retain their IDs.
            let mut args = params.clone();
            args.extend([
                PgValue::text(&known.canonical_name),
                PgValue::text(&known.owner),
                PgValue::text(&incoming.canonical_name),
            ]);
            let renamed = db
                .query(PgStatement::with_params(
                    "UPDATE world_model_entities SET canonical_name=$6
                 WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3
                   AND canonical_name=$4 AND owner=$5 AND category='person' RETURNING id",
                    args,
                ))
                .await?;
            if renamed.row_count != 1 {
                return Err(PgError::new("Family role changed during projection"));
            }
            known.aliases.push(std::mem::replace(
                &mut known.canonical_name,
                incoming.canonical_name.clone(),
            ));
        }
    }
    let mut known = previous.into_iter().map(|(person, _)| person).collect();
    entities.sort_by_key(|e| e.category == "person" && title(&e.canonical_name).is_some());
    for person in entities.iter_mut().filter(|e| e.category == "person") {
        reconcile(&mut known, person);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn person(name: &str, owner: &str) -> ProjectedEntity {
        ProjectedEntity {
            canonical_name: name.into(),
            category: "person".into(),
            owner: owner.into(),
            aliases: vec![],
            source_message_seq: 1,
        }
    }

    #[test]
    fn naming_a_relative_reuses_the_scoped_row_and_keeps_old_aliases() {
        use crate::world_model::db::{drive_sync, testing::RecordingExecutor, PgQueryResult};
        use serde_json::json;
        let rows = json!([
            {"canonical_name":"Nina","owner":"persona"},
            {"canonical_name":"Vater","owner":"persona","aliases":["Papa"],"family":[["vater von","nina"]]}
        ]);
        let db = RecordingExecutor::new(vec![
            Ok(PgQueryResult::empty()),
            Ok(PgQueryResult::from_rows(
                serde_json::from_value(rows).unwrap(),
            )),
            Ok(PgQueryResult::from_rows(vec![json!({"id":"original"})
                .as_object()
                .unwrap()
                .clone()])),
        ]);
        let scope = WorldModelScope::new("u", "p", Some("w".into()));
        let mut people = [person("Jan", "persona")];
        people[0].aliases.push("Vater".into());
        let links = [ProjectedRelation {
            source_entity: "Jan".into(),
            target_entity: "Nina".into(),
            relation_type: "Vater von".into(),
            confidence: 0.9,
            source_message_seq: 2,
        }];
        drive_sync(reconcile_people(&db, &scope, &mut people, &links))
            .unwrap()
            .unwrap();
        assert!(db.calls()[2].sql().contains("UPDATE world_model_entities"));
        assert_eq!(people[0].canonical_name, "Jan");
        assert_eq!(people[0].aliases, ["Vater", "Papa"]);
    }

    #[test]
    fn family_roles_require_the_same_owner_and_unambiguous_relative() {
        let edge = |source: &str, target: &str| ProjectedRelation {
            source_entity: source.into(),
            target_entity: target.into(),
            relation_type: "Mutter von".into(),
            confidence: 0.9,
            source_message_seq: 2,
        };
        let mut named = person("Eva", "persona");
        named.aliases.push("Mutter".into());
        let mut known = vec![
            (person("Nina", "persona"), vec![]),
            (
                person("Mama", "persona"),
                vec![("mutter von".into(), "nina".into())],
            ),
        ];
        let evidence = [edge("Eva", "Nina")];
        assert_eq!(family_match(&known, &named, &evidence), Some(1));
        assert_eq!(family_match(&known, &named, &[]), None);
        assert_eq!(
            family_match(&known, &named, &[edge("Eva", "Nina"), edge("Lea", "Nina")]),
            None
        );
        named.owner = "user".into();
        assert_eq!(family_match(&known, &named, &evidence), None);
        named.owner = "persona".into();
        known[1].0 = named;
        let role = person("Mama", "persona");
        assert_eq!(
            family_match(&known, &role, &[edge("Mama", "Nina")]),
            Some(1)
        );
        assert_eq!(family_match(&known, &role, &[edge("Mama", "Ben")]), None);
        let mut different = person("Mutter", "persona");
        reconcile(&mut vec![known[1].0.clone()], &mut different);
        assert_eq!(different.canonical_name, "Mutter");
    }

    #[test]
    fn family_link_survives_shared_and_misattributed_windows() {
        let mut luca = person("Luca", "persona");
        luca.aliases.push("Bruder".into());
        let previous = vec![(luca.clone(), vec![("bruder von".into(), "pia".into())])];
        let mut known = vec![luca];
        let mut relation = ProjectedRelation {
            source_entity: "Luca".into(),
            target_entity: "Pia".into(),
            relation_type: "Bruder von".into(),
            confidence: 0.8,
            source_message_seq: 1,
        };
        for owner in ["shared", "user"] {
            let mut next = person("Luca", owner);
            let links = if owner == "shared" {
                &[][..]
            } else {
                std::slice::from_ref(&relation)
            };
            align_family_owner(&previous, &mut next, links);
            reconcile(&mut known, &mut next);
            assert_eq!(next.owner, "persona");
            assert_eq!(next.aliases, ["Bruder"]);
            assert_eq!(known.len(), 1);
        }
        relation.target_entity = "Anna".into();
        let mut other = person("Luca", "shared");
        align_family_owner(&previous, &mut other, &[relation]);
        assert_eq!(other.owner, "shared");
        let mut other = person("Luca", "user");
        align_family_owner(&previous, &mut other, &[]);
        assert_eq!(other.owner, "user");
    }

    #[test]
    fn title_variants_keep_existing_owner_and_aliases_across_windows() {
        let mut existing = person("Sommer", "user");
        existing.aliases.push("M".into());
        let mut known = vec![existing];
        for name in ["Herr Sommer", "HERR SOMMER", "sommer"] {
            let mut next = person(name, "persona");
            reconcile(&mut known, &mut next);
            assert_eq!(next.canonical_name, "Sommer");
            assert_eq!(next.owner, "user");
            assert_eq!(known.len(), 1);
            assert_eq!(next.aliases.len(), 2);
            assert!(next.aliases.contains(&"M".into()));
        }
    }

    #[test]
    fn title_supplied_only_as_an_alias_links_the_same_person() {
        let mut known = vec![person("Sommer", "user")];
        let mut incoming = person("Sommer", "persona");
        incoming.aliases.push("Herr Sommer".into());
        reconcile(&mut known, &mut incoming);
        assert_eq!(known.len(), 1);
        assert_eq!(incoming.owner, "user");
        assert_eq!(incoming.aliases, ["Herr Sommer"]);
    }

    #[test]
    fn a_first_name_joins_the_one_full_name_of_the_same_owner() {
        let mut known = vec![person("Ada Lovelace", "user")];
        let mut ada = person("Ada", "user");
        reconcile(&mut known, &mut ada);
        assert_eq!(ada.canonical_name, "Ada Lovelace");
        assert_eq!(ada.aliases, ["Ada"]);
        assert_eq!(known.len(), 1);

        known.push(person("Ada Meier", "user"));
        let mut unclear = person("Ada", "user");
        reconcile(&mut known, &mut unclear);
        assert_eq!(
            unclear.canonical_name, "Ada",
            "two full names share the first name"
        );
        let mut other_owner = person("Bo", "persona");
        reconcile(&mut vec![person("Bo Berg", "user")], &mut other_owner);
        assert_eq!(other_owner.canonical_name, "Bo");
    }

    #[test]
    fn conflicting_titles_and_unrelated_owners_stay_separate() {
        let mut known = vec![];
        for (name, owner) in [
            ("Frau Kern", "user"),
            ("Kern", "user"),
            ("Herr Kern", "user"),
            ("Mutter", "user"),
            ("Mutter", "persona"),
            ("Max Kern", "user"),
        ] {
            reconcile(&mut known, &mut person(name, owner));
        }
        assert_eq!(known.len(), 5);
        assert!(known.iter().any(|e| e.canonical_name == "Herr Kern"));
    }
}
