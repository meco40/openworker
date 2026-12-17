import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import Image from 'next/image';
import { neutral, type Corrections } from '../master/avatar/corrections';
import MasterHybrid, { type DrawProbe } from '../master/components/MasterHybrid';
import type { MouthPreview } from './MouthStudio';
import { PreviewTiming } from './PreviewTiming';
import type { LivePose } from '../master/training/liveMotion';
import { FaceMesh } from './Mesh';
import {
  MeshStatus,
  ReferenceOverlay,
  ReferenceTools,
  type OverlayStatus,
} from './ReferenceOverlay';
import { defaultLayers, referenceX } from './meshOverlayGeometry';
import { useVideoMesh } from './useVideoMesh';
import { useCreatorPortrait, useCreatorVisible } from './creatorContext';
import { frameAt } from './project';
import type { Scan } from './scan';
import s from './Creator.module.css';
import type { SpeechModel } from '../master/avatar/speechModel';
import { Icon } from './Icon';
import { SpeechTest } from './SpeechTest';
import { ClipDiagnostics, inspectClip } from './ClipDiagnostics';
import type { Segment } from './training';

function Avatar({
  mouth,
  drawProbe,
  pose,
  profile,
  wire,
  style,
}: {
  mouth?: MouthPreview;
  pose?: LivePose;
  drawProbe: DrawProbe;
  profile: Corrections;
  wire: boolean;
  style: CSSProperties;
}) {
  const live = useRef<LivePose | undefined>(undefined);
  const portrait = useCreatorPortrait();
  const [failed, setFailed] = useState<string>();
  const fail = useCallback(() => {
    drawProbe.current?.(null);
    setFailed(portrait?.sha256);
  }, [drawProbe, portrait?.sha256]);
  useEffect(() => {
    live.current = pose;
  }, [pose]);
  if (!portrait)
    return <output>Wähle ein Porträt, um deine Aufnahmen auf ein Gesicht zu übertragen.</output>;
  if (failed && failed === portrait.sha256)
    return (
      <output>Porträt nicht darstellbar. Prüfe WebGL 2. Die Quellanalyse bleibt verfügbar.</output>
    );
  return (
    <div className={s.surface} style={style}>
      <MasterHybrid
        mouthOverride={mouth?.setup}
        drawProbe={drawProbe}
        live={live}
        corrections={profile}
        showMesh={wire}
        state="idle"
        expression="neutral"
        label="Avatar"
        onFailure={fail}
      />
    </div>
  );
}
function clock(time: number) {
  const ms = Math.round(time * 1000);
  return Math.floor(ms / 60000) + ':' + ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
}
const tabs = ['Vergleich', 'Vorher / Nachher', '3D-Netz', 'Sprechtest'];
function audioPose(pose: LivePose | undefined, lips: number[] | undefined) {
  if (!pose || !lips) return pose;
  return {
    ...pose,
    lips,
    mouth: [0, 0, 0, 0],
    asymmetry: [0, 0],
  };
}
type Props = {
  mouth?: MouthPreview;
  model?: SpeechModel;
  segment?: Segment;
  base?: boolean;
  url: string;
  scan: Scan;
  index: number;
  select: (i: number) => void;
  profile: Corrections;
};
export function Viewer({ mouth, base, url, scan, index, select, profile, model, segment }: Props) {
  const portrait = useCreatorPortrait();
  const visible = useCreatorVisible();
  const { width, height, duration, frames } = scan;
  const frame = frames[index];
  // The target photo already contains its expression. Avoid applying it twice.
  const pose =
    base && frame.pose
      ? {
          ...frame.pose,
          angles: [0, 0, 0],
          lips: [0, 0, 0, 0, 0, 0],
          gaze: [0, 0, 0, 0],
          expression: [0, 0, 0, 0],
          lids: [0, 0],
          mouth: [0, 0, 0, 0],
          asymmetry: [0, 0],
        }
      : frame.pose;
  const follow = (values: Corrections) =>
    frame.shoulders && duration
      ? {
          ...values,
          left: values.left + frame.shoulders[0],
          right: values.right + frame.shoulders[1],
        }
      : values;
  const video = useRef<HTMLVideoElement>(null);
  const beforeProbe = useRef<DrawProbe['current']>(null);
  const afterProbe = useRef<DrawProbe['current']>(null);
  const [playing, setPlaying] = useState(false);
  const [wire, setWire] = useState(!base && (!model || !scan.take?.valid));
  const [tab, setTab] = useState(0);
  const [split, setSplit] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [zoom, setZoom] = useState(model && scan.take?.valid ? 3 : 1);
  const [error, setError] = useState('');
  const [sound, setSound] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const [layers, setLayers] = useState(defaultLayers);
  const [strictFace, setStrictFace] = useState(false);
  const [pausedTime, setPausedTime] = useState<number>();
  const meshPreview = visible && duration > 0 && tab === 0 && wire;
  const liveReference = meshPreview && playing;
  const liveMesh = useVideoMesh(video, meshPreview, url, strictFace);
  // A paused preview must correspond to the indexed timestamp actually sought
  // by the player. Never show indexed landmarks over a moving reference.
  const aligned =
    duration === 0 || (pausedTime !== undefined && Math.abs(pausedTime - frame.time) < 0.008);
  const referenceFrame = liveReference
    ? liveMesh.status === 'tracking'
      ? liveMesh.frame
      : undefined
    : aligned
      ? frame
      : undefined;
  const referenceStatus: OverlayStatus = liveReference
    ? liveMesh.status === 'idle'
      ? 'waiting'
      : liveMesh.status
    : duration === 0
      ? 'photo'
      : aligned
        ? 'indexed'
        : pausedTime === undefined
          ? 'aligning'
          : 'between';
  const clip = useMemo(
    () =>
      scan.take?.rows.length === frames.length ? inspectClip(scan.take, segment, model) : undefined,
    [scan.take, frames.length, model, segment],
  );
  const row = clip?.rows[index];
  const comparable = model && row && !!clip?.valid && tab !== 2;
  const compare = comparable && !recorded;
  const prediction = compare ? clip.predictions?.[index] : undefined;
  const target = mouth?.lips
    ? audioPose(pose, mouth.lips)
    : prediction
      ? audioPose(pose, prediction)
      : pose;
  const overlay = tab === 1 && split;
  const before = compare ? 'Standard' : 'Vorher';
  const after = compare ? 'Trainiert' : 'Nachher';
  const seek = (i: number) => {
    if (!frames[i]) return;
    video.current?.pause();
    if (video.current) {
      setPausedTime(undefined);
      video.current.currentTime = frames[i].time;
    }
    select(i);
  };
  useEffect(() => {
    if (!visible && playing) video.current?.pause();
  }, [visible, playing]);
  useEffect(() => {
    const source = video.current;
    if (!playing || !source) return;
    let handle = 0;
    function step() {
      select(frameAt(frames, source!.currentTime));
      handle = requestAnimationFrame(step);
    }
    step();
    return () => cancelAnimationFrame(handle);
  }, [playing, frames, select]);
  const toggle = () => {
    const el = video.current;
    if (!el) return;
    if (playing) el.pause();
    else {
      if (index === frames.length - 1) el.currentTime = frames[0].time;
      void el.play().catch((reason) => {
        if (reason?.name !== 'AbortError') setError('Video kann nicht abgespielt werden.');
      });
    }
  };
  // Position media and its overlay in the same box. Fit the full image on
  // request, or align feature crops by the measured outer eye distance.
  function crop(source: boolean) {
    if (zoom === 0) return {};
    if (!source && !portrait) return {};
    const aspect = source ? width / height : portrait!.width / portrait!.height;
    // Indexed framing is intentionally stable while live inference starts or
    // drops out. Its coordinates are not rendered as live measurements.
    const points = source ? frame.face : portrait!.face;
    if (zoom === 1 || !points[263]) {
      const ratio = aspect;
      const initial = source ? frames[0].face : points;
      const center = initial[263] ? (initial[33].x + initial[263].x) * 0.5 : 0.5;
      const w = 'max(100cqw, ' + 100 * ratio + 'cqh)';
      return {
        width: w,
        height: 'auto',
        aspectRatio: ratio,
        bottom: 'auto',
        right: 'auto',
        left:
          'clamp(calc(100cqw - ' +
          w +
          '), calc(50cqw - ' +
          w +
          ' * ' +
          referenceX(center, source && layers.mirror) +
          '), 0px)',
        top: initial[263]
          ? 'clamp(calc(100cqh - ' +
            w +
            ' / ' +
            ratio +
            '), calc(39cqh - ' +
            w +
            ' * ' +
            ((initial[33].y + initial[263].y) * 0.5) / ratio +
            '), 0px)'
          : '0px',
      };
    }
    const mouth = zoom === 3;
    const [a, b] = mouth ? [13, 14] : [33, 263];
    const [x, y] = [(points[a].x + points[b].x) * 0.5, (points[a].y + points[b].y) * 0.5];
    const span = Math.max(0.05, Math.abs(points[33].x - points[263].x));
    const size = Math.min(1700, (mouth ? 119 : 75) / span);
    return {
      width: size + 'cqw',
      height: size / aspect + 'cqw',
      left: 50 - referenceX(x, source && layers.mirror) * size + 'cqw',
      top: 'calc(50cqh - ' + (y * size) / aspect + 'cqw)',
    };
  }
  if (tab === 3)
    return (
      <SpeechTest
        mouth={mouth?.setup}
        profile={profile}
        candidate={model}
        close={() => setTab(0)}
      />
    );
  const transform = crop(false);
  const timingMode = [
    tab === 1 ? (overlay ? 'A/B mit Trennlinie' : 'A/B') : 'Einzelansicht',
    wire ? 'Netz an' : 'Netz aus',
    speed.toLocaleString('de-DE') + '×',
  ].join(' · ');
  return (
    <>
      <div className={s.bar}>
        <fieldset className={s.tabs} aria-label="Ansicht">
          {tabs.map((name, i) => (
            <button
              key={name}
              disabled={i === 3 && !portrait}
              title={i === 3 && !portrait ? 'Zuerst ein Porträt auswählen' : undefined}
              aria-pressed={tab === i}
              onClick={() => {
                if (i === 3) {
                  video.current?.pause();
                  setPlaying(false);
                }
                setTab(i);
              }}
            >
              {name}
            </button>
          ))}
        </fieldset>
        <div className={s.viewTools}>
          {tab === 1 && (
            <button
              type="button"
              aria-pressed={split}
              onClick={() => setSplit(!split)}
              title="Beide Ansichten mit verschiebbarer Trennlinie überlagern"
            >
              <Icon name="split" /> Trennlinie
            </button>
          )}
          <label>
            Netz anzeigen
            <input
              type="checkbox"
              role="switch"
              aria-checked={wire}
              checked={wire}
              onChange={(e) => setWire(e.target.checked)}
            />
          </label>
        </div>
      </div>
      {tab === 0 && (
        <>
          <ReferenceTools
            prefs={layers}
            update={setLayers}
            show={wire}
            live={liveReference}
            faceMode={duration > 0 ? { strict: strictFace, change: setStrictFace } : undefined}
          />
          {wire && (
            <MeshStatus
              status={referenceStatus}
              frame={referenceFrame}
              reacquire={liveMesh.reacquire}
              seekSaved={() => {
                const time = pausedTime ?? frame.time;
                const prior = frameAt(frames, time);
                const next = frames[prior + 1];
                seek(
                  next && Math.abs(next.time - time) < Math.abs(frames[prior].time - time)
                    ? prior + 1
                    : prior,
                );
              }}
            />
          )}
        </>
      )}
      {duration > 0 && (
        <div className={s.audioTools}>
          <button aria-label="Ton" aria-pressed={sound} onClick={() => setSound(!sound)}>
            {sound ? 'Ton an' : 'Ton aus'}
          </button>
          <select
            aria-label="Wiedergabegeschwindigkeit"
            title="Wiedergabegeschwindigkeit"
            value={speed}
            onChange={(e) => {
              const next = Number(e.target.value);
              setSpeed(next);
              if (video.current) video.current.playbackRate = next;
            }}
          >
            {[0.25, 0.5, 0.75, 1, 1.5].map((rate) => (
              <option key={rate} value={rate}>
                {String(rate).replace('.', ',')}×
              </option>
            ))}
          </select>
          {comparable && (
            <>
              <button aria-pressed={recorded} onClick={() => setRecorded(true)}>
                Aufnahme
              </button>
              <button aria-pressed={!recorded} onClick={() => setRecorded(false)}>
                Mund aus Ton
              </button>
              <button
                title="Größter gemeinsamer Fehler der freigegebenen Bewegungen"
                onClick={() => {
                  seek(clip.worst);
                  setRecorded(false);
                  setZoom(3);
                  setTab(0);
                  setWire(false);
                }}
              >
                Größte Abweichung ↗
              </button>
            </>
          )}
        </div>
      )}
      <PreviewStage overlay={overlay} before={before} after={after}>
        <div hidden={tab !== 0} className={s.panel}>
          <div
            className={s.surface}
            data-reference-mirrored={layers.mirror}
            style={{
              ...crop(true),
              transform: layers.mirror ? 'scaleX(-1)' : undefined,
              transformOrigin: layers.mirror ? '50% 50%' : undefined,
            }}
          >
            {duration ? (
              // User-supplied local video with no associated caption file.
              // oxlint-disable-next-line jsx-a11y/media-has-caption
              <video
                aria-label="Referenzvideo"
                ref={video}
                src={url}
                muted={!sound}
                playsInline
                preload="auto"
                onLoadedData={(e) => {
                  const source = e.currentTarget;
                  if (Math.abs(source.currentTime - frame.time) > 0.001)
                    source.currentTime = frame.time;
                  else setPausedTime(source.currentTime);
                  source.playbackRate = speed;
                }}
                onSeeking={() => setPausedTime(undefined)}
                onSeeked={(e) => {
                  if (e.currentTarget.paused) setPausedTime(e.currentTarget.currentTime);
                }}
                onPlay={() => {
                  setError('');
                  setPlaying(true);
                }}
                onError={() => setError('Video kann nicht gelesen werden.')}
                onPause={(e) => {
                  setPlaying(false);
                  const source = e.currentTarget;
                  if (source.seeking) return;
                  // Keep the exact video picture on pause. The user can opt
                  // into seeking the closest indexed measurement afterwards.
                  if (tab === 0 && !source.ended) select(frameAt(frames, source.currentTime));
                  setPausedTime(source.currentTime);
                }}
                onEnded={(e) => {
                  setPlaying(false);
                  setPausedTime(e.currentTarget.currentTime);
                  select(frames.length - 1);
                }}
              />
            ) : (
              <Image
                width={width}
                height={height}
                unoptimized
                src={url}
                alt="Ausgewähltes Referenzbild"
              />
            )}
            {wire && tab === 0 && (
              <ReferenceOverlay
                width={width}
                height={height}
                frame={referenceFrame}
                prefs={layers}
                live={liveReference}
              />
            )}
          </div>
          <span>{layers.mirror ? 'Referenz · gespiegelt' : 'Referenz'}</span>
        </div>
        {tab === 1 && (
          <div className={s.panel} data-side="before">
            <Avatar
              style={transform}
              drawProbe={beforeProbe}
              mouth={mouth && { setup: null, lips: mouth.lips }}
              pose={mouth?.lips ? target : compare ? audioPose(pose, row.baseline) : pose}
              profile={follow(compare ? profile : neutral)}
              wire={wire}
            />
            <span>{before}</span>
          </div>
        )}
        {tab !== 2 ? (
          <div className={s.panel} key="target" data-side="after">
            <Avatar
              style={transform}
              drawProbe={afterProbe}
              mouth={mouth}
              pose={target}
              profile={follow(profile)}
              wire={wire}
            />
            <span>
              {mouth
                ? mouth.setup
                  ? 'Mundmodell · Vorschau'
                  : 'Standardmund'
                : tab
                  ? after
                  : compare
                    ? 'Trainiert'
                    : 'Avatar'}
            </span>
            {!frame.pose && <strong>Keine Gesichtsbewegung erkannt</strong>}
          </div>
        ) : (
          <div className={s.mesh}>
            <FaceMesh frame={frame} aspect={width / height} wire={wire} />
          </div>
        )}
      </PreviewStage>
      {clip && tab !== 2 && (
        <ClipDiagnostics
          clip={clip}
          index={index}
          seek={seek}
          frame={frame}
          width={scan.analysis?.width ?? width}
          recorded={recorded}
        />
      )}
      <fieldset className={s.transport} aria-label="Vorschausteuerung">
        <div>
          {duration > 0 && (
            <>
              <button
                aria-label="Zurück"
                title="Vorherige Messung"
                disabled={!index}
                onClick={() => seek(index - 1)}
              >
                <Icon name="prev" />
              </button>
              <button
                aria-label={playing ? 'Pause' : 'Abspielen'}
                title={playing ? 'Pause' : 'Abspielen'}
                onClick={toggle}
              >
                <Icon name={playing ? 'pause' : 'play'} />
              </button>
              <button
                aria-label="Weiter"
                title="Nächste Messung"
                disabled={index >= frames.length - 1}
                onClick={() => seek(index + 1)}
              >
                <Icon name="next" />
              </button>
            </>
          )}
          <output aria-live="off">
            {duration ? 'Messung ' + (index + 1) + ' / ' + frames.length : 'Einzelbild'}
          </output>
          <small>
            {duration
              ? clock(frame.time) + ' / ' + clock(duration)
              : width + ' × ' + height + ' px'}
          </small>
          {tab !== 2 && (
            <label>
              <Icon name="zoom" />
              <select
                aria-label="Zoom"
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
              >
                {['Gesamt', 'Porträt', 'Augen', 'Mund'].map((name, i) => (
                  <option key={name} value={i}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        {duration > 0 && (
          <input
            aria-label="Zeitleiste"
            aria-valuetext={`Messung ${index + 1} von ${frames.length}, ${clock(frame.time)}`}
            type="range"
            min={0}
            max={frames.length - 1}
            disabled={frames.length <= 1}
            value={index}
            onChange={(e) => seek(Number(e.target.value))}
          />
        )}
      </fieldset>
      {duration > 0 && tab !== 2 && (
        <PreviewTiming
          key={timingMode + after + zoom}
          mode={timingMode}
          video={video}
          views={
            tab === 1
              ? [
                  { label: before, probe: beforeProbe },
                  { label: after, probe: afterProbe },
                ]
              : [{ label: compare ? 'Trainiert' : 'Avatar', probe: afterProbe }]
          }
        />
      )}
    </>
  );
}

// Keep divider movement local: the two WebGL children keep their existing
// poses and buffers while the browser clips the already-rendered frames.
function PreviewStage({
  children,
  overlay,
  before,
  after,
}: {
  children: React.ReactNode;
  overlay: boolean;
  before: string;
  after: string;
}) {
  const [divider, setDivider] = useState(50);
  return (
    <div
      className={s.stage}
      data-split={overlay}
      style={overlay ? ({ '--divider': divider + '%' } as CSSProperties) : undefined}
    >
      {children}
      {overlay && (
        <div className={s.divider}>
          <input
            type="range"
            min={0}
            max={100}
            value={divider}
            aria-label="Vorher und nachher vergleichen"
            aria-valuetext={`${before} ${divider} %, ${after} ${100 - divider} %`}
            onChange={(e) => setDivider(e.target.valueAsNumber)}
          />
          <Icon name="split" />
        </div>
      )}
    </div>
  );
}
