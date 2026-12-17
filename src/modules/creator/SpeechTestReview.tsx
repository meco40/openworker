import { useState } from 'react';
import { download } from './project';
import r from './SpeechTest.module.css';

export type Choice = 'A' | 'B' | 'Gleichwertig';
export type Trial = { series: string; swapped: boolean; completed: boolean; choice?: Choice };
export type Judgment = {
  series: string;
  at: string;
  choice: Choice;
  source: string;
  reference: string;
  target: string;
  winner: string;
  note: string;
};

export function speechProtocol(results: Judgment[]) {
  return { format: 'betaclaw.creator.blindtest', version: 1, results } as const;
}

type Protocol = ReturnType<typeof speechProtocol>;

export function restoreProtocol(value: Protocol) {
  if (
    value?.format !== 'betaclaw.creator.blindtest' ||
    value.version !== 1 ||
    !Array.isArray(value.results) ||
    !value.results.every(
      (entry) =>
        entry &&
        typeof entry.series === 'string' &&
        entry.series.length === 36 &&
        typeof entry.at === 'string' &&
        Number.isFinite(Date.parse(entry.at)) &&
        ['A', 'B', 'Gleichwertig'].includes(entry.choice) &&
        [entry.source, entry.target, entry.reference, entry.note, entry.winner].every(
          (field) => typeof field === 'string',
        ) &&
        [entry.target, entry.reference, 'Gleichwertig'].includes(entry.winner),
    )
  )
    throw Error('Gespeichertes Blindtest-Protokoll ist ungültig.');
  return value.results;
}

type Props = {
  trial: Trial;
  labels: string[];
  busy: boolean;
  onChoice: (choice: Choice, note: string) => void;
  shuffle: () => void;
};

export function SpeechTestReview({ trial, labels, busy, onChoice, shuffle }: Props) {
  const [note, setNote] = useState('');
  if (trial.choice)
    return (
      <div className={r.review}>
        <output>
          A: {labels[0]} · B: {labels[1]} · Urteil: {trial.choice}
        </output>
        <button disabled={busy} onClick={shuffle}>
          Neu mischen
        </button>
      </div>
    );
  return (
    <fieldset className={r.review}>
      <legend>Welche Mundbewegung wirkt natürlicher?</legend>
      <small>
        A links, B rechts. Zufällige Zuordnung, eine gemeinsame Tonspur.{' '}
        {!trial.completed && 'Spiele den Durchgang vor dem Urteil vollständig ab.'}
      </small>
      <input
        aria-label="Notiz zum Blindtest"
        placeholder="Optionale Notiz, z. B. „A schließt bei P zu spät“"
        value={note}
        onChange={(event) => setNote(event.target.value)}
        maxLength={160}
      />
      <div className={r.choices}>
        {(['A', 'Gleichwertig', 'B'] as const).map((value) => (
          <button
            key={value}
            disabled={busy || !trial.completed}
            onClick={() => {
              onChoice(value, note.trim());
              setNote('');
            }}
          >
            {value}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function SpeechTestLog({
  protocol,
  saved,
  clear,
}: {
  protocol: Protocol;
  saved: boolean;
  clear: () => void;
}) {
  const [confirmClear, setConfirmClear] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const { results } = protocol;
  if (!results.length) return null;
  const groups = new Map<string, Judgment[]>();
  for (const result of results) {
    const group = groups.get(result.series);
    if (group) group.push(result);
    else groups.set(result.series, [result]);
  }
  function exportLog() {
    try {
      download(
        new Blob([JSON.stringify(protocol, null, 2)], { type: 'application/json' }),
        'Blindtest-Protokoll.json',
      );
      setExportFailed(false);
    } catch {
      setExportFailed(true);
    }
  }
  return (
    <details className={r.log}>
      <summary>
        Blindtest-Protokoll · {results.length} {results.length === 1 ? 'Urteil' : 'Urteile'}
      </summary>
      <small>
        Subjektive Urteile. {saved ? 'Im Browser gespeichert.' : 'Noch nicht gespeichert.'} Der
        JSON-Export enthält auch die Notizen.
      </small>
      <div className={r.tools}>
        <button onClick={exportLog}>Als JSON exportieren</button>
        {confirmClear ? (
          <>
            <button
              onClick={() => {
                setConfirmClear(false);
                clear();
              }}
            >
              Alle Urteile löschen
            </button>
            <button onClick={() => setConfirmClear(false)}>Abbrechen</button>
          </>
        ) : (
          <button onClick={() => setConfirmClear(true)}>Protokoll leeren</button>
        )}
      </div>
      {exportFailed && <p role="alert">Das Protokoll konnte nicht exportiert werden.</p>}
      {[...groups].map(([series, group]) => {
        const { target, reference, at } = group[0];
        const count = (value: string) => group.filter((result) => result.winner === value).length;
        return (
          <div key={series}>
            <small>
              Testreihe {series.slice(0, 8)} · {new Date(at).toLocaleString('de-DE')}
            </small>
            <strong>
              {target}: {count(target)} · {reference}: {count(reference)} · Gleichwertig:{' '}
              {count('Gleichwertig')}
            </strong>
            <ol>
              {group.map(({ source, winner, note }, index) => (
                <li key={index}>
                  {source} → {winner}
                  {note && (
                    <small>
                      <bdi>{note}</bdi>
                    </small>
                  )}
                </li>
              ))}
            </ol>
          </div>
        );
      })}
    </details>
  );
}
