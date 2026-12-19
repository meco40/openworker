//! Rank verified candidates only. A high priority never admits a rejected hit.
use super::{Hits, PgRow};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn terms(text: &str) -> HashSet<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|t| t.chars().count() > 2)
        .map(str::to_lowercase)
        .filter(|t| {
            !matches!(
                t.as_str(),
                "der"
                    | "die"
                    | "das"
                    | "den"
                    | "dem"
                    | "ist"
                    | "sind"
                    | "ein"
                    | "eine"
                    | "und"
                    | "ich"
                    | "mir"
                    | "wir"
                    | "für"
                    | "wie"
                    | "was"
                    | "wer"
                    | "mein"
                    | "meine"
                    | "welche"
                    | "kannst"
                    | "dich"
                    | "the"
                    | "what"
                    | "how"
                    | "and"
                    | "you"
                    | "haben"
                    | "über"
                    | "bitte"
            )
        })
        .collect()
}

fn text<'a>(row: &'a PgRow, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn relevance(row: &PgRow, base: f64, q: &HashSet<String>) -> f64 {
    let number = |key: &str, default: f64| row.get(key).and_then(Value::as_f64).unwrap_or(default);
    let flag = |key: &str| row.get(key).and_then(Value::as_bool) == Some(true);
    let words = terms(text(row, "content"));
    let overlap = words.intersection(q).count() as f64 / q.len().max(1) as f64;
    let affinity = match text(row, "kind") {
        "personal" => ["vorlieben", "lieber", "bevorzuge", "preferences"].as_slice(),
        "prospective" => &["ziele", "aufgaben", "offen", "plan", "erledigen", "goals"],
        "episodic" => &["wann", "gestern", "damals", "termin", "meeting"],
        "procedural" => &["schritte", "anleitung", "ablauf", "workflow"],
        "relational" => &["verbunden", "beziehung", "verbindung", "zusammenhang"],
        _ => &[],
    };
    let intent = affinity.iter().any(|w| q.contains(*w));
    let protected = flag("pinned")
        || flag("confirmed")
        || matches!(text(row, "purpose"), "goal" | "preference" | "avoidance");
    let age = number("age_days", 0.).max(0.);
    let freshness = if protected {
        1.
    } else {
        0.6 + 0.4 / (1. + age / 90.)
    };
    let reliability = number("confidence", 0.5).clamp(0., 1.);
    let utility = number("importance", 3.).clamp(1., 5.) / 5.;
    let frequency = number("uses", 0.).ln_1p().min(4.) / 4.;
    let support = number("support", 1.).clamp(1., 5.) / 5.;
    base.sqrt()
        * freshness
        * (1.
            + 0.7 * overlap
            + 0.25 * u8::from(intent) as f64
            + 0.25 * reliability
            + 0.18 * utility
            + 0.1 * frequency
            + 0.1 * support
            + 0.25 * u8::from(flag("confirmed")) as f64
            + 0.35 * u8::from(flag("pinned")) as f64)
}

pub(super) fn budget(query: &str, limit: usize) -> (usize, usize) {
    let words = query.split_whitespace().count();
    let broad = query.split_whitespace().any(|w| {
        matches!(
            w.trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
                .as_str(),
            "überblick"
                | "vergleiche"
                | "zusammenfassung"
                | "zusammenhänge"
                | "alle"
                | "strategie"
                | "summarize"
                | "compare"
                | "overview"
        )
    });
    let (cap, bytes) = if broad || words >= 18 {
        (20, 12000)
    } else if words <= 6 {
        (5, 3000)
    } else {
        (9, 6000)
    };
    (limit.min(cap), bytes)
}

/// Below this reranker score a hit needs a word in common with the query. Measured
/// with 300 near-miss distractors: 5 of 10 questions without evidence stay empty
/// instead of none, for 2 of 100 first places (docs/HINDSIGHT.md).
const WEAK_SCORE: f64 = 0.05;

/// At most this many graph neighbours join the ranked facts.
pub(super) const NEIGHBOURS: usize = 3;

fn entry(row: &PgRow) -> Value {
    json!({"source":text(row,"document_id"),"content":text(row,"content"),"kind":text(row,"kind"),
        "purpose":text(row,"purpose"),"support":row.get("support"),"at":row.get("stamp")})
}

/// Appends graph neighbours of the ranked facts within the byte budget of the query.
/// They follow the ranked facts and are marked, so the model can weigh them lower.
pub(super) fn extend(facts: &mut Vec<Value>, related: &[PgRow], query: &str, limit: usize) {
    if facts.is_empty() {
        return;
    }
    let used: usize = facts.iter().map(|f| f.to_string().len() + 1).sum();
    let mut remaining = budget(query, limit).1.saturating_sub(used);
    for row in related.iter().take(NEIGHBOURS) {
        if text(row, "content").trim().is_empty() {
            continue;
        }
        let mut item = entry(row);
        item["via"] = json!("graph");
        let size = item.to_string().len() + 1;
        if size > remaining {
            continue;
        }
        remaining -= size;
        facts.push(item);
    }
}

pub(super) fn context(hits: Hits, rows: &[PgRow], query: &str, limit: usize) -> Vec<Value> {
    let (cap, mut remaining) = budget(query, limit);
    let q = terms(query);
    let by_id: HashMap<_, _> = rows.iter().map(|r| (text(r, "document_id"), r)).collect();
    let mut ranked = Vec::new();
    for hit in hits.results {
        let Some(row) = by_id.get(hit.document_id.as_str()) else {
            continue;
        };
        if text(row, "revision") != hit.metadata.revision || text(row, "content").trim().is_empty()
        {
            continue;
        }
        let base = hit.scores.reranker;
        if !base.is_finite()
            || base < 0.001
            || (base < WEAK_SCORE && terms(text(row, "content")).is_disjoint(&q))
        {
            continue;
        }
        ranked.push((relevance(row, base, &q), *row));
    }
    ranked.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut seen = HashSet::new();
    let mut facts = Vec::new();
    let mut best: f64 = 0.;
    for (score, row) in ranked {
        if facts.len() >= cap || score < best * 0.18 {
            break;
        }
        let content = text(row, "content");
        let key = content
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        let entry = entry(row);
        let size = entry.to_string().len() + 1;
        if size > remaining {
            continue;
        }
        best = best.max(score);
        remaining -= size;
        facts.push(entry);
    }
    facts
}
