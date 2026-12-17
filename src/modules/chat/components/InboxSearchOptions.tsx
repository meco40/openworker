import React, { useState } from 'react';
import type { useInboxSearch } from '../hooks/useInboxSearch';

const inputStyle =
  'min-w-0 w-full rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-100 focus:border-violet-400';

export function ConversationTitleForm({
  initial,
  save,
  cancel,
}: {
  initial?: string;
  save: (title: string) => Promise<void>;
  cancel?: () => void;
}) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const editing = !!cancel;
  React.useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);
  const [title, setTitle] = useState(initial ?? '');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="space-y-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (pending || !title.trim()) return;
        setPending(true);
        setError('');
        try {
          await save(title.trim());
          setTitle('');
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : 'Speichern fehlgeschlagen.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div className="flex items-center gap-1">
        <input
          className={inputStyle}
          aria-label={cancel ? 'Titel ändern' : 'Neuer Chat mit Titel'}
          placeholder="Neuer Chat mit Titel"
          value={title}
          disabled={pending}
          ref={inputRef}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !pending) cancel?.();
          }}
          onChange={(event) => setTitle(event.target.value)}
        />
        {!cancel && (
          <button
            className="rounded-md bg-violet-600 px-2 py-1.5 text-xs text-white disabled:opacity-50"
            disabled={pending || !title.trim()}
          >
            Erstellen
          </button>
        )}
      </div>
      {cancel && (
        <div className="flex gap-3 text-xs">
          <button
            className="text-violet-300 disabled:opacity-50"
            disabled={pending || !title.trim()}
          >
            Speichern
          </button>
          <button type="button" className="text-zinc-400" disabled={pending} onClick={cancel}>
            Abbrechen
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-rose-300">
          {error}
        </p>
      )}
    </form>
  );
}

export function InboxSearchOptions({
  search,
  create,
}: {
  search: ReturnType<typeof useInboxSearch>;
  create: (title: string) => Promise<void>;
}) {
  return (
    <div className="space-y-2 border-b border-zinc-800 p-2 text-xs text-zinc-300">
      <div className="flex items-center justify-between">
        <button
          type="button"
          aria-expanded={search.expanded}
          className="py-1 text-violet-300"
          onClick={search.toggle}
        >
          {search.expanded ? 'Filter schließen' : 'Erweiterte Suche'}
        </button>
        {search.expanded && (
          <button
            type="button"
            className="py-1 text-zinc-300 hover:text-white"
            onClick={search.refresh}
          >
            Aktualisieren
          </button>
        )}
      </div>
      {search.expanded && (
        <>
          <p className="text-zinc-400">
            Titel, Kanal, Chat-ID oder Persona-ID in den letzten 200 Chats suchen.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <label>
              Aktiv seit (Min.)
              <input
                type="number"
                min={1}
                max={10080}
                placeholder="Alle"
                value={search.minutes}
                className={inputStyle}
                onChange={(e) => search.setMinutes(e.target.value)}
              />
            </label>
            <label>
              Trefferlimit
              <input
                type="number"
                min={1}
                max={200}
                value={search.limit}
                className={inputStyle}
                onChange={(e) => search.setLimit(e.target.value)}
              />
            </label>
          </div>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={search.includeUnknown}
              onChange={(e) => search.setIncludeUnknown(e.target.checked)}
            />
            Auch ohne Persona
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={search.global}
              onChange={(e) => search.setGlobal(e.target.checked)}
            />
            Alle Benutzer (Admin)
          </label>
          {search.denied && (
            <output className="text-amber-300">
              Keine Adminrechte. Nur eigene Chats werden angezeigt.
            </output>
          )}
          <ConversationTitleForm save={create} />
          {search.loading && <output>Suche läuft …</output>}
          {search.failed && (
            <p role="alert" className="text-rose-300">
              Suche fehlgeschlagen. Bitte aktualisieren.
            </p>
          )}
        </>
      )}
    </div>
  );
}
