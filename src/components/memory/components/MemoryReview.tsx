import { useEffect, useRef, useState } from 'react';

const labels: Record<string, string> = {
  personal: 'Persönlich',
  semantic: 'Fakten',
  episodic: 'Ereignisse',
  procedural: 'Arbeitsweisen',
  prospective: 'Vorhaben',
  relational: 'Beziehungen',
  goal: 'Ziele',
  preference: 'Vorlieben',
  avoidance: 'Abneigungen',
  pinned: 'Angeheftet',
  ready: 'Aktiv',
  conflict: 'Widersprüche',
  superseded: 'Abgelöst',
  archived: 'Archiviert',
  inactive: 'Inaktiv',
  duplicate: 'Zusammengeführt',
  sensitive: 'Geschützt',
  pending: 'Ausstehend',
  failed: 'Fehler',
  synced: 'Synchronisiert',
  excluded: 'Ausgeschlossen',
  running: 'In Verarbeitung',
  unregistered: 'Noch nicht übernommen',
};

type Item = {
  id: string;
  content: string | null;
  kind: string;
  purpose: string;
  decision: string;
  revision: string;
  sync: string;
  pinned: boolean;
  support: number;
  confirmed: boolean;
  uses: number;
  occurredAt: string;
  slot?: string;
  failures: number;
  retryAt?: string;
  observationId?: string;
};
type Report = {
  items: Item[];
  total: number;
  summary: {
    ready: number;
    synced: number;
    pending: number;
    errors: number;
    conflicts: number;
    superseded: number;
    duplicates: number;
    archived: number;
    protected: number;
  };
};

async function memoryRequest(fcName: string, args: Record<string, unknown>, signal?: AbortSignal) {
  const response = await fetch('/api/memory', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fcName, args }),
    signal,
  });
  if (!response.ok)
    throw new Error(
      response.status === 409
        ? 'Der Eintrag wurde geändert. Bitte aktualisieren.'
        : 'Anfrage an das Gedächtnis fehlgeschlagen.',
    );
  const result = await response.json();
  if (!result.ok) throw new Error('Das Gedächtnis ist derzeit nicht erreichbar.');
  return result.result.data;
}

type Props = { personaId: string; onStored: () => void; onChanged: () => void };
export function MemoryReview(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details
      onToggle={(event) => setExpanded(event.currentTarget.open)}
      className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-sm text-zinc-200"
    >
      <summary className="cursor-pointer font-medium">Wissen, Ziele und Synchronisierung</summary>
      {expanded && <ReviewPanel {...props} />}
    </details>
  );
}

