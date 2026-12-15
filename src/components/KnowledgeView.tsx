'use client';

import React, { useEffect, useState } from 'react';
import { usePersona } from '@/modules/personas/PersonaContext';
import { resolveSelectedPersonaId } from '@/modules/personas/resolveSelectedPersonaId';
import { KnowledgeGraphPanel } from '@/components/knowledge/graph/KnowledgeGraphPanel';
import { useKnowledgeGraph } from '@/components/knowledge/hooks/useKnowledgeGraph';

const KnowledgeView: React.FC = () => {
  const { personas, activePersonaId, refreshPersonas } = usePersona();
  const [chosenPersonaId, setSelectedPersonaId] = useState<string | null>(null);
  const selectedPersonaId = resolveSelectedPersonaId(personas, chosenPersonaId, activePersonaId);

  useEffect(() => {
    void refreshPersonas();
  }, [refreshPersonas]);

  const [localDate, setLocalDate] = useState('');
  const asOf = localDate ? new Date(localDate).toISOString() : '';
  const { payload, loading, error, reload } = useKnowledgeGraph(selectedPersonaId, asOf);

  return (
    <div className="animate-in fade-in flex min-h-[70vh] flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950/40 duration-300 lg:h-full lg:flex-row">
      <aside className="max-h-56 shrink-0 overflow-y-auto border-b border-zinc-800 bg-zinc-900/40 p-4 lg:max-h-none lg:w-60 lg:border-r lg:border-b-0 xl:w-72">
        <div className="mb-4">
          <h2 className="text-sm font-black tracking-widest text-zinc-100 uppercase">Knowledge</h2>
          <p className="mt-1 text-xs text-zinc-500">
            Wähle eine Persona und den Zeitpunkt für ihre Beziehungen.
          </p>
          <label className="mt-3 block text-xs text-zinc-400">
            Wissensstand
            <input
              type="datetime-local"
              className="mt-1 w-full rounded border border-zinc-700 bg-zinc-950 p-2 text-zinc-100 [color-scheme:dark]"
              value={localDate}
              onChange={(event) => setLocalDate(event.currentTarget.value)}
            />
          </label>
          <p className="mt-1 text-xs text-cyan-300" aria-live="polite">
            {asOf ? (
              <button className="underline" onClick={() => setLocalDate('')}>
                Zurück zum aktuellen Stand
              </button>
            ) : (
              'Aktueller Stand'
            )}
          </p>
        </div>
        <div className="space-y-2">
          {personas.map((persona) => (
            <button
              key={persona.id}
              onClick={() => setSelectedPersonaId(persona.id)}
              className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left transition ${
                selectedPersonaId === persona.id
                  ? 'border-cyan-500/50 bg-cyan-500/10 text-zinc-100'
                  : 'border-zinc-800 bg-zinc-900/40 text-zinc-300 hover:border-zinc-700'
              }`}
            >
              <span className="truncate text-sm">
                {persona.emoji} {persona.name}
              </span>
            </button>
          ))}
          {personas.length === 0 && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-xs text-zinc-500">
              Keine Personas vorhanden.
            </div>
          )}
        </div>
      </aside>

      <div className="min-w-0 flex-1 p-2 sm:p-4 lg:overflow-y-auto">
        {!selectedPersonaId ? (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-4 text-sm text-zinc-500">
            Erstelle zuerst eine Persona oder wähle eine bestehende aus.
          </div>
        ) : (
          <KnowledgeGraphPanel
            key={JSON.stringify([selectedPersonaId, asOf])}
            payload={payload}
            loading={loading}
            error={error}
            onReload={reload}
          />
        )}
      </div>
    </div>
  );
};

export default KnowledgeView;
