'use client';

import { useEffect, useRef, useState } from 'react';
import {
  fetchMasterModelRoles,
  isMasterSystemPersonaDisabledError,
  saveMasterModelRoles,
  type MasterModelEntry,
  type MasterModelRole,
  type MasterModelRolesSnapshot,
  type MasterRoleChoice,
  type MasterRoleChoices,
} from '@/modules/master/api';

const ROLES = [
  { key: 'planning', label: 'Planung' },
  { key: 'code', label: 'Codegenerierung' },
  { key: 'subagent', label: 'Unteragenten' },
] as const satisfies readonly { key: MasterModelRole; label: string }[];

function entryLabel(entry: MasterModelEntry): string {
  return [entry.modelName, entry.providerId, entry.accountId, entry.entryId]
    .filter(Boolean)
    .join(' · ');
}

function available(choice: MasterRoleChoice, entries: MasterModelEntry[]): boolean {
  return (
    choice === 'inherit' ||
    choice === 'auto' ||
    entries.some((entry) => `fixed:${entry.entryId}` === choice)
  );
}

function errorMessage(error: unknown, fallback: string): string {
  if (isMasterSystemPersonaDisabledError(error)) {
    return 'Die Master-Systempersona ist deaktiviert.';
  }
  if (error instanceof Error && !(error instanceof TypeError) && !(error instanceof SyntaxError)) {
    return error.message;
  }
  return fallback;
}

export default function ModelRoles() {
  const [snapshot, setSnapshot] = useState<MasterModelRolesSnapshot | null>(null);
  const [draft, setDraft] = useState<MasterRoleChoices | null>(null);
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saveController = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    void fetchMasterModelRoles(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        setSnapshot(data);
        setDraft(data.roles);
        setError(null);
      },
      (reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(reason, 'Modellvorgaben konnten nicht geladen werden.'));
      },
    );

    return () => {
      controller.abort();
      saveController.current?.abort();
    };
  }, [reload]);

  function refresh() {
    if (saving) return;
    setSnapshot(null);
    setDraft(null);
    setError(null);
    setSaved(false);
    setReload((value) => value + 1);
  }

  const dirty =
    snapshot !== null &&
    draft !== null &&
    ROLES.some(({ key }) => snapshot.roles[key] !== draft[key]);

  const invalid =
    snapshot !== null &&
    draft !== null &&
    ROLES.some(({ key }) => !available(draft[key], snapshot.entries));

  async function save() {
    if (!snapshot || !draft || !dirty || invalid || saving || saveController.current) return;

    const controller = new AbortController();
    saveController.current = controller;
    setSaving(true);
    setSaved(false);
    setError(null);

    try {
      const data = await saveMasterModelRoles(snapshot.profileId, draft, controller.signal);
      if (controller.signal.aborted) return;
      setSnapshot(data);
      setDraft(data.roles);
      setSaved(true);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(errorMessage(reason, 'Modellvorgaben konnten nicht gespeichert werden.'));
      }
    } finally {
      if (saveController.current === controller) {
        saveController.current = null;
        if (!controller.signal.aborted) setSaving(false);
      }
    }
  }

  return (
    <section
      aria-label="Modelle nach Aufgabe"
      aria-busy={saving || (!snapshot && !error)}
      className="space-y-4 rounded-2xl border border-zinc-800 bg-zinc-900/40 p-5"
    >
      <div>
        <h3 className="text-sm font-semibold text-zinc-100">Modelle nach Aufgabe</h3>
        <p className="mt-1 text-sm text-zinc-400">
          Jede Aufgabe kann die Vorgabe der Persona übernehmen oder ein eigenes Modell verwenden.
        </p>
      </div>

      {!snapshot && !error && (
        <output className="text-sm text-zinc-400">Modellvorgaben werden geladen …</output>
      )}

      {snapshot && draft && (
        <>
          <p className="text-xs break-words text-zinc-400">Aktives Profil · {snapshot.profileId}</p>

          <div className="grid gap-4 lg:grid-cols-3">
            {ROLES.map(({ key, label }) => {
              const choice = draft[key];
              const unavailable = !available(choice, snapshot.entries);

              return (
                <div key={key} className="min-w-0">
                  <label className="block text-sm font-medium text-zinc-200">
                    {label}
                    <select
                      value={choice}
                      disabled={saving}
                      aria-invalid={unavailable}
                      onChange={(event) => {
                        const value = event.currentTarget.value as MasterRoleChoice;
                        setDraft({ ...draft, [key]: value });
                        setSaved(false);
                        setError(null);
                      }}
                      className="mt-2 w-full min-w-0 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-zinc-100 focus:border-indigo-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/50 disabled:opacity-60"
                    >
                      <option value="inherit">Vorgabe der Persona</option>
                      <option value="auto">Automatisch</option>
                      {unavailable && (
                        <option value={choice} disabled>
                          Nicht verfügbar · {choice.slice(6)}
                        </option>
                      )}
                      {snapshot.entries.length > 0 && (
                        <optgroup label="Fest">
                          {snapshot.entries.map((entry) => (
                            <option key={entry.entryId} value={`fixed:${entry.entryId}`}>
                              {entryLabel(entry)}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </label>

                  <p
                    className={`mt-2 text-xs break-words ${
                      unavailable ? 'text-amber-300' : 'text-zinc-400'
                    }`}
                  >
                    {unavailable
                      ? 'Der gespeicherte Eintrag ist nicht mehr aktiv. Bitte neu auswählen.'
                      : choice === 'inherit'
                        ? snapshot.preferredModelId
                          ? `Übernimmt ${snapshot.preferredModelId}.`
                          : 'Die Persona verwendet die automatische Auswahl.'
                        : choice === 'auto'
                          ? 'Die Pipeline wählt unabhängig von der Persona.'
                          : 'Nur dieser Eintrag wird verwendet.'}
                  </p>
                </div>
              );
            })}
          </div>

          {snapshot.entries.length === 0 && (
            <p className="text-sm text-amber-300">
              In diesem Profil sind keine aktiven Modelle verfügbar.
            </p>
          )}

          <p className="text-xs text-zinc-400">
            Für die Recherche fassen Unteragenten Suchtreffer nur bei automatischer oder fester
            Auswahl mit einem Modell zusammen. Bei Vererbung bleiben die Originaltreffer erhalten.
          </p>
        </>
      )}

      {error && (
        <p role="alert" className="text-sm text-red-300">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-end gap-3">
        {saved && <output className="text-sm text-emerald-300">Modellvorgaben gespeichert.</output>}

        {(snapshot || error) && (
          <button
            type="button"
            disabled={saving}
            onClick={refresh}
            className="rounded-xl border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
          >
            {dirty ? 'Änderungen verwerfen und neu laden' : 'Neu laden'}
          </button>
        )}

        {snapshot && (
          <button
            type="button"
            disabled={!dirty || invalid || saving}
            onClick={() => void save()}
            className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {saving ? 'Wird gespeichert …' : 'Modellvorgaben speichern'}
          </button>
        )}
      </div>
    </section>
  );
}
