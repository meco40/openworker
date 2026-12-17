//! Reconcile person names inside a single scoped projection transaction.
use super::types::ProjectedEntity;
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
        || (known.owner == incoming.owner && known.aliases.iter().any(|a| key(a) == name))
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

pub(super) async fn reconcile_people(
    db: &dyn PgExecutor,
    scope: &WorldModelScope,
    entities: &mut [ProjectedEntity],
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
            "SELECT canonical_name,owner,properties->'aliases' AS aliases FROM world_model_entities
         WHERE user_id=$1 AND persona_id=$2 AND workspace_id=$3 AND category='person'",
            params,
        ))
        .await?;
    let mut known = rows
        .rows
        .iter()
        .map(|row| ProjectedEntity {
            canonical_name: row_text(row, "canonical_name"),
            owner: row_text(row, "owner"),
            category: "person".into(),
            aliases: row
                .get("aliases")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default(),
            source_message_seq: 0,
        })
        .collect();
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
