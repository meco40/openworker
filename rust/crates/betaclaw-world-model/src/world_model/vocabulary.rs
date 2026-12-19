//! The closed vocabulary of the World Model: relation types and fact keys.
//!
//! The extraction model names relations and single-valued facts in free text.
//! Mapping them onto one spelling here lets the graph merge edges, lets a new
//! employer or home replace the old one, and keeps several friends side by side.

/// Canonical relation types. `true` marks a type with one current target per
/// source: a new target replaces the previous one.
const RELATION_TYPES: &[(&str, bool)] = &[
    ("mutter von", false),
    ("vater von", false),
    ("bruder von", false),
    ("schwester von", false),
    ("sohn von", false),
    ("tochter von", false),
    ("verheiratet mit", true),
    ("partner von", false),
    ("ex-partner von", false),
    ("freund von", false),
    ("kollege von", false),
    ("vorgesetzter von", false),
    ("kennt", false),
    ("arbeitet bei", true),
    ("arbeitet an", false),
    ("leitet", false),
    ("mitglied von", false),
    ("kunde von", false),
    ("besitzt", false),
    ("teil von", false),
    ("wohnt in", true),
    ("sitzt in", true),
    ("geboren in", true),
    ("stammt aus", true),
];

/// Spellings the model uses for a canonical type.
const RELATION_SYNONYMS: &[(&str, &str)] = &[
    ("mother of", "mutter von"),
    ("father of", "vater von"),
    ("brother of", "bruder von"),
    ("sister of", "schwester von"),
    ("son of", "sohn von"),
    ("daughter of", "tochter von"),
    ("married to", "verheiratet mit"),
    ("ehemann von", "verheiratet mit"),
    ("ehefrau von", "verheiratet mit"),
    ("ehepartner von", "verheiratet mit"),
    ("partner of", "partner von"),
    ("partnerin von", "partner von"),
    ("lebensgefährte von", "partner von"),
    ("lebensgefährtin von", "partner von"),
    ("ex partner von", "ex-partner von"),
    ("ex-partnerin von", "ex-partner von"),
    ("ex-freund von", "ex-partner von"),
    ("ex-freundin von", "ex-partner von"),
    ("ex of", "ex-partner von"),
    ("friend of", "freund von"),
    ("friend", "freund von"),
    ("freundin von", "freund von"),
    ("befreundet mit", "freund von"),
    ("bester freund von", "freund von"),
    ("beste freundin von", "freund von"),
    ("colleague of", "kollege von"),
    ("kollegin von", "kollege von"),
    ("boss of", "vorgesetzter von"),
    ("manager of", "vorgesetzter von"),
    ("chef von", "vorgesetzter von"),
    ("chefin von", "vorgesetzter von"),
    ("vorgesetzte von", "vorgesetzter von"),
    ("knows", "kennt"),
    ("bekannt mit", "kennt"),
    ("works at", "arbeitet bei"),
    ("works for", "arbeitet bei"),
    ("employed by", "arbeitet bei"),
    ("employed at", "arbeitet bei"),
    ("arbeitet für", "arbeitet bei"),
    ("angestellt bei", "arbeitet bei"),
    ("beschäftigt bei", "arbeitet bei"),
    ("works on", "arbeitet an"),
    ("beteiligt an", "arbeitet an"),
    ("leads", "leitet"),
    ("manages", "leitet"),
    ("leiter von", "leitet"),
    ("leiterin von", "leitet"),
    ("member of", "mitglied von"),
    ("mitglied bei", "mitglied von"),
    ("customer of", "kunde von"),
    ("kundin von", "kunde von"),
    ("owns", "besitzt"),
    ("part of", "teil von"),
    ("lives in", "wohnt in"),
    ("lebt in", "wohnt in"),
    ("wohnhaft in", "wohnt in"),
    ("headquartered in", "sitzt in"),
    ("located in", "sitzt in"),
    ("hauptsitz in", "sitzt in"),
    ("befindet sich in", "sitzt in"),
    ("liegt in", "sitzt in"),
    ("born in", "geboren in"),
    ("comes from", "stammt aus"),
    ("kommt aus", "stammt aus"),
];

/// Keys of single-valued facts. A fact with one of them replaces the previous
/// fact of the same subject and key; every other fact accumulates.
pub const FACT_KEYS: &[&str] = &[
    "wohnort",
    "arbeitgeber",
    "beruf",
    "geburtsdatum",
    "geburtsort",
    "familienstand",
    "zeitzone",
    "muttersprache",
    "email",
    "telefon",
];

fn spelling(raw: &str) -> String {
    raw.replace('_', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// The canonical spelling of a relation type. An unknown type keeps its
/// normalised spelling, so no extracted relation is lost.
pub fn canonical_relation_type(raw: &str) -> String {
    let spelled = spelling(raw);
    RELATION_SYNONYMS
        .iter()
        .find(|(synonym, _)| *synonym == spelled)
        .map_or(spelled, |(_, canonical)| (*canonical).to_owned())
}

/// Whether a new target of this type replaces the previous one.
pub fn is_single_valued_relation(raw: &str) -> bool {
    let canonical = canonical_relation_type(raw);
    RELATION_TYPES
        .iter()
        .any(|(name, single)| *single && *name == canonical)
}

/// The fact key, if the model named one of [`FACT_KEYS`].
pub fn fact_key(raw: &str) -> Option<&'static str> {
    let spelled = spelling(raw).replace(' ', "");
    FACT_KEYS.iter().copied().find(|key| *key == spelled)
}

/// The relation types and fact keys as prompt text for the extraction model.
pub fn prompt_vocabulary() -> String {
    let relations = RELATION_TYPES
        .iter()
        .map(|(name, _)| *name)
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "- relationType nur aus dieser Liste: {relations}. Passt keiner, eine kurze deutsche Beschreibung in Kleinbuchstaben.\n\
         - facts[].key nur fuer einwertige Merkmale aus dieser Liste, sonst null: {}.",
        FACT_KEYS.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synonyms_and_spellings_map_onto_one_type() {
        assert_eq!(canonical_relation_type("Works_At"), "arbeitet bei");
        assert_eq!(
            canonical_relation_type("  angestellt   bei "),
            "arbeitet bei"
        );
        assert_eq!(canonical_relation_type("Bruder von"), "bruder von");
        assert_eq!(canonical_relation_type("spielt mit"), "spielt mit");
        assert!(is_single_valued_relation("lebt in"));
        assert!(!is_single_valued_relation("freund von"));
        assert!(!is_single_valued_relation("bruder von"));
        assert!(!is_single_valued_relation("spielt mit"));
    }

    #[test]
    fn the_stored_type_migration_uses_this_vocabulary() {
        let sql = include_str!("../../migrations/025_relation_vocabulary.sql");
        for (synonym, canonical) in RELATION_SYNONYMS {
            assert!(
                sql.contains(&format!("('{synonym}','{canonical}')")),
                "{synonym}"
            );
        }
        let single = RELATION_TYPES
            .iter()
            .filter(|(_, single)| *single)
            .map(|(name, _)| format!("'{name}'"))
            .collect::<Vec<_>>()
            .join(",");
        assert!(sql.contains(&format!("IN ({single})")));
    }

    #[test]
    fn only_listed_fact_keys_are_accepted() {
        assert_eq!(fact_key("Wohnort"), Some("wohnort"));
        assert_eq!(fact_key("e mail"), Some("email"));
        assert_eq!(fact_key("hobby"), None);
        let prompt = prompt_vocabulary();
        assert!(prompt.contains("arbeitet bei") && prompt.contains("wohnort"));
    }
}
