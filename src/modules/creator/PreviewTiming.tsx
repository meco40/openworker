import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { DrawProbe } from '../master/components/MasterHybrid';
import { observePreview, type TimingReport } from './drawTiming';
import s from './PreviewTiming.module.css';

function number(value: number | undefined) {
  return value === undefined ? '–' : value.toLocaleString('de-DE', { maximumFractionDigits: 2 });
}

type Props = {
  video: RefObject<HTMLVideoElement | null>;
  views: { label: string; probe: DrawProbe }[];
  mode: string;
};

export function PreviewTiming({ video, views, mode }: Props) {
  const session = useRef<ReturnType<typeof observePreview>>(null);
  const [seconds, setSeconds] = useState(10);
  const [phase, setPhase] = useState<'idle' | 'armed' | 'running'>('idle');
  const [result, setResult] = useState<TimingReport | string>();
  useLayoutEffect(() => () => session.current?.dispose(), []);
  function start() {
    if (!video.current || session.current) return;
    setResult(undefined);
    setPhase('armed');
    session.current = observePreview(
      video.current,
      views.map((view) => view.probe),
      seconds,
      () => setPhase('running'),
      (report) => {
        session.current = null;
        setResult(report);
        setPhase('idle');
      },
    );
  }
  const status =
    phase === 'armed'
      ? 'Bereit · Video abspielen'
      : phase === 'running'
        ? 'Messung läuft · max. ' + seconds + ' s'
        : result && typeof result !== 'string'
          ? number(result.seconds) + ' s gemessen'
          : mode;
  return (
    <details className={s.timing}>
      <summary>
        Vorschau messen <output>{status}</output>
      </summary>
      <div className={s.controls}>
        <label>
          Messdauer
          <select
            value={seconds}
            disabled={phase !== 'idle'}
            onChange={(e) => setSeconds(Number(e.target.value))}
          >
            {[5, 10, 15].map((n) => (
              <option key={n} value={n}>
                {n} s
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={phase === 'idle' ? start : () => session.current?.stop()}>
          {phase === 'idle' ? 'Messung starten' : 'Messung stoppen'}
        </button>
      </div>
      <p>
        Gemessen wird, wie lange der Browser zum Senden der Zeichenbefehle braucht. Die Rechenzeit
        der Grafikkarte und die sichtbaren Bilder pro Sekunde werden nicht erfasst. Pause, Spulen
        oder Nachladen beenden die Messung.
      </p>
      {typeof result === 'string' ? (
        <output>{result}</output>
      ) : result ? (
        <>
          <p>
            {mode} · {result.browser}
          </p>
          <div className={s.views}>
            {result.views.map((stats, i) => (
              <section key={views[i].label} aria-label={'Vorschau messen ' + views[i].label}>
                <h3>{views[i].label}</h3>
                {stats ? (
                  <>
                    <p>
                      {stats.sizes} px · {stats.count} Aufrufe
                    </p>
                    <dl>
                      <dt>Aufrufe/s</dt>
                      <dd>{number(stats.rate)}</dd>
                      <dt>Dauer (Median)</dt>
                      <dd>{number(stats.median)} ms</dd>
                      <dt>Dauer (95 %)</dt>
                      <dd>{number(stats.p95)} ms</dd>
                      <dt>Abstand (95 %)</dt>
                      <dd>{number(stats.gap95)} ms</dd>
                    </dl>
                  </>
                ) : (
                  <p>Keine Zeichenbefehle erfasst.</p>
                )}
              </section>
            ))}
          </div>
          <p>
            Der Median ist die Mitte der sortierten Zeiten. Der Abstand misst, wie viel Zeit
            zwischen zwei abgeschlossenen Aufrufen vergeht. Höchstens 5 % der Messwerte
            überschreiten die angezeigte 95-%-Grenze. Sie erscheint ab 20 Messwerten, die Aufrufe
            pro Sekunde ab 0,5 s und zwei Aufrufen.
          </p>
        </>
      ) : null}
    </details>
  );
}
