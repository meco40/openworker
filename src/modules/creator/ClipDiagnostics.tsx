import { useMemo, useState } from 'react';
import { driveSpeech, outputs, type SpeechModel } from '../master/avatar/speechModel';
import { labels, type Segment, type Take } from './training';
import type { Frame } from './scan';
import { sampleTracking } from './trackingCoverage';
import { Icon } from './Icon';
import s from './Creator.module.css';

// Use the deployed profile (including jaw/teeth coupling), not the unconstrained
// candidate from training. Clip peaks are not the RMSE on the held-out set.
export function inspectClip(take: Take, segment?: Segment, model?: SpeechModel) {
  const { rows } = take;
  const [start, end] = segment ?? [0, rows.length - 1];
  const predictions = model
    ? rows.map(({ baseline, feature }) => driveSpeech(baseline, model, feature, false))
    : undefined;
  const peaks = outputs.map(() => ({ index: -1, error: -1 }));
  const gaps: number[] = [];
  let valid = 0,
    worst = -1,
    max = -1;
  rows.forEach(({ target, baseline, excluded }, index) => {
    if (end >= rows.length || index < start || index > end) return;
    if (!target || excluded) {
      const prev = rows[index - 1];
      if (index === start || prev.target || prev.excluded !== excluded) gaps.push(index);
      return;
    }
    valid++;
    let total = 0;
    const values = predictions?.[index] ?? baseline;
    outputs.forEach((channel, k) => {
      const error = Math.abs(values[channel] - target[channel]);
      if (error > peaks[k].error) peaks[k] = { index, error };
      if (model?.enabled[k]) total += error * error;
    });
    if (total > max) {
      max = total;
      worst = index;
    }
  });
  return { rows, start, end, model, predictions, peaks, gaps, valid, worst };
}

type Clip = ReturnType<typeof inspectClip>;
const decimal = (n: number) => n.toFixed(2).replace('.', ',');
const names = ['Messung', 'Standard', 'Profil'];
const colors = ['#dadce7', '#cd9af7', '#94f3cd'];

function tracePaths({ rows, predictions }: Clip, channel: number) {
  const paths = ['', '', ''];
  let missing = '',
    gap = true;
  rows.forEach(({ target, baseline, excluded }, i) => {
    const x = rows.length > 1 ? i : 0.5;
    if (!target || excluded) {
      missing += 'M' + (x - 0.5) + ',0h1v41h-1z';
      gap = true;
      return;
    }
    [target, baseline, predictions?.[i]].forEach((values, j) => {
      if (!values) return;
      // A zero-length round cap also shows isolated measurements between gaps.
      paths[j] +=
        (gap ? 'M' : 'L') + x + ',' + (39 - 37 * values[channel]).toFixed(2) + (gap ? 'h0' : '');
    });
    gap = false;
  });
  return { paths, missing };
}

