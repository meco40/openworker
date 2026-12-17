'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';

import styles from './MasterMemoryPanel.module.css';

type PersonalMemory = {
  id: string;
  content: string;
  source: 'manual' | 'correction';
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
  revision: number;
};

type MemoryResponse = {
  ok: boolean;
  error?: string;
  memories?: PersonalMemory[];
  memory?: PersonalMemory;
  deleted?: boolean;
  reminderId?: string;
  duplicate?: boolean;
};

type Mutation =
  | {
      method: 'POST';
      schedule: true;
      body: { id: string; revision: number; remindAt: string; confirmed: true };
    }
  | { method: 'POST'; body: { content: string } }
  | {
      method: 'PATCH';
      body:
        | { action: 'confirm'; id: string; revision: number }
        | {
            action: 'correct';
            id: string;
            revision: number;
            content: string;
          };
    }
  | { method: 'DELETE'; body: { id: string; revision: number } };

const pad = (value: number) => String(value).padStart(2, '0');
const future = (date: Date) => date.getTime() > Date.now();
const endpoint = '/api/master/memories';

const dateFormat = new Intl.DateTimeFormat('de-DE', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

function dateLabel(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unbekannter Zeitpunkt' : dateFormat.format(date);
}

async function request(signal: AbortSignal, mutation?: Mutation): Promise<MemoryResponse> {
  const scheduling = mutation !== undefined && 'schedule' in mutation;
  const response = await fetch(scheduling ? `${endpoint}/schedule` : endpoint, {
    method: mutation?.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
    headers: mutation
      ? { 'Content-Type': 'application/json', Accept: 'application/json' }
      : { Accept: 'application/json' },
    body: mutation ? JSON.stringify(mutation.body) : undefined,
  });

  const data = (await response.json().catch(() => null)) as MemoryResponse | null;

  if (!response.ok || !data?.ok) {
    throw new Error(
      response.status === 401
        ? 'Bitte erneut anmelden.'
        : response.status === 404 && !mutation
          ? 'Das persönliche Gedächtnis ist derzeit deaktiviert.'
          : data?.error ||
            (scheduling
              ? 'Die Planung konnte nicht bestätigt werden.'
              : 'Die Erinnerungen konnten nicht geladen werden.'),
    );
  }

  return data;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Die Anfrage ist fehlgeschlagen.';
}

export function MasterMemoryPanel() {
  const [memories, setMemories] = useState<PersonalMemory[]>([]);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<PersonalMemory | null>(null);
  const [corrected, setCorrected] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [planning, setPlanning] = useState<string | null>(null);
  const [scheduled, setScheduled] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const active = useRef<AbortController | null>(null);
  const writing = useRef(false);

  const load = useCallback(async () => {
    if (writing.current) return;

    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setError('');
    setNotice('');
    setEditing(null);
    setCorrected('');
    setDeleting(null);
    setPlanning(null);
    setScheduled({});

    try {
      const result = await request(controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(result.memories)) {
        throw new Error('Ungültige Antwort des Erinnerungsspeichers.');
      }
      setMemories(result.memories);
      setLoaded(true);
    } catch (reason) {
      if (controller.signal.aborted) return;
      setMemories([]);
      setLoaded(false);
      setError(errorMessage(reason));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    void Promise.resolve().then(() => {
      if (!disposed) void load();
    });
    return () => {
      disposed = true;
      active.current?.abort();
    };
  }, [load]);

  async function mutate(mutation: Mutation, success: string) {
    if (writing.current || loading || !loaded) return;

    writing.current = true;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    setNotice('');

    try {
      const result = await request(controller.signal, mutation);
      if (controller.signal.aborted) return;

      if ('schedule' in mutation) {
        if (!result.reminderId || typeof result.duplicate !== 'boolean') {
          throw new Error('Die Planung konnte nicht bestätigt werden.');
        }
        const { id, revision } = mutation.body;
        setScheduled((current) => ({ ...current, [id]: revision }));
        setPlanning(null);
        setNotice(result.duplicate ? 'Dieser Termin ist bereits geplant.' : success);
        return;
      }

      if (mutation.method === 'DELETE') {
        if (!result.deleted) throw new Error('Löschung konnte nicht bestätigt werden.');
        const id = mutation.body.id;
        setMemories((current) => current.filter((entry) => entry.id !== id));
      } else {
        const memory = result.memory;
        if (!memory?.id) throw new Error('Speicherung konnte nicht bestätigt werden.');
        setMemories((current) => [memory, ...current.filter((entry) => entry.id !== memory.id)]);
      }

      if (mutation.method === 'POST') setDraft('');
      setEditing(null);
      setCorrected('');
      setDeleting(null);
      setNotice(success);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if ('schedule' in mutation) {
        setPlanning(null);
        setError(
          `${reason instanceof TypeError ? 'Die Verbindung wurde unterbrochen.' : errorMessage(reason)} Bitte prüfe vor einem neuen Versuch die geplanten Erinnerungen.`,
        );
        return;
      }
      setError(`${errorMessage(reason)} Bitte vor einem neuen Versuch den Stand neu laden.`);
      setLoaded(false);
      setMemories([]);
      setEditing(null);
      setCorrected('');
      setDeleting(null);
      setPlanning(null);
    } finally {
      writing.current = false;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function remember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = draft.trim();
    if (!content) return;
    void mutate(
      { method: 'POST', body: { content } },
      'Gespeichert. Bitte bestätige die Angabe, bevor Master sie verwendet.',
    );
  }

  function correct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content = corrected.trim();
    if (!editing || !content || content === editing.content) return;

    void mutate(
      {
        method: 'PATCH',
        body: {
          action: 'correct',
          id: editing.id,
          revision: editing.revision,
          content,
        },
      },
      'Korrigiert. Bitte bestätige die neue Fassung.',
    );
  }

  function schedule(event: FormEvent<HTMLFormElement>, memory: PersonalMemory) {
    event.preventDefault();
    if (planning !== memory.id || !memory.confirmedAt || writing.current) return;

    const form = new FormData(event.currentTarget);
    const local = form.get('remindAt');
    if (typeof local !== 'string' || form.get('consent') !== 'yes') return;

    const date = new Date(local);
    if (!Number.isFinite(date.getTime()) || !future(date)) {
      setError('Bitte wähle einen Zeitpunkt in der Zukunft.');
      return;
    }

    const resolved = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (resolved !== local) {
      setError('Diese Uhrzeit gibt es in deiner Zeitzone nicht. Bitte wähle eine andere.');
      return;
    }

    void mutate(
      {
        method: 'POST',
        schedule: true,
        body: {
          id: memory.id,
          revision: memory.revision,
          remindAt: date.toISOString(),
          confirmed: true,
        },
      },
      `Einmalige Erinnerung für ${dateLabel(date.toISOString())} gespeichert.`,
    );
  }

  const disabled = loading || busy || !loaded;
  const actionDisabled = busy || editing !== null || deleting !== null || planning !== null;
  const confirmedCount = memories.filter((entry) => entry.confirmedAt).length;

  return (
    <section
      className={styles.panel}
      aria-label="Persönliche Erinnerungen"
      aria-busy={loading || busy}
    >
      <header className={styles.header}>
        <div>
          <h3>Persönliche Erinnerungen</h3>
          <p>
            Nur bestätigte Angaben werden in persönlichen Master-Gesprächen verwendet. Sie können
            dabei an den Modellanbieter übermittelt werden. Termine werden nur auf deinen
            ausdrücklichen Wunsch angelegt.
          </p>
        </div>
        <button
          type="button"
          className={styles.secondary}
          disabled={loading || busy}
          onClick={() => void load()}
        >
          Neu laden
        </button>
      </header>

      <form className={styles.form} onSubmit={remember}>
        <label className={styles.label}>
          Was soll sich Master merken?
          <input
            className={styles.input}
            type="text"
            value={draft}
            maxLength={500}
            disabled={disabled}
            autoComplete="off"
            placeholder="Zum Beispiel: Ich trinke meinen Kaffee ohne Zucker."
            onChange={(event) => setDraft(event.target.value)}
          />
        </label>
        <div className={styles.actions}>
          <span className={styles.meta}>{draft.length} / 500</span>
          <button
            type="submit"
            className={styles.primary}
            disabled={disabled || planning !== null || !draft.trim() || memories.length >= 100}
          >
            Merken
          </button>
        </div>
      </form>

      {error && (
        <div className={styles.error} role="alert">
          {error}
        </div>
      )}

      <output aria-live="polite" className={styles.status}>
        {loading ? 'Erinnerungen werden geladen …' : busy ? 'Änderung wird gespeichert …' : notice}
      </output>

      {loaded && !loading && (
        <>
          <p className={styles.meta}>
            {memories.length === 0
              ? 'Noch keine persönlichen Erinnerungen.'
              : `${confirmedCount} von ${memories.length} bestätigt`}
          </p>

          <ul className={styles.list}>
            {memories.map((memory) => (
              <li key={memory.id} className={styles.item}>
                <div className={styles.itemHeader}>
                  <span className={memory.confirmedAt ? styles.confirmed : styles.pending}>
                    {memory.confirmedAt ? 'Bestätigt' : 'Bestätigung offen'}
                  </span>
                  <span className={styles.meta}>
                    {memory.source === 'manual' ? 'Von dir eingetragen' : 'Von dir korrigiert'}
                  </span>
                </div>

                {editing?.id === memory.id ? (
                  <form className={styles.form} onSubmit={correct}>
                    <label className={styles.label}>
                      Erinnerung korrigieren
                      <input
                        className={styles.input}
                        type="text"
                        value={corrected}
                        maxLength={500}
                        disabled={busy}
                        autoComplete="off"
                        onChange={(event) => setCorrected(event.target.value)}
                      />
                    </label>
                    <p className={styles.meta}>
                      Die bisherige Bestätigung erlischt beim Speichern. Bereits geplante
                      Erinnerungen behalten ihren bisherigen Text.
                    </p>
                    <div className={styles.actions}>
                      <button
                        type="submit"
                        className={styles.primary}
                        disabled={busy || !corrected.trim() || corrected.trim() === memory.content}
                      >
                        Korrektur speichern
                      </button>
                      <button
                        type="button"
                        className={styles.secondary}
                        disabled={busy}
                        onClick={() => {
                          setEditing(null);
                          setCorrected('');
                        }}
                      >
                        Abbrechen
                      </button>
                    </div>
                  </form>
                ) : (
                  <p className={styles.content}>{memory.content}</p>
                )}

                <div className={styles.dates}>
                  <span>
                    Erstellt <time dateTime={memory.createdAt}>{dateLabel(memory.createdAt)}</time>
                  </span>
                  {memory.updatedAt !== memory.createdAt && (
                    <span>
                      Aktualisiert{' '}
                      <time dateTime={memory.updatedAt}>{dateLabel(memory.updatedAt)}</time>
                    </span>
                  )}
                  {memory.confirmedAt && (
                    <span>
                      Gültig seit{' '}
                      <time dateTime={memory.confirmedAt}>{dateLabel(memory.confirmedAt)}</time>
                      {' bis zur Korrektur oder Löschung'}
                    </span>
                  )}
                </div>

                {planning === memory.id && memory.confirmedAt ? (
                  <form className={styles.form} onSubmit={(event) => schedule(event, memory)}>
                    <label className={styles.label}>
                      Wann möchtest du erinnert werden?
                      <input
                        className={styles.input}
                        type="datetime-local"
                        name="remindAt"
                        step={60}
                        required
                        disabled={busy}
                      />
                    </label>
                    <p className={styles.meta}>
                      Die Uhrzeit gilt in deiner lokalen Zeitzone. Der angezeigte Text wird als
                      eigene Erinnerung im Hauptbereich gespeichert. Wenn du die Angabe später
                      korrigierst oder vergisst, bleibt der Termin mit seinem bisherigen Text
                      erhalten.
                    </p>
                    <label className={styles.meta}>
                      <input type="checkbox" name="consent" value="yes" required disabled={busy} />{' '}
                      Ich möchte diesen Text für eine einmalige Erinnerung übernehmen.
                    </label>
                    <div className={styles.actions}>
                      <button type="submit" className={styles.primary} disabled={busy}>
                        Einmalig planen
                      </button>
                      <button
                        type="button"
                        className={styles.secondary}
                        disabled={busy}
                        onClick={() => {
                          setPlanning(null);
                          setError('');
                        }}
                      >
                        Abbrechen
                      </button>
                    </div>
                  </form>
                ) : deleting === memory.id ? (
                  <div className={styles.deleteBox}>
                    <p>
                      Diese Angabe endgültig vergessen? Gespeicherte Chatnachrichten und bereits
                      geplante Erinnerungen bleiben erhalten. Geplante Erinnerungen musst du separat
                      löschen.
                    </p>
                    <div className={styles.actions}>
                      <button
                        type="button"
                        className={styles.danger}
                        disabled={busy}
                        onClick={() =>
                          void mutate(
                            {
                              method: 'DELETE',
                              body: {
                                id: memory.id,
                                revision: memory.revision,
                              },
                            },
                            'Die persönliche Erinnerung wurde gelöscht.',
                          )
                        }
                      >
                        Endgültig vergessen
                      </button>
                      <button
                        type="button"
                        className={styles.secondary}
                        disabled={busy}
                        onClick={() => setDeleting(null)}
                      >
                        Abbrechen
                      </button>
                    </div>
                  </div>
                ) : editing?.id !== memory.id ? (
                  <div className={styles.actions}>
                    {!memory.confirmedAt && (
                      <button
                        type="button"
                        className={styles.primary}
                        disabled={actionDisabled}
                        onClick={() =>
                          void mutate(
                            {
                              method: 'PATCH',
                              body: {
                                action: 'confirm',
                                id: memory.id,
                                revision: memory.revision,
                              },
                            },
                            'Bestätigt. Master kann diese Angabe jetzt verwenden.',
                          )
                        }
                      >
                        Bestätigen
                      </button>
                    )}
                    {memory.confirmedAt &&
                      (scheduled[memory.id] === memory.revision ? (
                        <span className={styles.meta}>Einmalige Erinnerung gespeichert</span>
                      ) : (
                        <button
                          type="button"
                          className={styles.secondary}
                          disabled={actionDisabled}
                          onClick={() => {
                            setPlanning(memory.id);
                            setNotice('');
                            setError('');
                          }}
                        >
                          Termin planen
                        </button>
                      ))}
                    <button
                      type="button"
                      className={styles.secondary}
                      disabled={actionDisabled}
                      onClick={() => {
                        setEditing(memory);
                        setCorrected(memory.content);
                        setNotice('');
                      }}
                    >
                      Korrigieren
                    </button>
                    <button
                      type="button"
                      className={styles.danger}
                      disabled={actionDisabled}
                      onClick={() => {
                        setDeleting(memory.id);
                        setNotice('');
                      }}
                    >
                      Vergessen
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
