import type { TrackingCoverage } from './trackingCoverage';
import t from './TrainingPanel.module.css';

function Channel({
  label,
  channel,
  samples,
}: {
  label: string;
  channel: TrackingCoverage['head'];
  samples: number;
}) {
  const { observed, resumed, longest } = channel;
  return (
    <>
      <small>
        <strong>{label}:</strong> {observed} / {samples} Messpositionen
      </small>
      <small>
        Nach einer Lücke wieder erkannt: {resumed} · Längste Lücke:{' '}
        {longest
          ? longest.first === longest.last
            ? 'Position ' + longest.first
            : 'Positionen ' + longest.first + '–' + longest.last
          : 'keine'}
      </small>
    </>
  );
}

export function TrackingReport({ coverage }: { coverage: TrackingCoverage }) {
  const { samples, head, shoulders, sceneResets } = coverage;
  return (
    <details className={t.excluded}>
      <summary>
        Bewegungserkennung · Kopf {head.observed} / {samples}
      </summary>
      <Channel label="Kopfhaltung" channel={head} samples={samples} />
      <Channel label="Beide Schultern" channel={shoulders} samples={samples} />
      <small>Neustarts der Erkennung nach Bildwechsel: {sceneResets}</small>
      <small>
        Messpositionen im ganzen Clip, ab 1, nicht jedes Videobild. Die stabilisierte Vorschau zählt
        nicht mit. Für das Sprachtraining gelten eigene Filter.
      </small>
    </details>
  );
}
