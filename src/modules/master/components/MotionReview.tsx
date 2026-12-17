import { useEffect, useMemo, useRef, useState } from 'react';
import type { LivePose } from '../training/liveMotion';
import { surfaceEdges } from '../training/surfaceEdges';
import { nativeCount, total, coverage } from '../training/surface';
import type { MotionReplay, PoseFrame } from '../training/motionReplay';
import styles from './LiveMotionStudio.module.css';

// Keep the full movement range in view without re-centering each frame.
function bounds(frames: PoseFrame[], aspect: number) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity;
  for (const { xyz, surface } of frames) {
    for (const values of [xyz, surface?.xyc]) {
      if (!values) continue;
      for (let i = 0; i < values.length; i += 3) {
        left = Math.min(left, values[i]);
        right = Math.max(right, values[i]);
        top = Math.min(top, values[i + 1]);
        bottom = Math.max(bottom, values[i + 1]);
      }
    }
  }
  return {
    cx: (left + right) * 0.5,
    cy: (top + bottom) * 0.5,
    scale: Math.min(
      740 / Math.max(0.1, (right - left) * aspect),
      720 / Math.max(0.1, bottom - top),
    ),
  };
}

function draw(
  canvas: HTMLCanvasElement,
  { xyz, surface }: PoseFrame,
  aspect: number,
  { cx, cy, scale }: ReturnType<typeof bounds>,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, 800, 860);
  const data = surface ? xyz.concat(surface.xyc) : xyz;
  const x = (i: number) => 400 + (data[i * 3] - cx) * scale * aspect;
  const y = (i: number) => 470 + (data[i * 3 + 1] - cy) * scale;
  const count = surface ? total : nativeCount;
  ctx.beginPath();
  for (let k = 0; k < surfaceEdges.length; k += 2) {
    const a = surfaceEdges[k],
      b = surfaceEdges[k + 1];
    if (a >= count || b >= count) continue;
    ctx.moveTo(x(a), y(a));
    ctx.lineTo(x(b), y(b));
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#6fb8c253';
  ctx.stroke();
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = i < nativeCount ? '#85c9ff' : data[3 * i + 2] > 0 ? '#62ffd1' : '#eab77280';
    ctx.beginPath();
    ctx.arc(x(i), y(i), 2.3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.strokeStyle = '#88ffda';
  ctx.lineWidth = 2.8;
  ctx.lineJoin = 'round';
  for (const line of [
    [33, 160, 159, 158, 133, 153, 145, 144, 33],
    [362, 385, 386, 387, 263, 373, 374, 380, 362],
    [70, 63, 105, 66, 107],
    [336, 296, 334, 293, 300],
    [61, 185, 40, 37, 0, 267, 270, 409, 291, 375, 321, 405, 17, 181, 91, 146, 61],
    [78, 81, 13, 311, 308, 402, 14, 178, 78],
    [469, 470, 471, 472, 469],
    [474, 475, 476, 477, 474],
  ]) {
    ctx.beginPath();
    for (const i of line) ctx.lineTo(x(i), y(i));
    ctx.stroke();
  }
}

export default function MotionReview({
  data,
  onPose,
  exit,
}: {
  data: MotionReplay;
  onPose: (pose?: LivePose) => void;
  exit: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const { frames, aspect } = data;
  const frame = frames[index];
  const view = useMemo(() => bounds(frames, aspect), [frames, aspect]);
  const cursor = useRef(0);
  useEffect(() => {
    onPose({ ...frame.pose, time: Infinity });
    if (canvas.current) draw(canvas.current, frame, aspect, view);
    cursor.current = index;
    return () => {
      onPose();
    };
  }, [frame, view, index, aspect, onPose]);
  useEffect(() => {
    if (!playing) return;
    let i = cursor.current;
    const start = performance.now() - frames[i].time;
    let id = 0;
    const tick = (now: number) => {
      while (i + 1 < frames.length && frames[i + 1].time <= now - start) i++;
      setIndex(i);
      if (i === frames.length - 1) setPlaying(false);
      else id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [playing, frames]);
  return (
    <section className={styles.review} aria-label="Mimik prüfen">
      <span>
        478 {frame.surface ? coverage(frame.surface) : 'Punkte'} · {(frame.time / 1000).toFixed(2)}{' '}
        s
      </span>
      <canvas width={800} height={860} ref={canvas} aria-label="Gemessene Gesichtspunkte" />
      <input
        type="range"
        min={0}
        max={frames.length - 1}
        aria-label="Messung"
        value={index}
        onChange={(event) => {
          setPlaying(false);
          setIndex(Number(event.target.value));
        }}
      />
      <div className={styles.actions}>
        <button
          type="button"
          onClick={() => {
            if (index === frames.length - 1) setIndex(0);
            setPlaying(!playing);
          }}
        >
          {playing ? 'Pause' : index === frames.length - 1 ? 'Wiederholen' : 'Fortsetzen'}
        </button>
        <button type="button" onClick={exit}>
          Zurück zur Kamera
        </button>
      </div>
    </section>
  );
}
