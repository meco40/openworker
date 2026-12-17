import { useState } from 'react';
import {
  defaultTrainingSettings,
  minimumRows,
  tuningMode,
  type TrainingSettings,
  type Segment,
} from './training';
import s from './Creator.module.css';
import t from './TrainingPanel.module.css';

const presets = [
  { title: 'Automatisch', settings: defaultTrainingSettings },
  { title: 'Clips ausgleichen', settings: { regularization: 'auto', weighting: 'clips' } },
  { title: 'Stärker dämpfen', settings: { regularization: 4, weighting: 'clips' } },
  { title: 'Feine Details', settings: { regularization: 0.25, weighting: 'frames' } },
] satisfies { title: string; settings: TrainingSettings }[];

const strengths = [
  { value: 'auto', label: 'Automatisch' },
  { value: 0.25, label: '0,25× · schwach' },
  { value: 1, label: '1× · Standard fest' },
  { value: 4, label: '4× · stark' },
] as const;

export const factor = (value: TrainingSettings['regularization']) =>
  value === 'auto' ? 'Auto' : String(value).replace('.', ',') + '×';

export const weightLabel = (value: TrainingSettings['weighting']) =>
  value === 'frames' ? 'je Messung' : 'je Clip';

type Props = {
  settings: TrainingSettings;
  setSettings: (next: TrainingSettings) => void;
  trainEnds: number[];
  busy: boolean;
};

export function TrainingOptions({ settings, setSettings, trainEnds, busy }: Props) {
  const { regularization, weighting } = settings;
  const preset = presets.find(
    (p) => p.settings.regularization === regularization && p.settings.weighting === weighting,
  );
  const mode = tuningMode(trainEnds, settings);
  const shortest = Math.min(...trainEnds.map((end, i) => end - (trainEnds[i - 1] ?? 0)));
  const enough = (trainEnds.at(-1) ?? 0) >= minimumRows;
  return (
    <fieldset className={t.options} disabled={busy}>
      <legend>Feinabstimmung</legend>
      <label htmlFor="creator-preset" className={t.visuallyHidden}>
        Voreinstellung
      </label>
      <select
        id="creator-preset"
        aria-describedby="creator-tuning-note"
        value={preset?.title ?? ''}
        onChange={(e) => {
          const choice = presets.find((p) => p.title === e.target.value);
          if (choice) setSettings({ ...choice.settings });
        }}
      >
        {!preset && (
          <option value="" disabled>
            Individuell
          </option>
        )}
        {presets.map(({ title }) => (
          <option key={title}>{title}</option>
        ))}
      </select>
      <small id="creator-tuning-note" aria-live="polite">
        {regularization === 'auto'
          ? !enough
            ? 'Die Automatik vergleicht drei Stärken nur an Lernmaterial.'
            : mode === 'clips'
              ? 'Die Automatik vergleicht drei Stärken an getrennten Lernclips.'
              : mode === 'blocks'
                ? 'Die Automatik vergleicht drei Stärken an zwei getrennten Lernabschnitten.'
                : 'Für den Vergleich fehlt Lernmaterial. Die Automatik verwendet 1×.'
          : regularization === 0.25
            ? 'Schwächere Dämpfung lässt mehr Details zu, kann aber auch Rauschen lernen.'
            : regularization === 4
              ? 'Stärkere Dämpfung begrenzt die Anpassung, auch bei feinen Bewegungen.'
              : 'Feste Standardstärke ohne automatischen Vergleich.'}
      </small>
      {weighting === 'clips' && trainEnds.length === 1 && (
        <small>Bei nur einem Lernclip sind beide Gewichtungen gleich.</small>
      )}
      {weighting === 'clips' && trainEnds.length > 1 && shortest < minimumRows && (
        <small className={t.warning}>
          Der kürzeste Lernclip hat nur {shortest} verwertbare Messungen, zählt aber so stark wie
          der längste.
        </small>
      )}
      <details>
        <summary>
          Einstellungen ändern{' '}
          <span>
            {factor(regularization)} · {weightLabel(weighting)}
          </span>
        </summary>
        <label htmlFor="creator-strength">Dämpfung</label>
        <select
          id="creator-strength"
          value={regularization}
          aria-describedby="creator-strength-note creator-tuning-note"
          onChange={(e) => {
            const choice = strengths.find((s) => String(s.value) === e.target.value);
            if (choice) setSettings({ ...settings, regularization: choice.value });
          }}
        >
          {strengths.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <small id="creator-strength-note">
          Je stärker die Dämpfung, desto weniger übernimmt das Profil feine Bewegungen und
          Messfehler.
        </small>
        <label htmlFor="creator-weight">Gewichtung</label>
        <select
          id="creator-weight"
          value={weighting}
          aria-describedby="creator-weight-note"
          onChange={(e) => {
            const value = e.target.value;
            if (value === 'frames' || value === 'clips')
              setSettings({ ...settings, weighting: value });
          }}
        >
          <option value="frames">Jede Messung gleich</option>
          <option value="clips">Jeder Lernclip gleich</option>
        </select>
        <small id="creator-weight-note">
          {weighting === 'frames'
            ? 'Clips mit mehr verwertbaren Messungen haben mehr Einfluss.'
            : 'Alle Lernclips erhalten denselben Anteil, unabhängig von der Länge.'}{' '}
          Die Prüfclips bleiben vom Lernen getrennt. Ihre Gewichtung und die Freigabegrenzen ändern
          sich nicht.
        </small>
      </details>
    </fieldset>
  );
}

function Boundary({
  label,
  value,
  min,
  max,
  apply,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  apply: (next: number) => void;
}) {
  // Keep partially typed values out of the training set: never invalidate
  // a pinned reference run merely by typing and cancelling a change.
  const [draft, setDraft] = useState<string>();
  const next = Number(draft);
  const invalid = draft !== undefined && (!Number.isInteger(next) || next < min || next > max);
  return (
    <label>
      {label}
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={draft ?? value}
        aria-invalid={invalid}
        aria-describedby="creator-range-hint"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setDraft(undefined);
        }}
        onBlur={() => {
          if (draft !== undefined && !invalid && next !== value) apply(next);
          setDraft(undefined);
        }}
      />
      {invalid && (
        <small className={t.warning}>
          Nur {min} bis {max}
        </small>
      )}
    </label>
  );
}

