import { useEffect, useRef, type RefObject } from 'react';
import type { AvatarExclusion } from './avatarDatasetFormat';
import s from './AvatarRangeTimeline.module.css';

const seconds = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 6 });
export const stamp = (us: number) => seconds.format(us / 1e6);
export const rangeValue = (text: string) => (text.trim() ? Math.round(Number(text) * 1e6) : NaN);
export const describe = (range: AvatarExclusion) =>
  stamp(range.startUs) + ' bis ' + stamp(range.endUs) + ' s';

function seek(player: HTMLVideoElement | null, us: number) {
  if (!player || player.readyState < 1 || player.error) return;
  if (!player.paused) player.pause();
  player.currentTime = us / 1e6;
}

export function AvatarRangeTimeline<T extends AvatarExclusion>({
  kind,
  durationUs,
  video,
  entries,
  label,
  edit,
  startUs,
  endUs,
  select,
}: {
  kind: 'Markierung' | 'Lernausschluss';
  durationUs: number;
  video: RefObject<HTMLVideoElement | null>;
  entries: readonly T[];
  label: (entry: T) => string;
  edit: (entry: T) => void;
  startUs: number;
  endUs: number;
  select: (start: string, end: string) => void;
}) {
  const playhead = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const player = video.current;
    const line = playhead.current;
    if (!player || !line) return;
    const sync = () => {
      const progress = (player.currentTime * 1e6) / durationUs;
      line.style.left = Math.min(1, progress) * 100 + '%';
    };
    sync();
    player.addEventListener('timeupdate', sync);
    player.addEventListener('seeked', sync);
    return () => {
      player.removeEventListener('timeupdate', sync);
      player.removeEventListener('seeked', sync);
    };
  }, [video, durationUs]);

  const start = Number.isFinite(startUs) ? startUs : 0;
  const end = Number.isFinite(endUs) ? endUs : durationUs;
  const percent = (us: number) => (us / durationUs) * 100 + '%';
  const span = (a: number, b: number) => ({ left: percent(a), width: percent(b - a) });
  // Simultaneous cues need separate rows so each remains selectable.
  const ends: number[] = [];
  const bars = [...entries]
    .sort((a, b) => a.startUs - b.startUs)
    .map((entry) => {
      const free = ends.findIndex((end) => end <= entry.startUs);
      const row = free < 0 ? ends.length : free;
      ends[row] = entry.endUs;
      const name = label(entry);
      const title = name + ' · ' + describe(entry);
      return (
        <button
          key={title}
          type="button"
          title={title}
          aria-label={'Zeitleiste · ' + title}
          style={{ ...span(entry.startUs, entry.endUs), top: row * 28 }}
          onClick={() => {
            seek(video.current, entry.startUs);
            edit(entry);
          }}
        >
          <span>{name}</span>
        </button>
      );
    });

  function handle(edge: 'Start' | 'Ende', us: number) {
    return (
      <input
        type="range"
        aria-label={kind + ' · ' + edge}
        aria-valuetext={stamp(us) + ' s'}
        min={0}
        max={durationUs}
        step="any"
        value={us}
        onChange={(event) => {
          const next = Math.round(event.currentTarget.valueAsNumber);
          select(
            String((edge === 'Start' ? next : start) / 1e6),
            String((edge === 'Ende' ? next : end) / 1e6),
          );
          seek(video.current, next);
        }}
      />
    );
  }

  return (
    <div className={s.timeline} data-kind={kind}>
      <small className={s.scale}>
        <span>0 s</span>
        <span>{stamp(durationUs / 2)} s</span>
        <span>{stamp(durationUs)} s</span>
      </small>
      <div className={s.track}>
        {startUs >= 0 && startUs < endUs && endUs <= durationUs && (
          <span className={s.selection} style={span(startUs, endUs)} />
        )}
        {handle('Start', start)}
        {handle('Ende', end)}
        <span className={s.playhead} ref={playhead} />
      </div>
      {bars.length > 0 && (
        <div className={s.bars} style={{ height: ends.length * 28 }}>
          {bars}
        </div>
      )}
      <small>
        Oben den Start ziehen, unten das Ende.{bars.length > 0 && ' Balken zum Bearbeiten wählen.'}
      </small>
    </div>
  );
}
