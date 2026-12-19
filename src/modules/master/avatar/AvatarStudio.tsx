'use client';

import { useContext, useEffect, useId, useRef, useState } from 'react';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import { CreatorPreview, NavigateView } from '../../app-shell/navigation';
import { View } from '@/shared/domain/types';
import { forgetPortrait, preferAvatar, useActivePortrait } from './personalPortrait';
import {
  activateAvatar,
  resetAvatar,
  retryAvatarProfile,
  saveAvatarSettings,
  type AvatarCalibration,
  type AvatarModel,
  type AvatarSettings,
} from './avatarProfile';
import { useAvatarSnapshot } from './useAvatarProfile';
import { inspectAvatarFile } from './validateAvatar';

type Candidate = Awaited<ReturnType<typeof inspectAvatarFile>> & {
  name: string;
};

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Der Avatar konnte nicht verarbeitet werden.';
}

function Preview({
  candidate,
  onReady,
  onError,
}: {
  candidate: Candidate;
  onReady: (calibration: AvatarCalibration) => void;
  onError: (error: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = container.current;
    if (!element) return;

    const controller = new AbortController();
    const { signal } = controller;

    void import('./avatarPreview')
      .then(({ createAvatarPreview }) =>
        createAvatarPreview(element, candidate.blob, candidate.inspection, signal, (error) => {
          if (!signal.aborted) onError(error);
        }),
      )
      .then(({ calibration }) => {
        if (!signal.aborted) onReady(calibration);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) onError(message(error));
      });

    return () => controller.abort();
  }, [candidate, onReady, onError]);

  return (
    <div
      ref={container}
      className="h-80 w-full overflow-hidden rounded-xl border border-white/10 bg-black/20"
    />
  );
}

function ModelDetails({ model }: { model: AvatarModel }) {
  return (
    <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="opacity-70">Modell</dt>
      <dd className="break-words">{model.name}</dd>
      <dt className="opacity-70">Lizenz</dt>
      <dd className="break-words">{model.license}</dd>
      <dt className="opacity-70">Quelle</dt>
      <dd className="break-all">{model.source}</dd>
      <dt className="opacity-70">SHA-256</dt>
      <dd className="font-mono text-xs break-all">{model.hash}</dd>
      <dt className="opacity-70">Größe</dt>
      <dd>{Math.round(model.calibration.height * 100)} cm</dd>
      <dt className="opacity-70">Augenhöhe</dt>
      <dd>{Math.round(model.calibration.eyeHeight * 100)} cm</dd>
    </dl>
  );
}