function ReviewPanel({ personaId, onStored, onChanged }: Props) {
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [version, setVersion] = useState(0);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const refresh = () => {
    setReport(null);
    setVersion((v) => v + 1);
    setConfirm('');
  };
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void memoryRequest(
        'core_memory_overview',
        { personaId, filter, page, query },
        controller.signal,
      )
        .then((data: Report) => {
          if (controller.signal.aborted) return;
          setReport(data);
          setError('');
        })
        .catch((e: Error) => {
          if (!controller.signal.aborted) setError(e.message);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [personaId, filter, query, page, version]);

  async function change(action: string, item?: Item) {
    if (busy) return;
    setBusy(true);
    try {
      if (item) {
        await memoryRequest('core_memory_policy', {
          personaId,
          id: item.id,
          revision: item.revision,
          action,
        });
        refresh();
      } else if (form.current) {
        const body = new FormData(form.current);
        const purpose = String(body.get('purpose'));
        const content = String(body.get('content') ?? '').trim();
        if (!content) {
          setError('Bitte gib einen Inhalt ein.');
          return;
        }
        await memoryRequest('core_memory_store', {
          personaId,
          type: purpose === 'goal' ? 'fact' : purpose,
          content,
          importance: 4,
          purpose,
        });
        form.current?.reset();
        refresh();
        onStored();
      }
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Speichern fehlgeschlagen.');
    } finally {
      setBusy(false);
    }
  }
  const stats = report?.summary;
  const control = 'rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200';
  return (
    <div className="mt-3 space-y-3">
      <form
        className="flex flex-wrap gap-2"
        ref={form}
        onSubmit={(event) => {
          event.preventDefault();
          void change('store');
        }}
      >
        <select aria-label="Art des Eintrags" className={control} name="purpose">
          <option value="goal">Ziel</option>
          <option value="preference">Vorliebe</option>
          <option value="avoidance">Abneigung</option>
          <option value="workflow_pattern">Arbeitsweise</option>
          <option value="fact">Fakt</option>
        </select>
        <input
          className={control + ' min-w-32 flex-1'}
          aria-label="Neuer Eintrag"
          name="content"
          maxLength={2000}
          required
          placeholder="Was soll die Persona berücksichtigen?"
        />
        <button className="rounded bg-indigo-600 px-3 text-xs text-white" disabled={busy}>
          Speichern
        </button>
      </form>
      <div className="flex flex-wrap gap-2">
        <select
          className={control}
          aria-label="Wissen filtern"
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
            setPage(1);
            refresh();
          }}
        >
          <option value="">Alle Belege</option>
          {Object.entries(labels).map(([key, title]) => (
            <option key={key} value={key}>
              {title}
            </option>
          ))}
        </select>
        <input
          className={control + ' min-w-32 flex-1'}
          aria-label="Belege durchsuchen"
          placeholder="Belege durchsuchen"
          maxLength={200}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(1);
            refresh();
          }}
        />
        <button className={control} onClick={refresh}>
          Aktualisieren
        </button>
      </div>
      {error && (
        <p role="alert" className="text-amber-300">
          {error}
        </p>
      )}
      {stats && (
        <div className="space-y-1 text-xs text-zinc-400" aria-live="polite">
          <p>
            {stats.synced} von {stats.ready} aktiven Belegen synchronisiert · {stats.pending}{' '}
            ausstehend · {stats.errors} Fehler
          </p>
          <p>
            {stats.duplicates} zusammengeführt · {stats.superseded} abgelöst · {stats.conflicts} im
            Widerspruch · {stats.archived} archiviert oder inaktiv · {stats.protected} geschützt
          </p>
          {stats.conflicts > 0 && (
            <p className="text-amber-300">
              Gleichzeitige widersprüchliche Belege bleiben gesperrt. Archiviere die falsche Angabe,
              um den Widerspruch aufzulösen. Ältere Angaben löst die neuere ab.
            </p>
          )}
        </div>
      )}
      {!report && !error && <p>Wissen wird geladen …</p>}
      {report?.items.map((item) => (
        <article key={item.id} className="space-y-1 border-t border-zinc-800 py-2">
          <div className="flex flex-wrap gap-2 text-xs text-zinc-400">
            <span className="text-indigo-300">{labels[item.purpose] ?? labels[item.kind]}</span>
            <span>{labels[item.decision]}</span>
            <span>{labels[item.sync]}</span>
            {item.confirmed && <span>Bestätigt</span>}
            {item.pinned && <span>Angeheftet</span>}
            {item.support > 1 && <span>{item.support} Belege</span>}
          </div>
          <p className="break-words">
            {item.content ?? 'Potenziell sensible Angabe. Von der Suche ausgeschlossen.'}
          </p>
          <p className="text-xs text-zinc-400">
            {new Date(item.occurredAt).toLocaleDateString('de-DE')} · {item.uses} Abrufe
            {item.failures > 0 && item.retryAt && (
              <span className="text-amber-300">
                {' '}
                · {item.failures} Fehler, erneuter Versuch um{' '}
                {new Date(item.retryAt).toLocaleTimeString('de-DE')}
              </span>
            )}
          </p>
          {item.sync !== 'unregistered' && item.decision !== 'sensitive' && (
            <div className="flex flex-wrap gap-3 text-xs text-cyan-300">
              {['inactive', 'archived'].includes(item.decision) ? (
                <button disabled={busy} onClick={() => void change('restore', item)}>
                  Reaktivieren
                </button>
              ) : (
                <>
                  {item.decision === 'ready' && (
                    <button
                      disabled={busy}
                      onClick={() => void change(item.pinned ? 'unpin' : 'pin', item)}
                    >
                      {item.pinned ? 'Lösen' : 'Anheften'}
                    </button>
                  )}
                  {confirm === item.id ? (
                    <>
                      <button
                        disabled={busy}
                        className="text-amber-300"
                        onClick={() => void change('archive', item)}
                      >
                        Archivieren bestätigen{item.support > 1 ? ' (alle gleichen Belege)' : ''}
                      </button>
                      <button onClick={() => setConfirm('')}>Abbrechen</button>
                    </>
                  ) : (
                    <button onClick={() => setConfirm(item.id)}>Archivieren</button>
                  )}
                </>
              )}
            </div>
          )}
        </article>
      ))}
      {report && (
        <div className="flex items-center justify-between text-xs">
          <button
            disabled={page <= 1}
            onClick={() => {
              setPage(page - 1);
              refresh();
            }}
          >
            Zurück
          </button>
          <span>
            {report.total} Belege · Seite {page}
          </span>
          <button
            disabled={page * 25 >= report.total}
            onClick={() => {
              setPage(page + 1);
              refresh();
            }}
          >
            Weiter
          </button>
        </div>
      )}
      <p className="text-xs text-zinc-400">
        Archivierte Einträge bleiben im Verlauf erhalten. Neue aktive Belege verarbeitet das
        konfigurierte Modell.
      </p>
    </div>
  );
}
