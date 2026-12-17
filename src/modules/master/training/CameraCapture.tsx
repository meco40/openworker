import { useEffect, useRef, useState } from 'react';

import { cameraDurationMs, cameraFrameLimit, createMotionFilter } from './cameraMotion';
import { cameraTracker } from './cameraTracker';
import { frameMs, type Motion } from './model';
import { pairedCapture } from './pairedCapture';

type Props = {
  disabled: boolean;
  onActiveChange: (active: boolean) => void;
  onPreview: (motion: Motion) => void;
  onComplete: (frames: Motion[]) => void;
};

type Phase = 'idle' | 'loading' | 'recording';

type Session = {
  finish: (keep: boolean, error?: string, unmount?: boolean) => void;
};

const button =
  'rounded-lg border border-current/20 px-3 py-2 text-sm transition hover:bg-current/5 disabled:cursor-not-allowed disabled:opacity-40';

const primary =
  'rounded-lg bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40';

function cameraError(reason: unknown): string {
  if (reason instanceof DOMException) {
    switch (reason.name) {
      case 'NotAllowedError':
        return 'Der Kamerazugriff wurde verweigert.';
      case 'NotFoundError':
        return 'Keine Kamera gefunden.';
      case 'NotReadableError':
        return 'Die Kamera ist bereits belegt oder nicht verfügbar.';
      case 'SecurityError':
        return 'Der Browser erlaubt hier keinen Kamerazugriff.';
    }
  }

  return 'Kamera oder lokale Erkennungsmodelle konnten nicht gestartet werden.';
}

