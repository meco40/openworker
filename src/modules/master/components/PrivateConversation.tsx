'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useConversationScroll } from '../hooks/useConversationScroll';
import {
  fetchMasterModelEntries,
  sendPrivateMasterMessage,
  type MasterModelEntry,
  type PrivateMasterMessage,
} from '../api';
import styles from './Master.module.css';

const MAX_PAIRS = 4;
const MAX_MESSAGE_CHARS = 4_000;
const MAX_TOTAL_CHARS = 16_000;

interface Turn {
  id: number;
  question: string;
  answer: string;
  provider: string;
  model: string;
}

function buildMessages(turns: Turn[], question: string): PrivateMasterMessage[] {
  const messages: PrivateMasterMessage[] = [{ role: 'user', content: question }];
  let remaining = MAX_TOTAL_CHARS - Array.from(question).length;

  for (const turn of turns.slice(-MAX_PAIRS).reverse()) {
    const questionLength = Array.from(turn.question).length;
    const answerLength = Array.from(turn.answer).length;

    if (
      questionLength > MAX_MESSAGE_CHARS ||
      answerLength > MAX_MESSAGE_CHARS ||
      questionLength + answerLength > remaining
    ) {
      break;
    }

    messages.unshift(
      { role: 'user', content: turn.question },
      { role: 'assistant', content: turn.answer },
    );
    remaining -= questionLength + answerLength;
  }

  return messages;
}

export default function PrivateConversation() {
  const [entries, setEntries] = useState<MasterModelEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [entryId, setEntryId] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [catalogError, setCatalogError] = useState(false);

  const request = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const thread = useConversationScroll(true, entryId, turns, pending);
  const modelSelect = useRef<HTMLSelectElement>(null);

  const clear = useCallback(() => {
    request.current?.abort();
    request.current = null;
    setTurns([]);
    setDraft('');
    setPending('');
    setError('');
    setEntryId('');
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    void fetchMasterModelEntries(controller.signal)
      .then((items) => {
        if (controller.signal.aborted) return;
        setEntries(items.filter((entry) => entry.accountId && entry.providerId));
      })
      .catch(() => {
        if (!controller.signal.aborted) setCatalogError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    window.addEventListener('pagehide', clear);

    return () => {
      controller.abort();
      request.current?.abort();
      request.current = null;
      window.removeEventListener('pagehide', clear);
    };
  }, [clear]);

  async function submit() {
    const question = draft.trim();
    const selected = entries.find((entry) => entry.entryId === entryId);

    if (!selected || !question || request.current) return;

    const controller = new AbortController();
    request.current = controller;

    setError('');
    setPending(question);
    setDraft('');

    try {
      const result = await sendPrivateMasterMessage(
        selected.entryId,
        buildMessages(turns, question),
        controller.signal,
      );

      if (request.current !== controller || controller.signal.aborted) return;

      const turn: Turn = {
        id: ++sequence.current,
        question,
        answer: result.text,
        provider: result.provider,
        model: result.model,
      };

      setTurns((previous) => [...previous, turn].slice(-MAX_PAIRS));
    } catch {
      if (request.current !== controller || controller.signal.aborted) return;

      setDraft(question);
      setError(
        'Keine Antwort erhalten. Die Anfrage kann beim Anbieter angekommen sein. ' +
          'Sie wird nicht automatisch wiederholt.',
      );
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending('');
      }
    }
  }

  const busy = Boolean(pending);
  const canSend = Boolean(entryId && draft.trim() && !busy);
  const selectionLocked = busy || turns.length > 0 || Boolean(draft.trim());

  return (
    <section className={styles.chat} aria-label="Privates Gespräch">
      <h2>Privates Gespräch</h2>

      <p className={styles.hint}>
        Master legt keinen Gesprächsverlauf an und verwendet weder Gedächtnis noch Werkzeuge. Beim
        Verlassen dieser Ansicht verfallen Nachrichten und Entwurf.
      </p>

      <p className={styles.hint}>
        Der gewählte Anbieter erhält deine Nachricht und bis zu vier vorherige Fragen und Antworten.
        Für die Verarbeitung und Speicherung beim Anbieter gelten dessen Bedingungen.
      </p>

      <div className={styles.toolbar}>
        <select
          ref={modelSelect}
          aria-label="Festes Modell und Konto"
          value={entryId}
          disabled={loading || selectionLocked || !entries.length}
          onChange={(event) => {
            setEntryId(event.target.value);
            setError('');
          }}
        >
          <option value="">
            {loading ? 'Modelle werden geladen …' : 'Modell und Konto auswählen'}
          </option>
          {entries.map((entry) => (
            <option key={entry.entryId} value={entry.entryId}>
              {entry.modelName} · {entry.providerId} · {entry.accountId}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => {
            clear();
            requestAnimationFrame(() => modelSelect.current?.focus());
          }}
          disabled={!entryId && !draft && !turns.length && !busy}
        >
          Gespräch beenden
        </button>
      </div>

      {!loading && !entries.length && (
        <p role="alert" className={styles.notice}>
          {catalogError
            ? 'Die verfügbaren Modelle konnten nicht geladen werden.'
            : 'Für dieses Profil ist kein festes Modell verfügbar.'}
        </p>
      )}

      {selectionLocked && (
        <p className={styles.hint}>Für einen Modellwechsel zuerst das private Gespräch beenden.</p>
      )}

      <div
        ref={thread}
        className={styles.thread}
        role="log"
        aria-label="Private Nachrichten"
        aria-live="polite"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users scroll the message history independently.
        tabIndex={0}
      >
        {turns.map((turn) => (
          <div key={turn.id}>
            <div className={styles.line} data-role="user">
              <strong>Du</strong>
              <p>{turn.question}</p>
            </div>
            <div className={styles.line} data-role="agent">
              <strong>Master</strong>
              <p>{turn.answer}</p>
              <small>
                {turn.provider} · {turn.model}
              </small>
            </div>
          </div>
        ))}

        {pending && (
          <>
            <div className={styles.line} data-role="user">
              <strong>Du</strong>
              <p>{pending}</p>
            </div>
            <output>Master antwortet …</output>
          </>
        )}
      </div>

      {error && (
        <p role="alert" className={styles.notice}>
          {error}
        </p>
      )}

      <form
        className={styles.composer}
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <textarea
          aria-label="Private Nachricht an Master"
          placeholder={entryId ? 'Private Nachricht schreiben …' : 'Zuerst ein Modell auswählen'}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          rows={2}
          maxLength={MAX_MESSAGE_CHARS}
          disabled={!entryId}
          readOnly={busy}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void submit();
            }
          }}
        />

        <button type="submit" className={styles.send} disabled={!canSend}>
          Senden
        </button>
      </form>
    </section>
  );
}