export function ClipDiagnostics({
  clip,
  index,
  seek,
  frame,
  width,
  recorded,
}: {
  clip: Clip;
  index: number;
  seek: (index: number) => void;
  frame: Frame;
  width: number;
  recorded: boolean;
}) {
  const { rows, start, end, model, predictions, peaks, gaps, valid } = clip;
  const [expanded, setExpanded] = useState(!!model);
  const [choice, setChoice] = useState(() => Math.max(0, model?.enabled.indexOf(true) ?? 0));
  const [hidden, setHidden] = useState([false, false, false]);
  const channel = outputs[choice];
  const { paths, missing } = useMemo(() => tracePaths(clip, channel), [clip, channel]);
  const { target, baseline, excluded } = rows[index];
  const current = excluded ? undefined : target;
  const profile = model?.enabled[choice] || (channel === 2 && model?.enabled[0]);
  const prediction = profile ? predictions?.[index] : undefined;
  const values = [current, baseline, prediction];
  const value = (i: number) => (values[i] ? decimal(values[i][channel]) : '–');
  const reading =
    'Messung ' + value(0) + ', Standard ' + value(1) + (prediction ? ', Profil ' + value(2) : '');
  const error = current
    ? decimal(Math.abs((prediction ?? baseline)[channel] - current[channel]))
    : '–';
  const peak = peaks[choice];
  const last = rows.length - 1;
  const trimmed = start > 0 || end < last;
  if (end > last)
    return (
      <p className={s.sampleInfo}>
        Lernbereich länger als der Clip. Bitte den Bereich zurücksetzen.
      </p>
    );
  const outside = index < start || index > end;
  const nextGap = gaps.find((i) => i > index) ?? gaps[0];
  const visible = expanded && !recorded && valid > 0;
  const reason = !current ? (excluded ?? 'Keine gültige Messung') : '';
  const tracking = sampleTracking(frame);
  const mouth =
    frame.face[61] && frame.face[291]
      ? Math.abs(frame.face[61].x - frame.face[291].x) * width
      : undefined;
  return (
    <section className={s.traces} aria-label="Bewegungsverlauf">
      {visible && (
        <div className={s.legend}>
          <select
            aria-label="Bewegungskurve"
            value={choice}
            onChange={(e) => setChoice(Number(e.target.value))}
          >
            {labels.map((v, k) => (
              <option key={v} value={k}>
                {v}
                {model && !model.enabled[k] && ' · Standard'}
              </option>
            ))}
          </select>
          <span>
            Messung <b>{value(0)}</b>
          </span>
          {[1, 2].map(
            (i) =>
              values[i] && (
                <button
                  key={i}
                  type="button"
                  aria-pressed={!hidden[i]}
                  aria-label={names[i] + ' in der Kurve'}
                  title={names[i] + (hidden[i] ? ' einblenden' : ' ausblenden')}
                  style={{ color: colors[i] }}
                  onClick={() => setHidden((prev) => prev.map((v, k) => (i === k ? !v : v)))}
                >
                  {names[i]} <b>{value(i)}</b>
                </button>
              ),
          )}
          <span title="Absoluter Abstand zur Messung, Skala 0 bis 1">
            Abweichung ({prediction ? 'Profil' : 'Standard'}) <b>{error}</b>
          </span>
          <button
            type="button"
            aria-label={
              'Zum maximalen Fehler für ' + labels[choice] + ', Messung ' + (peak.index + 1)
            }
            onClick={() => seek(peak.index)}
          >
            Max. {decimal(peak.error)} ↗
          </button>
        </div>
      )}
      <div className={s.plot} data-expanded={visible}>
        <svg
          viewBox={'0 0 ' + Math.max(1, last) + ' 41'}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path d={missing} fill="#e7ac63" opacity={visible ? 0.2 : 0.9} />
          {visible &&
            paths.map(
              (d, i) =>
                !hidden[i] &&
                (i !== 2 || profile) && (
                  <path
                    key={i}
                    d={d}
                    fill="none"
                    stroke={colors[i]}
                    strokeLinecap="round"
                    strokeWidth={i === 2 ? 1.6 : 1}
                    strokeDasharray={i === 1 ? '4 3' : undefined}
                    vectorEffect="non-scaling-stroke"
                  />
                ),
            )}
          {trimmed && (
            <path
              d={
                'M0,0H' +
                Math.max(0, start - 0.5) +
                'V41H0zM' +
                last +
                ',0H' +
                Math.min(last, end + 0.5) +
                'V41H' +
                last +
                'z'
              }
              fill="#0c0e13"
              opacity="0.8"
            />
          )}
          <line
            x1={last ? index : 0.5}
            x2={last ? index : 0.5}
            y1="0"
            y2="41"
            stroke="#fff"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        {visible && (
          <input
            aria-label="Zur Messung in der Kurve springen"
            aria-valuetext={`Position ${index + 1} von ${last + 1}. ${[reading, reason, tracking].filter(Boolean).join('. ')}`}
            type="range"
            min={0}
            max={last}
            disabled={!last}
            value={index}
            onChange={(e) => seek(e.target.valueAsNumber)}
          />
        )}
      </div>
      <div className={s.clipInfo}>
        <span>
          {trimmed ? 'Lernbereich ' + (start + 1) + '–' + (end + 1) : 'Clip'} ·{' '}
          <b>
            {valid} / {end - start + 1}
          </b>{' '}
          nutzbar
        </span>
        {gaps.length > 0 && (
          <button
            type="button"
            onClick={() => seek(nextGap)}
            disabled={index === nextGap}
            title={'Ausgelassene Messung ' + (nextGap + 1)}
          >
            {gaps.length === 1 ? 'Zur Lücke' : 'Nächste Lücke'} <Icon name="out" />
          </button>
        )}
        {!recorded && valid > 0 && (
          <button type="button" aria-expanded={visible} onClick={() => setExpanded(!expanded)}>
            Kurven {visible ? '−' : '+'}
          </button>
        )}
      </div>
      <div className={s.sampleInfo}>
        {outside && <span>Außerhalb des Lernbereichs</span>}
        {reason && <strong>{reason}</strong>}
        {tracking && (
          <span>
            Clipmessung {index + 1} · {tracking}
          </span>
        )}
        {Number.isFinite(frame.yaw) && <span>Drehung {Math.round(frame.yaw!)}°</span>}
        {mouth !== undefined && Number.isFinite(mouth) && (
          <span title="Abstand der Mundwinkel im Analysebild">
            Mundbreite {Math.round(mouth)} px
          </span>
        )}
      </div>
    </section>
  );
}
