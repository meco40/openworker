import { useEffect, useRef, useState } from 'react';

const kinds: Record<string, string> = {
  memory: 'Erinnerung',
  assertion: 'Fakt',
  relation: 'Beziehung',
  task: 'Aufgabe',
  event: 'Termin',
  loop: 'Offene Frage',
};

type Evidence = { source: string; content: string };

export function MemoryRecall({ personaId }: { personaId: string }) {
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [matches, setMatches] = useState<Evidence[] | null>(null);

  useEffect(() => {
    return () => request.current?.abort();
  }, [personaId]);

  async function search(query: string) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError(false);
    setMatches(null);
    setPending(true);
    try {
      const response = await fetch('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          fcName: 'core_memory_recall',
          args: { personaId, query, limit: 6, includeEvidence: true },
        }),
      });
      const { result } = await response.json();
      if (!response.ok || !Array.isArray(result?.data)) throw new Error('Recall unavailable');
      if (!controller.signal.aborted) setMatches(result.data);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <details className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-sm text-zinc-200">
      <summary className="cursor-pointer font-medium">
        Erinnerungen und Zusammenhänge abfragen
      </summary>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const query = String(new FormData(event.currentTarget).get('query') ?? '').trim();
          if (query) void search(query);
        }}
      >
        <input
          name="query"
          aria-label="Frage an das Gedächtnis"
          required
          maxLength={1000}
          className="min-w-0 flex-1 rounded border border-zinc-700 bg-zinc-950 px-3 py-2"
          placeholder="Was haben wir zum Projekt vereinbart?"
        />
        <button
          disabled={pending}
          className="rounded bg-indigo-600 px-3 py-2 text-white disabled:opacity-60"
        >
          {pending ? 'Suche …' : 'Abfragen'}
        </button>
      </form>
      <div aria-live="polite">
        {error && <p className="mt-2 text-amber-300">Hindsight ist derzeit nicht verfügbar.</p>}
        {matches?.length === 0 && <p className="mt-2">Keine passenden aktiven Belege gefunden.</p>}
        {matches?.map(({ source, content }) => (
          <div className="mt-3 border-t border-zinc-800 pt-2 break-words" key={source}>
            <span className="text-xs text-indigo-300" title={source}>
              {kinds[source.split('-')[0]] ?? 'Beleg'}
            </span>
            <p>{content}</p>
          </div>
        ))}
      </div>
    </details>
  );
}