export function CameraCapture({ disabled, onActiveChange, onPreview, onComplete }: Props) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [consent, setConsent] = useState(false);
  const [compensate, setCompensate] = useState(false);
  const [accelerated, setAccelerated] = useState(false);
  const [withAudio, setWithAudio] = useState(false);
  const [dataset, setDataset] = useState<Blob>();
  const [count, setCount] = useState(0);
  const [remaining, setRemaining] = useState(cameraDurationMs / 1000);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const video = useRef<HTMLVideoElement>(null);
  const session = useRef<Session | null>(null);

  useEffect(() => {
    const hide = () => {
      if (document.hidden) {
        session.current?.finish(false, 'Aufnahme beim Ausblenden verworfen.');
      }
    };

    const leave = () => session.current?.finish(false);

    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', leave);

    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', leave);
      session.current?.finish(false, undefined, true);
    };
  }, []);

  async function start() {
    const element = video.current;

    if (!element || !consent || disabled || session.current || document.hidden) return;

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError('Die Kamera benötigt HTTPS oder localhost und einen unterstützten Browser.');
      return;
    }

    let stream: MediaStream | undefined;
    let paired: ReturnType<typeof pairedCapture> | undefined;
    const controller = new AbortController();
    let tracker: Awaited<ReturnType<typeof cameraTracker>> | undefined;
    let animation: number | undefined;
    let timeout: number | undefined;
    let finished = false;

    const frames: Motion[] = [];
    const filter = createMotionFilter();

    const cameraEnded = () => finish(false, 'Die Kameraverbindung wurde unterbrochen.');

    function finish(keep: boolean, failure?: string, unmount = false) {
      if (finished) return;
      finished = true;

      if (animation !== undefined) cancelAnimationFrame(animation);
      if (timeout !== undefined) window.clearTimeout(timeout);
      const recording = paired?.finish(keep && !failure && !unmount && frames.length >= 2);

      for (const track of stream?.getTracks() ?? []) {
        track.removeEventListener('ended', cameraEnded);
        track.stop();
      }

      if (element && element.srcObject === stream) {
        element.pause();
        element.srcObject = null;
      }

      controller.abort();
      tracker?.close();

      session.current = null;

      if (unmount) return;

      setPhase('idle');
      setConsent(false);
      setWithAudio(false);
      setCount(0);
      setRemaining(cameraDurationMs / 1000);
      onActiveChange(false);

      if (failure) {
        setError(failure);
      } else if (keep && frames.length >= 2) {
        if (paired && !recording) {
          setError('Keine durchgehende Tonspur mit Gesichtspunkten. Nur Posen übernommen.');
        }
        setDataset(recording);
        setNotice(`${frames.length} gefilterte Posen als Entwurf übernommen.`);
        onComplete(frames);
      } else if (keep) {
        setError('Zu wenige Posen erkannt. Bitte Gesicht und Schultern gut sichtbar halten.');
      } else {
        setNotice('Aufnahme verworfen.');
      }
    }

    session.current = { finish };

    setError('');
    setDataset(undefined);
    setNotice('');
    setPhase('loading');
    setCount(0);
    setRemaining(cameraDurationMs / 1000);
    onActiveChange(true);

    try {
      if (withAudio) paired = pairedCapture();
      const media = await navigator.mediaDevices.getUserMedia({
        audio: withAudio ? { channelCount: 1 } : false,
        video: {
          facingMode: 'user',
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 24 },
        },
      });

      if (finished) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }

      stream = media;

      for (const track of media.getTracks()) {
        track.addEventListener('ended', cameraEnded);
      }

      element.srcObject = media;
      await element.play();

      if (finished) return;

      const ready = await cameraTracker(
        element,
        { accelerated, compensate, withAudio },
        controller.signal,
      );
      if (finished) {
        ready.close();
        return;
      }
      tracker = ready;
      if (accelerated && !ready.accelerated)
        setNotice('WebGL nicht verfügbar. Erkennung läuft lokal auf der CPU.');
      await paired?.start(media);
      if (finished) return;

      const started = performance.now();
      let nextSample = started;
      let lastVideoTime = -1;

      setPhase('recording');
      timeout = window.setTimeout(() => finish(true), cameraDurationMs);

      const tick = async (now: number) => {
        if (finished) return;

        if (document.hidden) {
          finish(false, 'Aufnahme beim Ausblenden verworfen.');
          return;
        }

        const elapsed = now - started;

        if (elapsed >= cameraDurationMs || frames.length >= cameraFrameLimit) {
          finish(true);
          return;
        }

        if (
          now >= nextSample &&
          element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          element.currentTime !== lastVideoTime
        ) {
          lastVideoTime = element.currentTime;
          nextSample = started + (Math.floor(elapsed / frameMs) + 1) * frameMs;

          try {
            // Timestamp the captured image, not the later worker response.
            const audioTime = paired?.timestamp();
            const { motion: mapped, points } = await ready.detect(now);
            if (finished) return;
            const motion = mapped && filter(mapped, now);

            if (motion) {
              if (audioTime !== undefined) paired?.frame(audioTime, points);
              frames.push(motion);
              setCount(frames.length);
              onPreview(motion);
            }

            setRemaining(Math.ceil((cameraDurationMs - elapsed) / 1000));

            if (frames.length >= cameraFrameLimit) {
              finish(true);
              return;
            }
          } catch {
            finish(false, 'Die Bewegungserkennung wurde unterbrochen.');
            return;
          }
        }

        animation = requestAnimationFrame(tick);
      };

      animation = requestAnimationFrame(tick);
    } catch (reason) {
      if (!finished) finish(false, cameraError(reason));
    }
  }

  const active = phase !== 'idle';

  return (
    <div className="min-w-0 space-y-3 rounded-xl border border-current/15 p-3">
      <h3 className="font-medium">Bewegung mit der Kamera aufnehmen</h3>

      <output className="sr-only">
        {phase === 'loading'
          ? 'Kamera und lokale Modelle werden vorbereitet …'
          : phase === 'recording'
            ? 'Aufnahme läuft.'
            : ''}
      </output>

      <p className="text-sm opacity-75">
        Die Kamera wird nur auf Wunsch eingeschaltet. Gesicht und auf Wunsch Schultern werden lokal
        im Browser ausgewertet. Bilder und Videos werden weder gespeichert noch hochgeladen. Das
        Mikrofon bleibt ohne zusätzliche Zustimmung aus.
      </p>

      <video
        ref={video}
        muted
        playsInline
        disablePictureInPicture
        aria-label="Lokale Kameravorschau"
        className={
          active
            ? 'aspect-video w-full max-w-md -scale-x-100 rounded-lg bg-black object-contain'
            : 'hidden'
        }
      />

      {!active ? (
        <>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={consent}
              disabled={disabled}
              onChange={(event) => setConsent(event.target.checked)}
            />
            <span>Ich erlaube die lokale Kameraauswertung für diese Aufnahme.</span>
          </label>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              checked={compensate}
              disabled={disabled}
              onChange={(event) => setCompensate(event.target.checked)}
            />
            <span>Kopfdrehung relativ zur Schulterstellung erfassen</span>
          </label>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={accelerated}
              disabled={disabled}
              onChange={(event) => setAccelerated(event.target.checked)}
            />
            Lokale Erkennung über die Grafikkarte beschleunigen (WebGL)
          </label>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={withAudio}
              disabled={disabled}
              onChange={(event) => setWithAudio(event.target.checked)}
            />
            Mikrofon und 478 Gesichtspunkte für einen lokalen Trainingsdatensatz erfassen. Die Datei
            enthält meine Stimme und Gesichtsdaten. Kein Upload.
          </label>
          {dataset && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={button}
                onClick={() => {
                  const url = URL.createObjectURL(dataset);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = 'master-training-' + crypto.randomUUID() + '.json';
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                }}
              >
                Datensatz herunterladen
              </button>
              <button type="button" className={button} onClick={() => setDataset(undefined)}>
                Datensatz verwerfen
              </button>
            </div>
          )}
          <button
            type="button"
            className={primary}
            disabled={disabled || !consent}
            onClick={() => void start()}
          >
            Kamera starten
          </button>

          <p className="text-xs opacity-70">
            Maximal {cameraDurationMs / 1000} Sekunden. Eine übernommene Aufnahme ersetzt den
            bisherigen Entwurf. Gespeichert wird erst nach deiner Bestätigung.
          </p>
        </>
      ) : (
        <>
          <output className="block text-sm tabular-nums" aria-live="off">
            {phase === 'loading'
              ? 'Kamera und lokale Modelle werden vorbereitet …'
              : `${count} / ${cameraFrameLimit} Posen · Noch ${remaining} Sekunden`}
          </output>

          {phase === 'recording' && count === 0 && (
            <p className="text-sm opacity-75">Bitte Gesicht und Schultern sichtbar halten.</p>
          )}

          <div className="flex flex-wrap gap-2">
            {phase === 'recording' && (
              <button
                type="button"
                className={primary}
                onClick={() => session.current?.finish(true)}
              >
                Stoppen und übernehmen
              </button>
            )}
            <button type="button" className={button} onClick={() => session.current?.finish(false)}>
              Aufnahme verwerfen
            </button>
          </div>
        </>
      )}

      {notice && <output className="text-sm">{notice}</output>}
      {error && (
        <p role="alert" className="text-sm text-red-500">
          {error}
        </p>
      )}
    </div>
  );
}