export function LearningRange({
  segment,
  last,
  frame,
  trim,
}: {
  segment?: Segment;
  last: number;
  frame: number;
  trim: (segment?: Segment) => void;
}) {
  const [start, end] = segment ?? [0, last];
  const stale = end > last;
  return (
    <details className={s.cut}>
      <summary>
        Lernbereich · {start + 1} – {end + 1}
      </summary>
      {stale ? (
        <p className={t.warning}>
          Die Aufnahme hat nur {last + 1} Messungen. Setze den Bereich mit „Alles“ zurück.
        </p>
      ) : (
        <>
          <div className={t.boundaries}>
            <Boundary
              label="Erste Messung"
              value={start + 1}
              min={1}
              max={end + 1}
              apply={(n) => trim([n - 1, end])}
            />
            <Boundary
              label="Letzte Messung"
              value={end + 1}
              min={start + 1}
              max={last + 1}
              apply={(n) => trim([start, n - 1])}
            />
          </div>
          <small id="creator-range-hint">
            Messung 1 bis {last + 1}. Gib die Nummer der Messung ein, keine Sekunden. Eingabetaste
            oder Feldwechsel übernimmt gültige Werte, Esc verwirft.
          </small>
          <p>Oder setze die Grenzen über die Zeitleiste. Prüfclips zählen immer vollständig.</p>
        </>
      )}
      <div>
        <button disabled={stale || frame > end} onClick={() => trim([frame, end])}>
          Ab hier
        </button>
        <button disabled={stale || frame < start} onClick={() => trim([start, frame])}>
          Bis hier
        </button>
        <button disabled={!segment} onClick={() => trim()}>
          Alles
        </button>
      </div>
    </details>
  );
}
