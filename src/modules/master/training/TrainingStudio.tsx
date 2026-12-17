import { useCallback, useEffect, useRef, useState } from 'react';

import { TrainingError, trainingRequest } from './api';
import { CameraCapture } from './CameraCapture';
import {
  canApprove,
  frameMs,
  interpolate,
  neutral,
  scenes,
  selectMotion,
  type Command,
  type Motion,
  type Scene,
  type Split,
  type TrainingState,
} from './model';

export type { Motion } from './model';

type Props = {
  personaId: string;
  onMotion: (motion: Motion | undefined) => void;
};

const channels = [
  ['yaw', 'Kopf drehen', -0.3, 0.3],
  ['pitch', 'Kopf neigen', -0.3, 0.3],
  ['jaw', 'Kiefer', 0, 1],
  ['blink', 'Blinzeln', 0, 1],
  ['smile', 'Lächeln', 0, 1],
] as const;

const button =
  'rounded-lg border border-current/20 px-3 py-2 text-sm transition hover:bg-current/5 disabled:cursor-not-allowed disabled:opacity-40';
const primary =
  'rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40';
const field = 'min-w-0 rounded-lg border border-current/20 bg-transparent px-2 py-2 text-sm';
const card = 'min-w-0 space-y-3 rounded-xl border border-current/15 p-3';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Trainingsanfrage fehlgeschlagen.';
}

function Rating({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled: boolean;
  onChange: (rating: number) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-sm">
      Bewertung
      <select
        className={field}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
      >
        {[1, 2, 3, 4, 5].map((rating) => (
          <option key={rating} value={rating}>
            {rating} / 5
          </option>
        ))}
      </select>
    </label>
  );
}

export function TrainingStudio({ personaId, onMotion }: Props) {
  return <Studio key={personaId} personaId={personaId} onMotion={onMotion} />;
}

