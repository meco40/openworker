import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { liveSession, type LiveSession, type LiveStatus } from '../training/liveSession';
import type { LivePose } from '../training/liveMotion';
import { liveDurationMs } from '../training/pairedCapture';
import { motionReplay, type MotionReplay } from '../training/motionReplay';
import MotionReview from './MotionReview';
import MasterHybrid from './MasterHybrid';
import { useCreatorPortrait } from '../../creator/creatorContext';
import { CreatorPreview, useMasterPreview } from '../../app-shell/navigation';
import styles from './LiveMotionStudio.module.css';

const hints = {
  loading: 'Kamera und Gesichtserkennung starten …',
  missing: 'Richte dein Gesicht zur Kamera aus.',
  neutral: 'Schau geradeaus und entspanne dein Gesicht. Halte den Mund geschlossen.',
  tracking: 'Lächle, zwinkere oder sprich langsam. Vergleiche beide Gesichter.',
};

export default function LiveMotionStudio({ onClose }: { onClose: () => void }) {
  const portrait = useCreatorPortrait();
  const creatorPreview = useContext(CreatorPreview);
  const preview = useMasterPreview();
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const live = useRef<LivePose | undefined>(undefined);
  const onPose = useCallback((pose?: LivePose) => {
    live.current = pose;
  }, []);
  const session = useRef<LiveSession | undefined>(undefined);
  const [status, setStatus] = useState<LiveStatus>();
  const [error, setError] = useState('');
  const [failed, setFailed] = useState(false);
  const [recording, setRecording] = useState<'off' | 'pending' | 'on'>('off');
  const [file, setFile] = useState<Blob>();
  const [review, setReview] = useState<MotionReplay>();
  const [mesh, setMesh] = useState(false);
  const [loading, setLoading] = useState(false);
  const [wide, setWide] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const [seconds, setSeconds] = useState(0);
  const downloaded = useRef(false);
  const recordingNow = recording === 'on';
  const failure = useCallback(() => {
    session.current?.stop();
    setFailed(true);
  }, []);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => {
      session.current?.dispose();
      modal.close();
    };
  }, []);
  useEffect(() => {
    if (!recordingNow && !file) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!downloaded.current) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [recordingNow, file]);
  useEffect(() => {
    if (!recordingNow) return;
    const start = performance.now();
    const timer = window.setInterval(
      () => setSeconds(Math.floor((performance.now() - start) / 1000)),
      250,
    );
    return () => clearInterval(timer);
  }, [recordingNow]);

  function openCamera() {
    if (!video.current || session.current) return;
    setError('');
    setStatus({ face: 'loading', fps: 0 });
    session.current = liveSession(video.current, {
      pose: onPose,
      status: setStatus,
      stop(reason) {
        session.current = undefined;
        setStatus(undefined);
        if (reason) setError(reason);
      },
      recording(state, result, message) {
        setRecording(state);
        if (state === 'pending') {
          downloaded.current = false;
          setSeconds(0);
          setError('');
        }
        if (result) {
          downloaded.current = false;
          setFile(result);
        }
        if (message) setError(message);
      },
    });
    void session.current.start();
  }

  async function inspect(blob: Blob) {
    setLoading(true);
    setError('');
    try {
      const replay = await motionReplay(blob);
      setReview(replay);
    } catch {
      setError('Für die Analyse wird eine vollständige JSON-Datei aus dem Live-Studio benötigt.');
    } finally {
      setLoading(false);
    }
  }
  function close() {
    if (
      (recordingNow || (file && !downloaded.current)) &&
      !window.confirm('Ungespeicherte Aufnahme verwerfen und Studio schließen?')
    )
      return;
    onClose();
  }
  function save(blob: Blob) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'master-motion-' + Date.now() + '.json';
    link.click();
    downloaded.current = true;
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  const tracking = status?.face === 'tracking';
  return (
    <dialog
      ref={dialog}
      className={styles.studio}
      aria-labelledby="motion-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <header>
        <h2 id="motion-title">Live Motion Studio</h2>
        <div className={styles.actions}>
          <button type="button" aria-pressed={mesh} onClick={() => setMesh(!mesh)}>
            {mesh ? 'Netz ausblenden' : 'Netz anzeigen'}
          </button>
          <button type="button" onClick={close}>
            Zurück zu Master
          </button>
        </div>
      </header>
      <div className={styles.panes}>
        <div className={styles.source} data-wide={wide}>
          {review ? (
            <MotionReview data={review} onPose={onPose} exit={() => setReview(undefined)} />
          ) : (
            <>
              <video ref={video} muted playsInline aria-label="Lokale Kameravorschau" />
              <span>
                Webcam
                {status?.fps
                  ? ' · ' + status.fps + ' FPS · ' + (status.accelerated ? 'GPU' : 'CPU')
                  : ''}
                {status?.coverage && (
                  <>
                    <br />
                    478 {status.coverage}
                  </>
                )}
              </span>
              {status && (
                <button className={styles.framing} type="button" onClick={() => setWide(!wide)}>
                  {wide ? 'Gesicht' : 'Ganzes Bild'}
                </button>
              )}
              {!status && (
                <div>
                  <strong>Deine Mimik auf dem Porträt</strong>
                  <p>
                    Die Kamera bleibt lokal. Die JSON-Datei enthält nur Messwerte für die Wiedergabe
                    hier.{creatorPreview && ' Nutze Originalvideos für das Training im Creator.'}
                  </p>
                  <button
                    type="button"
                    className={styles.primary}
                    onClick={openCamera}
                    disabled={failed || loading}
                  >
                    Kamera starten
                  </button>
                  <input
                    ref={picker}
                    type="file"
                    accept=".json,application/json"
                    hidden
                    aria-label="Lokale Messdaten"
                    onChange={(event) => {
                      const blob = event.target.files?.[0];
                      if (blob) void inspect(blob);
                      event.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={failed || loading}
                    onClick={() => (file ? void inspect(file) : picker.current?.click())}
                  >
                    {loading ? 'Wird geladen …' : file ? 'Mimik prüfen' : 'Datensatz öffnen'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
        <div className={styles.target}>
          <MasterHybrid
            developmentPreview={preview && !portrait}
            live={live}
            showMesh={mesh}
            state="idle"
            expression="neutral"
            label="Porträt · Live"
            onFailure={failure}
          />
        </div>
      </div>
      <section>
        {failed || error ? (
          <p role="alert">
            {failed
              ? 'Porträt konnte nicht geladen werden. Studio schließen und erneut öffnen.'
              : error}
          </p>
        ) : (
          <output>
            {review
              ? review.frames[0].surface
                ? 'Blau zeigt die 478 Modellpunkte, Grün die bestätigten Bildmessungen und Ocker die geschätzten Positionen. Mit Pause und Regler prüfst du einzelne Posen.'
                : 'Ältere Aufnahme mit 478 Modellpunkten. Zusätzliche Netzpunkte sind interpoliert. Für den Hals fehlen Bildmessungen.'
              : status && !tracking
                ? hints[status.face]
                : file
                  ? status
                    ? 'Aufnahme bereit. Kamera stoppen, um die Mimik zu prüfen.'
                    : 'Aufnahme bereit. Der Datensatz enthält deine Stimme und Gesichtsgeometrie.'
                  : recordingNow && tracking
                    ? '„Mama bringt frische Brötchen. Paul probiert süße Pflaumen.“ Danach lächeln und kurz pausieren.'
                    : status
                      ? hints[status.face]
                      : 'Nach dem Start kurz mit entspanntem Gesicht geradeaus schauen.'}
          </output>
        )}
        {!review && (
          <div className={styles.actions}>
            {status && (
              <button type="button" onClick={() => session.current?.stop()}>
                Kamera stoppen
              </button>
            )}
            {status && recording === 'off' && (
              <button
                type="button"
                disabled={status.face === 'loading'}
                onClick={() => session.current?.calibrate()}
              >
                Neu kalibrieren
              </button>
            )}
            {file ? (
              <>
                <button type="button" className={styles.primary} onClick={() => save(file)}>
                  Datensatz herunterladen
                </button>
                <button type="button" onClick={() => setFile(undefined)}>
                  Datensatz verwerfen
                </button>
              </>
            ) : recording === 'off' ? (
              <button
                type="button"
                className={tracking ? styles.primary : undefined}
                disabled={!tracking || failed}
                onClick={() => void session.current?.record()}
              >
                Mit Mikrofon aufnehmen
              </button>
            ) : (
              <button
                type="button"
                className={styles.record}
                onClick={() => session.current?.finish()}
              >
                {recordingNow ? 'Aufnahme stoppen · ' + seconds + ' s' : 'Mikrofon abbrechen'}
              </button>
            )}
          </div>
        )}
      </section>
      <footer>
        Nur bei Aufnahme werden Stimme und Gesichtsdaten für bis zu {liveDurationMs / 1000} Sekunden
        gespeichert. Kein Upload. Beim Tabwechsel stoppt die Kamera.
      </footer>
    </dialog>
  );
}