function Studio({ personaId }: { personaId: string }) {
  const navigate = useContext(NavigateView);
  const creatorPreview = useContext(CreatorPreview);
  const confirm = useConfirmDialog();
  const personal = useActivePortrait(personaId);
  const portrait = personal?.portrait;
  const profile = useAvatarSnapshot(personaId);
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const revision = useRef(0);

  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [calibration, setCalibration] = useState<AvatarCalibration | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [name, setName] = useState('');
  const [license, setLicense] = useState('');
  const [source, setSource] = useState('');
  const [draft, setDraft] = useState<AvatarSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const preferences = draft ?? {
    intensity: profile.intensity,
    reducedMotion: profile.reducedMotion,
  };

  useEffect(() => {
    const generation = revision;
    return () => {
      generation.current++;
    };
  }, []);

  function clearCandidate() {
    revision.current++;
    setCandidate(null);
    setCalibration(null);
    setPreviewError('');
    setChecking(false);
    setName('');
    setLicense('');
    setSource('');
    if (inputRef.current) inputRef.current.value = '';
  }

  async function selectFile(file: File | undefined, orbit = false) {
    if (!file && !orbit) return;

    clearCandidate();
    setNotice('');
    setError('');
    setChecking(true);
    const current = revision.current;

    try {
      if (orbit) {
        const response = await fetch('/models/master-orbit.glb');
        if (!response.ok) throw new Error('Orbit konnte nicht geladen werden.');
        file = new File([await response.blob()], 'Orbit.glb', { type: 'model/gltf-binary' });
      }
      if (!file) return;
      if (!/\.glb$/i.test(file.name)) throw new Error('Bitte eine GLB-Datei auswählen.');

      const verified = await inspectAvatarFile(file);
      if (revision.current !== current) return;

      const filename = file.name.replace(/\.glb$/i, '').slice(0, 160);
      setName(filename);
      if (orbit) {
        setSource('BetaClaw · scripts/avatar/create-orbit.mjs');
        setLicense('MIT');
      }
      setCandidate({ ...verified, name: filename });
    } catch (reason) {
      if (revision.current === current) {
        setError(message(reason));
        if (inputRef.current) inputRef.current.value = '';
      }
    } finally {
      if (revision.current === current) setChecking(false);
    }
  }

  async function persist(action: () => Promise<void>, success: string, clear = false) {
    if (busy) return;

    setBusy(true);
    setError('');
    setNotice('');

    try {
      await action();
      if (clear) {
        preferAvatar(personaId, 'standard');
        clearCandidate();
      }
      setDraft(null);
      setNotice(success);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  const canActivate = Boolean(
    candidate &&
    calibration &&
    !previewError &&
    name.trim() &&
    source.trim() &&
    license.trim() &&
    profile.ready &&
    !busy &&
    !checking,
  );

  const button =
    'rounded-lg border border-white/20 px-3 py-2 text-sm transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40';
  const field =
    'mt-1 w-full min-w-0 rounded-lg border border-white/20 bg-black/10 px-3 py-2 text-sm';

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="min-w-0 space-y-5 rounded-2xl border border-white/10 p-4"
    >
      <header className="space-y-1">
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          Avatar Studio
        </h2>
        <p className="text-sm opacity-75">
          Dein Avatar bleibt in diesem Browser und gehört zu deiner Master-Persona.
        </p>
      </header>

      <div className="min-w-0 space-y-2">
        <h3 className="font-medium">Foto-Avatar</h3>
        <p className="text-sm opacity-75">
          {portrait
            ? portrait.file.name +
              (personal.mode === 'standard' ? ' · gespeichert' : ' · im Gespräch aktiv')
            : creatorPreview
              ? 'Erstelle im Creator ein bewegliches Porträt aus deinem Foto.'
              : 'Kein Porträt gespeichert.'}
        </p>
        <div className="flex flex-wrap gap-2">
          {creatorPreview && navigate && (
            <button className={button} type="button" onClick={() => navigate(View.CREATOR)}>
              Creator öffnen
            </button>
          )}
          {portrait && (
            <>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => preferAvatar(personaId, 'portrait')}
              >
                Porträt verwenden
              </button>
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={async () => {
                  if (
                    await confirm({
                      title: 'Aktiviertes Porträt entfernen?',
                      description: creatorPreview
                        ? 'Master verwendet danach den 3D-Avatar. Der Creator-Entwurf bleibt erhalten.'
                        : 'Master verwendet danach den 3D-Avatar.',
                      tone: 'danger',
                      confirmLabel: 'Entfernen',
                      cancelLabel: 'Abbrechen',
                    })
                  )
                    await persist(() => forgetPortrait(personaId), 'Porträt aus Master entfernt.');
                }}
              >
                Porträt entfernen
              </button>
            </>
          )}
        </div>
      </div>
      <div className="min-w-0 space-y-2">
        <h3 className="font-medium">3D-Avatar</h3>

        {!profile.ready ? (
          <output className="text-sm">Avatarprofil wird geladen …</output>
        ) : profile.model ? (
          <ModelDetails model={profile.model} />
        ) : (
          <div className="space-y-1 text-sm">
            <p>Standardmodell · 3D-Büste</p>
          </div>
        )}

        {portrait && (
          <button
            type="button"
            className={button}
            disabled={busy}
            onClick={() => preferAvatar(personaId, 'standard')}
          >
            3D-Avatar verwenden
          </button>
        )}
        {profile.error && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-400">
              {profile.error}
            </p>
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => void retryAvatarProfile(personaId)}
            >
              Erneut laden
            </button>
          </div>
        )}

        <button
          type="button"
          className={button}
          disabled={busy || !profile.ready}
          onClick={() =>
            void persist(
              () => resetAvatar(personaId),
              'Standardavatar und ursprüngliche Bewegungseinstellungen wiederhergestellt.',
              true,
            )
          }
        >
          Zum Standard zurücksetzen
        </button>
      </div>

      <fieldset disabled={busy || !profile.ready} className="min-w-0 space-y-3">
        <legend className="mb-2 font-medium">Bewegung des 3D-Avatars</legend>

        <div className="flex items-center justify-between gap-3 text-sm">
          <label htmlFor={`${id}-intensity`}>Intensität</label>
          <output htmlFor={`${id}-intensity`}>{Math.round(preferences.intensity * 100)} %</output>
        </div>

        <input
          id={`${id}-intensity`}
          type="range"
          min={0}
          max={100}
          step={5}
          value={Math.round(preferences.intensity * 100)}
          className="w-full"
          onChange={(event) =>
            setDraft({ ...preferences, intensity: event.currentTarget.valueAsNumber / 100 })
          }
        />

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={preferences.reducedMotion}
            onChange={(event) =>
              setDraft({ ...preferences, reducedMotion: event.currentTarget.checked })
            }
          />
          Bewegung reduzieren
        </label>

        <button
          type="button"
          className={button}
          disabled={!draft || Boolean(profile.error)}
          onClick={() =>
            void persist(
              () => saveAvatarSettings(personaId, preferences),
              'Bewegungseinstellungen gespeichert.',
            )
          }
        >
          Einstellungen speichern
        </button>
      </fieldset>

      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <legend className="mb-2 font-medium">Avatar auswählen</legend>
        <button
          type="button"
          className={button}
          disabled={checking}
          onClick={() => void selectFile(undefined, true)}
        >
          Orbit ausprobieren
        </button>

        <p id={`${id}-requirements`} className="text-sm opacity-75">
          Eigenständige GLB-Datei bis 32 MiB mit Mixamo-Skelett, Oculus-Visemen und Gesichtskanälen.
          Texturen müssen als PNG oder JPEG eingebettet sein.
        </p>

        <input
          ref={inputRef}
          type="file"
          accept=".glb,model/gltf-binary"
          aria-label="GLB-Datei auswählen"
          aria-describedby={`${id}-requirements`}
          className="block w-full min-w-0 text-sm file:mr-3 file:rounded-lg file:border-0 file:px-3 file:py-2"
          onChange={(event) => void selectFile(event.currentTarget.files?.[0])}
        />

        {checking && (
          <output className="text-sm">
            Datei, Skelett, Gesichtskanäle und Texturen werden geprüft …
          </output>
        )}

        {candidate && (
          <div className="min-w-0 space-y-3">
            <h3 className="font-medium">Lokale Vorschau</h3>

            <Preview candidate={candidate} onReady={setCalibration} onError={setPreviewError} />

            {!calibration && !previewError && (
              <output className="text-sm">Vorschau wird vorbereitet …</output>
            )}

            {previewError && (
              <p role="alert" className="text-sm text-red-400">
                {previewError}
              </p>
            )}

            <p className="text-sm opacity-75">
              {candidate.inspection.triangles.toLocaleString('de-DE')} Dreiecke ·{' '}
              {candidate.inspection.joints} gewichtete Gelenke ·{' '}
              {candidate.inspection.channels.length} Gesichtskanäle
            </p>

            {candidate.inspection.missingChannels.length > 0 && (
              <details className="text-sm">
                <summary className="cursor-pointer">
                  {candidate.inspection.missingChannels.length} optionale Gesichtskanäle fehlen
                </summary>
                <p className="mt-2 break-words opacity-75">
                  {candidate.inspection.missingChannels.join(', ')}
                </p>
              </details>
            )}

            <p className="font-mono text-xs break-all opacity-70">SHA-256 {candidate.hash}</p>

            <label className="block text-sm">
              Modellname
              <input
                required
                maxLength={160}
                className={field}
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>

            <label className="block text-sm">
              Quelle oder Urheber
              <input
                required
                maxLength={500}
                className={field}
                value={source}
                placeholder="Eigene Erstellung oder Herkunft des Modells"
                onChange={(event) => setSource(event.currentTarget.value)}
              />
            </label>

            <label className="block text-sm">
              Lizenz oder Nutzungsrecht
              <input
                required
                maxLength={200}
                className={field}
                value={license}
                placeholder="Zum Beispiel CC BY 4.0 oder eigene Rechte"
                onChange={(event) => setLicense(event.currentTarget.value)}
              />
            </label>

            <p className="text-xs opacity-70">
              Verwende nur Modelle, für die du die erforderlichen Nutzungsrechte besitzt.
            </p>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={`${button} bg-white/10 font-medium`}
                disabled={!canActivate}
                onClick={() => {
                  if (!candidate || !calibration || !canActivate) return;

                  const model: AvatarModel = {
                    ...candidate,
                    name,
                    source,
                    license,
                    calibration,
                  };

                  void persist(
                    () => activateAvatar(personaId, model, preferences),
                    'Der Avatar wurde lokal gespeichert und aktiviert.',
                    true,
                  );
                }}
              >
                Avatar übernehmen
              </button>

              <button type="button" className={button} onClick={clearCandidate}>
                Vorschau verwerfen
              </button>
            </div>
          </div>
        )}
      </fieldset>

      {busy && <output className="text-sm">Änderungen werden gespeichert …</output>}

      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}

      {notice && <output className="text-sm">{notice}</output>}
    </section>
  );
}

export function AvatarStudio({ personaId }: { personaId: string }) {
  if (!personaId.trim()) {
    return <output>Für das Avatar Studio ist eine Master-Persona erforderlich.</output>;
  }

  return <Studio key={personaId} personaId={personaId} />;
}