function Studio({ personaId, onMotion }: Props) {
  const [state, setState] = useState<TrainingState>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [scene, setScene] = useState<Scene>('listen');
  const [split, setSplit] = useState<Split>('train');
  const [rating, setRating] = useState(3);
  const [gain, setGain] = useState(1);
  const [pose, setPose] = useState<Motion>(neutral);
  const [frames, setFrames] = useState<Motion[]>([]);
  const [consent, setConsent] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [cancelRequested, setCancelRequested] = useState(false);
  const [retryStart, setRetryStart] = useState<Extract<Command, { action: 'start' }>>();
  const current = useRef<TrainingState | undefined>(undefined);
  const controller = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const animation = useRef<number | null>(null);
  const output = useRef(onMotion);
  const mounted = useRef(false);

  useEffect(() => {
    output.current = onMotion;
  }, [onMotion]);

  const stop = useCallback(() => {
    if (animation.current !== null) cancelAnimationFrame(animation.current);
    animation.current = null;
    output.current(neutral);
    if (mounted.current) setPlaying(false);
  }, []);

  const preview = useCallback(
    (sequence: Motion[]) => {
      stop();
      if (!sequence.length || document.hidden) return;
      const start = performance.now();
      setPlaying(true);
      const tick = (now: number) => {
        const frame = interpolate(sequence, Math.max(0, now - start));
        if (!frame || document.hidden) {
          stop();
          return;
        }
        output.current(frame);
        animation.current = requestAnimationFrame(tick);
      };
      animation.current = requestAnimationFrame(tick);
    },
    [stop],
  );

  const request = useCallback(
    async (command?: Command): Promise<boolean> => {
      if (locked.current || !personaId || !mounted.current) return false;
      const snapshot = current.current;
      if (command && !snapshot) return false;

      const abort = new AbortController();
      controller.current = abort;
      locked.current = true;
      setBusy(true);
      setError('');

      const accept = (next: TrainingState) => {
        if (!mounted.current || abort.signal.aborted) return;
        current.current = next;
        setState(next);
        setRetryStart((pending) =>
          pending && next.jobs.some((job) => job.id === pending.id) ? undefined : pending,
        );
      };

      try {
        const next = await trainingRequest(
          personaId,
          abort.signal,
          command && snapshot ? { revision: snapshot.revision, command } : undefined,
        );
        if (abort.signal.aborted) return false;
        accept(next);
        return true;
      } catch (reason) {
        if (abort.signal.aborted || !mounted.current) return false;
        if (command?.action === 'start' && !(reason instanceof TrainingError)) {
          setRetryStart(command);
        }
        if (reason instanceof TrainingError && reason.status === 409) {
          try {
            accept(await trainingRequest(personaId, abort.signal));
          } catch (refreshError) {
            if (!abort.signal.aborted) setError(message(refreshError));
            return false;
          }
        }
        if (!abort.signal.aborted) setError(message(reason));
        return false;
      } finally {
        if (controller.current === abort) {
          controller.current = null;
          locked.current = false;
          if (mounted.current) setBusy(false);
        }
      }
    },
    [personaId],
  );

  useEffect(() => {
    mounted.current = true;
    const visibility = () => {
      if (document.hidden) stop();
    };
    document.addEventListener('visibilitychange', visibility);
    void Promise.resolve().then(() => request());

    return () => {
      mounted.current = false;
      controller.current?.abort();
      controller.current = null;
      locked.current = false;
      document.removeEventListener('visibilitychange', visibility);
      stop();
    };
  }, [request, stop]);

  const running = state?.jobs.find((job) => job.status === 'running');

  useEffect(() => {
    if (!running || busy || error) return;
    const timer = window.setTimeout(
      () => {
        if (cancelRequested) {
          void request({ action: 'cancel', id: running.id }).then(() => {
            if (mounted.current) setCancelRequested(false);
          });
        } else {
          void request({ action: 'step', id: running.id });
        }
      },
      cancelRequested ? 0 : 80,
    );
    return () => window.clearTimeout(timer);
  }, [running, busy, error, cancelRequested, request]);

  function changePose(key: keyof Motion, value: number) {
    stop();
    const next = { ...pose, [key]: value };
    setPose(next);
    output.current(next);
  }

  function discard() {
    stop();
    setPose(neutral);
    setFrames([]);
    setConsent(false);
  }

  function cameraActive(active: boolean) {
    stop();
    setCapturing(active);
    if (active) setConsent(false);
  }

  function acceptCameraFrames(sequence: Motion[]) {
    const last = sequence[sequence.length - 1];
    if (!last || sequence.length < 2) return;
    setFrames(sequence);
    setPose(last);
    setConsent(false);
    output.current(last);
  }

  async function saveClip() {
    if (capturing || !consent || frames.length < 2) return;
    const saved = await request({ action: 'add', scene, split, rating, frames });
    if (saved && mounted.current) discard();
  }

  if (!personaId) {
    return <output>Keine Master-Persona verfügbar.</output>;
  }

  if (!state) {
    return (
      <section className={card} aria-label="Training">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" className={button} disabled={busy} onClick={() => void request()}>
              Erneut laden
            </button>
          </>
        ) : (
          <output>Trainingsdaten werden geladen …</output>
        )}
      </section>
    );
  }

  const train = state.clips.filter((clip) => clip.split === 'train');
  const tests = state.clips.length - train.length;
  const enough =
    train.length >= 3 && tests > 0 && new Set(train.map((clip) => clip.rating)).size > 1;
  const frozen = busy || Boolean(running) || capturing;
  const active = state.jobs.find((job) => job.id === state.active);
  const activeMotion = selectMotion(state, scene);

  return (
    <section className="min-w-0 space-y-4" aria-label="Training Studio">
      <header className="space-y-2">
        <h2 className="text-lg font-semibold">Training Studio</h2>
        <p className="text-sm opacity-75">
          Bewegungen manuell erstellen oder mit der Kamera erfassen und bewerten. Das Training läuft
          lokal auf der CPU. Gespeichert werden ausschließlich Bewegungswerte und Bewertungen.
        </p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            {active ? `Aktives Profil ${active.id.slice(0, 8)}` : 'Standardbewegung aktiv'}
          </span>
          <button
            type="button"
            className={button}
            disabled={frozen || !state.history.length}
            onClick={() => {
              stop();
              void request({ action: 'rollback' });
            }}
          >
            Vorherige Version
          </button>
          <button type="button" className={button} disabled={capturing} onClick={stop}>
            Vorschau stoppen
          </button>
        </div>
      </header>

      <CameraCapture
        disabled={busy || Boolean(running)}
        onActiveChange={cameraActive}
        onPreview={(motion) => output.current(motion)}
        onComplete={acceptCameraFrames}
      />

      <fieldset disabled={capturing} className="min-w-0 space-y-4">
        {error && (
          <div className={card} role="alert">
            <p>{error}</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => void request()}
              >
                Stand neu laden
              </button>
              {retryStart && (
                <button
                  type="button"
                  className={button}
                  disabled={busy}
                  onClick={() => void request(retryStart)}
                >
                  Gleichen Job erneut anfragen
                </button>
              )}
            </div>
          </div>
        )}

        <div className={card}>
          <h3 className="font-medium">Szene und Bewegung</h3>
          <div className="flex flex-wrap gap-3">
            <label className="flex min-w-0 flex-col gap-1 text-sm">
              Szene
              <select
                className={field}
                value={scene}
                onChange={(event) => {
                  stop();
                  setScene(event.target.value as Scene);
                }}
              >
                {Object.entries(scenes).map(([key, title]) => (
                  <option key={key} value={key}>
                    {title}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex min-w-0 flex-col gap-1 text-sm">
              Verwendung
              <select
                className={field}
                value={split}
                onChange={(event) => setSplit(event.target.value as Split)}
              >
                <option value="train">Training</option>
                <option value="test">Separater Test</option>
              </select>
            </label>
          </div>

          {channels.map(([key, label, min, max]) => (
            <label key={key} className="grid min-w-0 grid-cols-[1fr_auto] gap-x-3 text-sm">
              <span>{label}</span>
              <span className="tabular-nums">
                {pose[key].toFixed(2)}
                {min < 0 ? ' rad' : ''}
              </span>
              <input
                className="col-span-2 w-full accent-indigo-500"
                type="range"
                min={min}
                max={max}
                step={0.01}
                value={pose[key]}
                onChange={(event) => changePose(key, Number(event.target.value))}
              />
            </label>
          ))}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={button}
              disabled={frames.length >= 120 || busy}
              onClick={() => setFrames((previous) => [...previous, { ...pose }])}
            >
              Pose hinzufügen
            </button>
            <button
              type="button"
              className={button}
              disabled={!frames.length || busy}
              onClick={() => setFrames((previous) => previous.slice(0, -1))}
            >
              Letzte Pose entfernen
            </button>
            <button
              type="button"
              className={button}
              disabled={frames.length < 2}
              onClick={() => preview(frames)}
            >
              Entwurf abspielen
            </button>
            <button type="button" className={button} disabled={busy} onClick={discard}>
              Entwurf verwerfen
            </button>
          </div>

          <p className="text-sm opacity-75">
            {frames.length} / 120 Posen · {((frames.length * frameMs) / 1000).toFixed(1)} Sekunden
            {playing ? ' · Vorschau läuft' : ''}
          </p>
          <Rating value={rating} disabled={busy} onChange={setRating} />

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={consent}
              disabled={busy}
              onChange={(event) => setConsent(event.target.checked)}
            />
            <span>
              Ich möchte diese Bewegungswerte und meine Bewertung lokal für meine Persona speichern.
            </span>
          </label>
          <button
            type="button"
            className={primary}
            disabled={frozen || !consent || frames.length < 2 || state.clips.length >= 64}
            onClick={() => void saveClip()}
          >
            Clip speichern
          </button>
        </div>

        <div className={card}>
          <h3 className="font-medium">Gespeicherte Clips</h3>
          <p className="text-sm">
            {train.length} Training · {tests} Test · {state.clips.length} / 64 insgesamt
          </p>
          {!state.clips.length && (
            <p className="text-sm opacity-70">Noch keine Clips gespeichert.</p>
          )}
          <ul className="max-h-96 space-y-3 overflow-y-auto">
            {state.clips.map((clip) => (
              <li key={clip.id} className="space-y-2 border-t border-current/10 pt-3">
                <p className="text-sm font-medium">
                  {scenes[clip.scene]} · {clip.split === 'train' ? 'Training' : 'Test'} ·{' '}
                  {((clip.frames.length * frameMs) / 1000).toFixed(1)} s
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Rating
                    value={clip.rating}
                    disabled={frozen}
                    onChange={(next) => void request({ action: 'rate', id: clip.id, rating: next })}
                  />
                  <button type="button" className={button} onClick={() => preview(clip.frames)}>
                    Abspielen
                  </button>
                  <button
                    type="button"
                    className={button}
                    disabled={frozen}
                    onClick={() => {
                      if (
                        window.confirm(
                          'Clip und davon abhängige, nicht freigegebene Trainingsstände löschen?',
                        )
                      ) {
                        stop();
                        void request({ action: 'delete', id: clip.id });
                      }
                    }}
                  >
                    Löschen
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className={card}>
          <h3 className="font-medium">Bewegungsprofil trainieren</h3>
          <p className="text-sm opacity-75">
            Das Modell lernt aus den Bewertungen, welche gespeicherten Gesten zu einer Szene passen.
            Testclips bleiben vom Lernen und von der Gestenauswahl ausgeschlossen.
          </p>
          <label className="grid grid-cols-[1fr_auto] gap-2 text-sm">
            <span>Bewegungsintensität</span>
            <span>{Math.round(gain * 100)} %</span>
            <input
              type="range"
              min={0.25}
              max={1.5}
              step={0.05}
              className="col-span-2 w-full accent-indigo-500"
              disabled={frozen}
              value={gain}
              onChange={(event) => setGain(Number(event.target.value))}
            />
          </label>
          {!enough && (
            <p className="text-sm opacity-75">
              Mindestens drei unterschiedlich bewertete Trainingsclips und einen eigenständigen
              Testclip speichern.
            </p>
          )}
          {running ? (
            <div className="space-y-2">
              <progress
                className="w-full accent-indigo-500"
                aria-label="Trainingsfortschritt"
                max={running.steps}
                value={running.progress}
              />
              <output className="text-sm">
                {running.progress} / {running.steps} Schritte
                {cancelRequested ? ' · Abbruch angefordert' : ''}
              </output>
              <button
                type="button"
                className={button}
                disabled={cancelRequested && !error}
                onClick={() => {
                  setError('');
                  setCancelRequested(true);
                }}
              >
                Training abbrechen
              </button>
              <p className="text-xs opacity-70">
                Beim Schließen pausiert der Job. Beim nächsten Öffnen wird er fortgesetzt.
              </p>
            </div>
          ) : (
            <button
              type="button"
              className={primary}
              disabled={busy || !enough || Boolean(retryStart)}
              onClick={() => {
                setCancelRequested(false);
                void request({ action: 'start', id: crypto.randomUUID(), gain });
              }}
            >
              Training starten
            </button>
          )}
        </div>

        <div className={card}>
          <h3 className="font-medium">Vergleich und Freigabe</h3>
          <p className="text-sm opacity-75">
            Der mittlere absolute Fehler zeigt die Abweichung von deinen Testbewertungen. Kleinere
            Werte sind besser. Die Intensität verändert die Wiedergabe und geht nicht in diese
            Kennzahl ein.
          </p>
          {activeMotion && (
            <button type="button" className={button} onClick={() => preview(activeMotion)}>
              Aktives Profil abspielen
            </button>
          )}
          {!state.jobs.length && <p className="text-sm opacity-70">Noch kein Trainingslauf.</p>}
          {[...state.jobs].reverse().map((job) => {
            const candidate = selectMotion(state, scene, job.id);
            const baseline = selectMotion(state, scene, job.baselineId);
            const approved = state.active === job.id;
            const eligible = canApprove(state, job);
            return (
              <article key={job.id} className="space-y-2 border-t border-current/10 pt-3">
                <h4 className="text-sm font-medium">
                  {job.id.slice(0, 8)} ·{' '}
                  {approved
                    ? 'Aktiv'
                    : job.status === 'ready'
                      ? 'Trainiert'
                      : job.status === 'running'
                        ? 'Läuft'
                        : 'Abgebrochen'}
                </h4>
                <p className="text-xs opacity-75">
                  {job.modelVersion} · {job.trainCount} Training · {job.testCount} Test ·{' '}
                  {Math.round(job.gain * 100)} % Intensität
                </p>
                {job.status === 'ready' && (
                  <>
                    <dl className="grid grid-cols-2 gap-2 text-sm">
                      <div>
                        <dt className="opacity-70">
                          A · {job.baselineId ? 'Referenzprofil' : 'Trainingsmittel'}
                        </dt>
                        <dd className="font-medium tabular-nums">{job.baselineMae?.toFixed(3)}</dd>
                      </div>
                      <div>
                        <dt className="opacity-70">B · Kandidat</dt>
                        <dd className="font-medium tabular-nums">{job.testMae?.toFixed(3)}</dd>
                      </div>
                    </dl>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={button}
                        disabled={Boolean(job.baselineId) && !baseline}
                        onClick={() => {
                          if (baseline) preview(baseline);
                          else stop();
                        }}
                      >
                        A · {job.baselineId ? 'Referenz abspielen' : 'Standardbewegung'}
                      </button>
                      <button
                        type="button"
                        className={button}
                        disabled={!candidate}
                        onClick={() => candidate && preview(candidate)}
                      >
                        B · Kandidat abspielen
                      </button>
                      {!approved && (
                        <button
                          type="button"
                          className={primary}
                          disabled={frozen || !eligible}
                          onClick={() => {
                            stop();
                            void request({ action: 'approve', id: job.id });
                          }}
                        >
                          Profil freigeben
                        </button>
                      )}
                    </div>
                    {!candidate && (
                      <p className="text-xs opacity-75">
                        Für {scenes[scene]} enthält dieser Job keinen Trainingsclip.
                      </p>
                    )}
                    {!approved && !eligible && (
                      <p className="text-xs opacity-75">
                        Referenz oder Datensatz hat sich geändert. Für eine neue Freigabe erneut
                        trainieren.
                      </p>
                    )}
                  </>
                )}
              </article>
            );
          })}
        </div>
      </fieldset>
    </section>
  );
}
