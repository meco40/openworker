import React, { useEffect, useState } from 'react';
import { fetchMasterModelEntries, type MasterModelEntry } from '@/modules/master/api';
import type { MasterSettingsSnapshot, SaveMasterSettingsInput } from '@/modules/master/types';

interface MasterSettingsPanelProps {
  settings: MasterSettingsSnapshot | null;
  loading: boolean;
  onSave: (input: SaveMasterSettingsInput) => void;
}

type InstructionField = {
  label: keyof MasterSettingsSnapshot['instructionFiles'];
  value: string;
  setValue: React.Dispatch<React.SetStateAction<string>>;
};

function parseToolList(value: string): string[] {
  return [
    ...new Set(
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ].sort();
}

export default function MasterSettingsPanel({
  settings,
  loading,
  onSave,
}: MasterSettingsPanelProps) {
  const [preferredModelId, setPreferredModelId] = useState('');
  const [modelHubProfileId, setModelHubProfileId] = useState('');
  const [isAutonomous, setIsAutonomous] = useState(true);
  const [maxToolCalls, setMaxToolCalls] = useState('120');
  const [toolList, setToolList] = useState('');
  const [soul, setSoul] = useState('');
  const [agents, setAgents] = useState('');
  const [user, setUser] = useState('');
  const [reload, setReload] = useState(0);
  const [catalog, setCatalog] = useState<{
    snapshot: MasterSettingsSnapshot;
    entries: MasterModelEntry[];
    error: boolean;
    reload: number;
  } | null>(null);

  useEffect(() => {
    if (!settings) return;
    const controller = new AbortController();
    void fetchMasterModelEntries(controller.signal).then(
      (entries) => {
        if (!controller.signal.aborted) {
          setCatalog({ snapshot: settings, entries, error: false, reload });
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setCatalog({ snapshot: settings, entries: [], error: true, reload });
        }
      },
    );
    return () => controller.abort();
  }, [settings, reload]);

  // Load a newly arrived settings snapshot into the draft during render (React's
  // "adjusting state when a prop changes" pattern) instead of in an effect.
  const [syncedSettings, setSyncedSettings] = useState<MasterSettingsSnapshot | null>(null);
  if (settings && settings !== syncedSettings) {
    setSyncedSettings(settings);
    setPreferredModelId(settings.runtimeSettings.preferredModelId ?? '');
    setModelHubProfileId(settings.runtimeSettings.modelHubProfileId ?? '');
    setIsAutonomous(settings.runtimeSettings.isAutonomous);
    setMaxToolCalls(String(settings.runtimeSettings.maxToolCalls));
    setToolList(settings.allowedToolFunctionNames.join(', '));
    setSoul(settings.instructionFiles['SOUL.md']);
    setAgents(settings.instructionFiles['AGENTS.md']);
    setUser(settings.instructionFiles['USER.md']);
  }

  if (!settings) {
    return (
      <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 p-6 shadow-xl">
        <p className="text-sm text-zinc-500">Einstellungen werden geladen …</p>
      </section>
    );
  }

  const profileChanged =
    modelHubProfileId.trim() !== (settings.runtimeSettings.modelHubProfileId ?? '').trim();
  const currentCatalog =
    catalog?.snapshot === settings && catalog.reload === reload ? catalog : null;
  const entries = currentCatalog?.entries ?? [];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.modelName, (counts.get(entry.modelName) ?? 0) + 1);
  }
  const preferredEntries = entries.filter(
    (entry) => counts.get(entry.modelName) === 1 && !entry.modelName.startsWith('fixed:'),
  );
  const knownPreference =
    !preferredModelId ||
    preferredEntries.some((entry) => entry.modelName === preferredModelId) ||
    entries.some((entry) => `fixed:${entry.entryId}` === preferredModelId);

  return (
    <section className="overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900/40 shadow-xl">
      <div className="border-b border-zinc-800/80 bg-zinc-950/40 px-6 py-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[10px] font-bold tracking-widest text-zinc-400 uppercase">
              Master-Einstellungen
            </h3>
            <p className="mt-1 text-sm text-zinc-500">
              Lege fest, welche Modelle, Werkzeuge und Anweisungen Master verwendet.
            </p>
          </div>
          <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-bold tracking-widest text-amber-300 uppercase">
            Systempersona
          </span>
        </div>
      </div>

      <div className="space-y-6 p-6">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
            <p className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
              Identität
            </p>
            <div className="mt-3 flex items-center gap-3">
              <span className="text-xl">{settings.persona.emoji ?? '🧭'}</span>
              <div>
                <p className="font-semibold text-white">{settings.persona.name}</p>
                <p className="text-xs text-zinc-500">Slug: {settings.persona.slug}</p>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4">
            <p className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
              Ausführung
            </p>
            <label className="mt-3 flex items-center gap-2 text-sm text-zinc-200">
              <input
                type="checkbox"
                checked={isAutonomous}
                onChange={(event) => setIsAutonomous(event.target.checked)}
                className="rounded border-zinc-700 bg-zinc-950 text-indigo-500"
              />
              Autonomer Modus
            </label>
            <label className="mt-3 block text-xs font-semibold tracking-wide text-zinc-500 uppercase">
              Maximale Werkzeugaufrufe
              <input
                type="number"
                min={3}
                max={500}
                value={maxToolCalls}
                onChange={(event) => setMaxToolCalls(event.target.value)}
                className="mt-2 w-full rounded-xl border border-zinc-700/80 bg-zinc-950/80 px-3 py-2.5 text-sm text-zinc-100 focus:border-indigo-500/80 focus:ring-1 focus:ring-indigo-500/30 focus:outline-none"
              />
            </label>
          </div>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="min-w-0">
            <label className="block text-xs font-semibold tracking-wide text-zinc-500 uppercase">
              Modell für Planung und Code
              <select
                value={profileChanged ? '' : preferredModelId}
                disabled={loading || profileChanged || !currentCatalog}
                onChange={(event) => setPreferredModelId(event.target.value)}
                className="mt-2 w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2.5 text-sm text-zinc-100 focus:border-indigo-500/80 focus:outline-none disabled:opacity-60"
              >
                <option value="">Automatisch</option>
                {!knownPreference && (
                  <option value={preferredModelId} disabled>
                    Gespeichert · {preferredModelId}
                  </option>
                )}
                {preferredEntries.length > 0 && (
                  <optgroup label="Bevorzugt">
                    {preferredEntries.map((entry) => (
                      <option key={entry.entryId} value={entry.modelName}>
                        {[entry.modelName, entry.providerId].filter(Boolean).join(' · ')}
                      </option>
                    ))}
                  </optgroup>
                )}
                {entries.length > 0 && (
                  <optgroup label="Fest">
                    {entries.map((entry) => (
                      <option key={entry.entryId} value={`fixed:${entry.entryId}`}>
                        {[entry.modelName, entry.providerId, entry.accountId, entry.entryId]
                          .filter(Boolean)
                          .join(' · ')}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            <output className="mt-2 text-xs text-zinc-400">
              {profileChanged ? (
                'Beim Profilwechsel wird die Modellwahl zurückgesetzt. Nach dem Speichern kannst du ein Modell auswählen.'
              ) : !currentCatalog ? (
                'Modelle werden geladen …'
              ) : currentCatalog.error ? (
                <>
                  Modelle konnten nicht geladen werden.{' '}
                  <button
                    type="button"
                    className="text-indigo-300 underline"
                    onClick={() => setReload((value) => value + 1)}
                  >
                    Erneut versuchen
                  </button>
                </>
              ) : !knownPreference ? (
                'Die gespeicherte Auswahl ist nicht eindeutig oder nicht mehr verfügbar.'
              ) : !entries.length ? (
                'In diesem Profil sind keine aktiven Modelle verfügbar.'
              ) : preferredModelId.startsWith('fixed:') ? (
                'Fest verwendet nur den ausgewählten Eintrag.'
              ) : preferredModelId ? (
                'Bei einem Fehler darf die Pipeline auf ein anderes Modell ausweichen.'
              ) : (
                'Die Pipeline bestimmt das Modell.'
              )}
            </output>
          </div>
          <label className="block text-xs font-semibold tracking-wide text-zinc-500 uppercase">
            Profil im Model Hub
            <input
              value={modelHubProfileId}
              onChange={(event) => setModelHubProfileId(event.target.value)}
              placeholder="ops-team"
              className="mt-2 w-full rounded-xl border border-zinc-700/80 bg-zinc-950/80 px-3 py-2.5 text-sm text-zinc-100 focus:border-indigo-500/80 focus:ring-1 focus:ring-indigo-500/30 focus:outline-none"
            />
          </label>
        </div>

        <label className="block text-xs font-semibold tracking-wide text-zinc-500 uppercase">
          Erlaubte Werkzeuge
          <input
            value={toolList}
            onChange={(event) => setToolList(event.target.value)}
            placeholder="shell_execute, web_search"
            className="mt-2 w-full rounded-xl border border-zinc-700/80 bg-zinc-950/80 px-3 py-2.5 text-sm text-zinc-100 focus:border-indigo-500/80 focus:ring-1 focus:ring-indigo-500/30 focus:outline-none"
          />
        </label>

        <div className="grid gap-4 xl:grid-cols-3">
          {(
            [
              { label: 'SOUL.md', value: soul, setValue: setSoul },
              { label: 'AGENTS.md', value: agents, setValue: setAgents },
              { label: 'USER.md', value: user, setValue: setUser },
            ] satisfies InstructionField[]
          ).map(({ label, value, setValue }) => (
            <label
              key={label}
              className="block text-xs font-semibold tracking-wide text-zinc-500 uppercase"
            >
              {label}
              <textarea
                value={value}
                onChange={(event) => setValue(event.target.value)}
                rows={10}
                className="mt-2 w-full resize-y rounded-xl border border-zinc-700/80 bg-zinc-950/80 px-3 py-2.5 text-sm leading-relaxed text-zinc-100 focus:border-indigo-500/80 focus:ring-1 focus:ring-indigo-500/30 focus:outline-none"
              />
            </label>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            disabled={loading}
            onClick={() =>
              onSave({
                preferredModelId: profileChanged ? null : preferredModelId.trim() || null,
                modelHubProfileId: modelHubProfileId.trim() || null,
                isAutonomous,
                maxToolCalls: Number(maxToolCalls),
                allowedToolFunctionNames: parseToolList(toolList),
                files: {
                  'SOUL.md': soul,
                  'AGENTS.md': agents,
                  'USER.md': user,
                },
              })
            }
            className="rounded-2xl bg-indigo-600 px-5 py-2.5 text-xs font-black tracking-widest text-white uppercase shadow-lg shadow-indigo-600/25 transition-all hover:bg-indigo-500 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? 'Wird gespeichert …' : 'Einstellungen speichern'}
          </button>
        </div>
      </div>
    </section>
  );
}
