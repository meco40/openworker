import { useEffect, useId, useRef } from 'react';
import {
  drawReference,
  faceAvailability,
  referenceRaster,
  type ReferenceLayers,
} from './meshOverlayGeometry';
import type { Frame } from './scan';
import type { VideoMeshStatus } from './videoTracking';
import s from './ReferenceOverlay.module.css';

export type OverlayStatus =
  | Exclude<VideoMeshStatus, 'idle'>
  | 'indexed'
  | 'photo'
  | 'aligning'
  | 'between'
  | 'waiting'
  | 'holding';

export function ReferenceOverlay({
  frame,
  width,
  height,
  prefs,
  live,
}: {
  frame?: Frame;
  width: number;
  height: number;
  prefs: ReferenceLayers;
  live: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [w, h] = referenceRaster(width, height);
  useEffect(() => {
    // JSDOM can render the accessible controls but has no browser canvas.
    if (typeof CanvasRenderingContext2D === 'undefined') return;
    const ctx = ref.current?.getContext('2d');
    if (ctx) drawReference(ctx, w, h, frame, prefs, live);
  }, [frame, w, h, prefs, live]);
  return (
    <canvas
      aria-hidden="true"
      hidden={!frame}
      className={s.overlay}
      width={w}
      height={h}
      ref={ref}
    />
  );
}

const captions: Record<OverlayStatus, string> = {
  photo: 'Foto',
  indexed: 'Gespeicherte Messung',
  aligning: 'Pause · gespeicherte Messung wird geladen',
  between: 'Pause · kein gespeicherter Messpunkt an dieser Stelle',
  waiting: 'Live-Tracking wartet auf den ersten Videoframe',
  loading: 'Live-Tracking startet',
  tracking: 'Live-Tracking',
  missing: 'Live-Tracking · kein Gesicht erkannt',
  ambiguous: 'Mehrere Gesichter erkannt · Netz ausgeblendet',
  interrupted: 'Zuordnung unterbrochen · Netz ausgeblendet',
  holding: 'Live-Tracking · Gesicht kurz verdeckt, Netz ausgeblendet',
  unsupported: 'Live-Tracking in diesem Browser nicht verfügbar',
  error: 'Live-Tracking nicht verfügbar · gespeicherte Messungen in der Pause',
};

export function MeshStatus({
  status,
  frame,
  seekSaved,
  reacquire,
}: {
  status: OverlayStatus;
  frame?: Frame;
  seekSaved: () => void;
  reacquire: () => void;
}) {
  const statusRef = useRef<HTMLOutputElement>(null);
  const id = useId();
  const availability = faceAvailability(frame);
  const hasFrame = status === 'photo' || status === 'indexed' || status === 'tracking';
  return (
    <div className={s.statusRow}>
      <output
        ref={statusRef}
        tabIndex={-1}
        aria-atomic="true"
        className={s.status}
        data-status={status}
        data-face={availability}
      >
        <span id={id}>
          {captions[status]}
          {hasFrame &&
            (availability === 'inside'
              ? ' · Gesicht im Bild'
              : availability === 'partial'
                ? ' · Gesicht teilweise außerhalb des Bildes'
                : ' · kein Gesicht erkannt')}
        </span>
      </output>
      {status === 'between' && (
        <button type="button" onClick={seekSaved}>
          Zur gespeicherten Messung
        </button>
      )}
      {status === 'interrupted' && (
        <button
          type="button"
          aria-describedby={id}
          onClick={() => {
            // The action disappears when tracking restarts. Preserve focus
            // in the keyboard flow and announce the new tracking state.
            statusRef.current?.focus({ preventScroll: true });
            reacquire();
          }}
        >
          Neu erfassen
        </button>
      )}
    </div>
  );
}

export function ReferenceTools({
  prefs,
  update,
  show,
  live,
  faceMode,
}: {
  prefs: ReferenceLayers;
  update: (next: ReferenceLayers) => void;
  show: boolean;
  live: boolean;
  faceMode?: { strict: boolean; change: (strict: boolean) => void };
}) {
  const faceModeHint = useId();
  const set = <K extends keyof ReferenceLayers>(key: K, value: ReferenceLayers[K]) =>
    update({ ...prefs, [key]: value });
  const targets = [
    ['extras', 'Zusatzanker'],
    ['neck', 'Halsnetz'],
    ['body', 'Körper und Silhouette'],
  ] as const;
  return (
    <details className={s.tools}>
      <summary>Messnetz &amp; Spiegelung</summary>
      <div>
        <label>
          Gesichtsdetails
          <select
            value={prefs.face}
            disabled={!show}
            onChange={(e) => {
              const mode = e.target.value;
              if (mode === 'contour' || mode === 'mesh' || mode === 'points') set('face', mode);
            }}
          >
            <option value="contour">Konturen</option>
            <option value="mesh">Dreiecksnetz</option>
            <option value="points">Messpunkte</option>
          </select>
        </label>
        <label>
          Deckkraft <output>{prefs.opacity} %</output>
          <input
            type="range"
            min={20}
            max={100}
            step={5}
            value={prefs.opacity}
            disabled={!show}
            aria-label="Deckkraft des Messnetzes"
            aria-valuetext={prefs.opacity + ' Prozent'}
            onChange={(e) => set('opacity', e.currentTarget.valueAsNumber)}
          />
        </label>
        <fieldset aria-label="Ebenen des Messnetzes" disabled={!show || live} className={s.layers}>
          {targets.map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={prefs[key]}
                onChange={(e) => set(key, e.target.checked)}
              />
              {label}
            </label>
          ))}
        </fieldset>
        {faceMode && (
          <label>
            <input
              type="checkbox"
              checked={faceMode.strict}
              disabled={!show}
              aria-describedby={faceModeHint}
              onChange={(e) => faceMode.change(e.currentTarget.checked)}
            />
            Bei mehreren Gesichtern stoppen
          </label>
        )}
        <label>
          <input
            type="checkbox"
            checked={prefs.mirror}
            onChange={(e) => set('mirror', e.target.checked)}
          />
          Referenz spiegeln
        </label>
        <small>
          {show
            ? live
              ? 'Live: nur das aktuelle Gesicht. Zusatzanker, Hals und Körper sind in gespeicherten Messungen sichtbar.'
              : 'Blau: Gesichtspunkte. Grün: bestätigte Zusatzanker und Körpermessung. Ocker gestrichelt: geschätztes Halsraster.'
            : 'Schalte „Netz anzeigen“ für die Messebenen ein.'}{' '}
          Spiegelung ändert nur die Referenzvorschau, nicht Messwerte, Avatar oder Export.
        </small>
        {faceMode && (
          <small id={faceModeHint}>
            Nur für Live-Tracking. Bei mehreren erkannten Gesichtern blendet die Option das Netz
            aus. Wenn wieder genau eines sichtbar ist, kannst du es neu erfassen. Das ist keine
            Identitätsprüfung.
          </small>
        )}
      </div>
    </details>
  );
}
