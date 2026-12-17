import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  channels,
  controls,
  neutral,
  type Channel,
  type Corrections,
} from '../master/avatar/corrections';
import { Icon } from './Icon';
import { limits, move, stepFor, type Coupling } from './correctionTools';
import p from './Inspector.module.css';
import s from './Creator.module.css';

type History = {
  initial: Corrections;
  past: Corrections[];
  profile: Corrections;
  future: Corrections[];
};
export function historyFor(profile: Corrections): History {
  return { initial: profile, past: [], profile, future: [] };
}

const groups = [
  { title: 'Kopf', keys: channels.slice(0, 3) },
  { title: 'Gesicht', keys: channels.slice(3, 8) },
  { title: 'Oberkörper', keys: channels.slice(8) },
];

const decimal = (n: number) => String(n).replace('.', ',');

function CorrectionGroup({
  title,
  changed,
  disabled,
  reset,
  children,
}: {
  title: string;
  changed: number;
  disabled: boolean;
  reset: () => void;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const id = useId();
  return (
    <section>
      <div className={s.groupHeading}>
        <h3>
          <button
            type="button"
            className={p.disclosure}
            aria-expanded={expanded}
            aria-controls={id}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name="down" />
            {title}
            {changed > 0 && (
              <span aria-hidden="true" title="Geänderte Werte">
                {changed}
              </span>
            )}
          </button>
        </h3>
        <button
          type="button"
          aria-label={title + ' zurücksetzen'}
          disabled={disabled}
          onClick={reset}
        >
          <Icon name="reset" /> Zurücksetzen
        </button>
      </div>
      <div id={id} hidden={!expanded} className={p.controls}>
        {children}
      </div>
    </section>
  );
}

function ShoulderTools({
  mode,
  setMode,
  profile,
  commit,
}: {
  mode: Coupling;
  setMode: (mode: Coupling) => void;
  profile: Corrections;
  commit: (profile: Corrections) => void;
}) {
  const { left, right } = profile;
  return (
    <div className={p.shoulders}>
      <label>
        Schultern
        <select
          value={mode}
          aria-describedby="shoulder-hint"
          onChange={(e) => setMode(e.target.value as Coupling)}
        >
          <option value="independent">Einzeln</option>
          <option value="parallel">Parallel</option>
          <option value="opposite">Gegenläufig</option>
        </select>
      </label>
      <small id="shoulder-hint">
        {mode === 'independent'
          ? 'Getrennt einstellen, Werte kopieren oder tauschen.'
          : mode === 'parallel'
            ? 'Beide gleich weit verschieben. Der Höhenunterschied bleibt erhalten.'
            : 'Eine Seite heben, die andere senken. Die mittlere Höhe bleibt erhalten.'}
      </small>
      {mode === 'independent' && (
        <div className={p.copies}>
          <button
            type="button"
            disabled={left === right}
            aria-label="Linke Schulter nach rechts kopieren"
            onClick={() => commit({ ...profile, right: left })}
          >
            L → R
          </button>
          <button
            type="button"
            disabled={left === right}
            aria-label="Rechte Schulter nach links kopieren"
            onClick={() => commit({ ...profile, left: right })}
          >
            R → L
          </button>
          <button
            type="button"
            disabled={left === right}
            aria-label="Schulterwerte tauschen"
            onClick={() => commit({ ...profile, left: right, right: left })}
          >
            Tauschen
          </button>
        </div>
      )}
    </div>
  );
}

export function Inspector({
  history,
  change,
  apply,
  canApply = true,
  notice,
  mouthStudio,
}: {
  history: History;
  change: (value: History) => void;
  apply: () => void;
  canApply?: boolean;
  notice: string;
  mouthStudio?: ReactNode;
}) {
  const { initial, past, profile, future } = history;
  const [mode, setMode] = useState<Coupling>('independent');
  const [coarse, setCoarse] = useState(false);
  const [buttons, setButtons] = useState(false);
  const changed = channels.filter((key) => profile[key] !== initial[key]);
  const start = useRef<{ drag?: History; click?: History }>({});
  // Keep the text separate while typing a sign or decimal. Live preview still
  // updates immediately; one field edit (like one drag) is one undo step.
  const [draft, setDraft] = useState<{ key: Channel; text: string; from: History }>();
  function commit(next: Corrections, from: History = history) {
    if (channels.every((k) => from.profile[k] === next[k])) {
      if (history !== from) change(from);
      return;
    }
    change({ initial, past: [...from.past.slice(-79), from.profile], profile: next, future: [] });
  }
  function adjust(key: Channel, value: number, from = start.current.drag ?? history) {
    if (!Number.isFinite(value)) return;
    commit(move(from.profile, key, value, mode), from);
  }
  function undo() {
    if (past.length)
      change({
        initial,
        past: past.slice(0, -1),
        profile: past[past.length - 1],
        future: [profile, ...future],
      });
  }
  function redo() {
    if (future.length)
      change({ initial, past: [...past, profile], profile: future[0], future: future.slice(1) });
  }
  // Keep the native fine step even in coarse mode: changing the HTML step
  // would silently snap an existing decimal slider to another value.
  function onControlKey(e: KeyboardEvent<HTMLInputElement>, key: Channel) {
    if (e.altKey) return;
    const field = e.currentTarget.type === 'number';
    if (e.ctrlKey || e.metaKey) {
      // Text input keeps its native editing shortcuts.
      const shortcut = e.key.toLowerCase();
      if (field || (shortcut !== 'z' && shortcut !== 'y')) return;
      e.preventDefault();
      if (shortcut === 'y' || e.shiftKey) redo();
      else undo();
      return;
    }
    const direction =
      e.key === 'ArrowUp' || (!field && e.key === 'ArrowRight')
        ? 1
        : e.key === 'ArrowDown' || (!field && e.key === 'ArrowLeft')
          ? -1
          : 0;
    if (!direction) return;
    e.preventDefault();
    const from = field && draft?.key === key ? draft.from : history;
    const next = move(
      from.profile,
      key,
      profile[key] + direction * stepFor(key, coarse !== e.shiftKey),
      mode,
    );
    if (field) setDraft({ key, text: String(next[key]), from });
    commit(next, from);
  }
  return (
    <aside className={s.inspector + ' ' + p.panel} aria-label="Korrekturen">
      <div className={s.heading}>
        <h2>Feineinstellungen</h2>
        <button
          type="button"
          title="Rückgängig (Strg+Z)"
          aria-label="Rückgängig"
          disabled={!past.length}
          onClick={undo}
        >
          <Icon name="undo" />
        </button>
        <button
          type="button"
          title="Wiederholen (Strg+Y)"
          aria-label="Wiederholen"
          disabled={!future.length}
          onClick={redo}
        >
          <Icon name="redo" />
        </button>
        <button
          type="button"
          title="Alle auf null setzen"
          aria-label="Zurücksetzen"
          disabled={channels.every((key) => profile[key] === 0)}
          onClick={() => commit(neutral)}
        >
          <Icon name="reset" />
        </button>
      </div>
      <div className={s.groups}>
        <div className={p.tools}>
          <fieldset className={p.steps} aria-label="Schrittweite">
            <button type="button" aria-pressed={!coarse} onClick={() => setCoarse(false)}>
              Fein
            </button>
            <button type="button" aria-pressed={coarse} onClick={() => setCoarse(true)}>
              Grob
            </button>
            <button
              type="button"
              aria-pressed={buttons}
              aria-label="Schritttasten"
              title="Zusätzliche Tasten zum Erhöhen, Verringern und Zurücksetzen"
              onClick={() => setButtons(!buttons)}
            >
              ± Tasten
            </button>
          </fieldset>
          <small id="step-hint" className={p.stepHint}>
            <span>{coarse ? '1° · 1 px · 5 %' : '0,1° · 0,1 px · 1 %'}</span>
            <span>Umschalt + Pfeil: {coarse ? 'fein' : 'grob'}</span>
          </small>
          <details className={p.changes} data-active={changed.length > 0}>
            <summary>
              Seit dem Laden · {changed.length} von {channels.length} geändert
            </summary>
            <ul aria-label="Änderungen gegenüber dem geladenen Profil">
              {!changed.length && (
                <li>
                  <small>Alle Werte entsprechen dem geladenen Profil.</small>
                </li>
              )}
              {changed.map((key) => (
                <li key={key}>
                  {controls[key][0]}
                  <span>
                    {decimal(initial[key])} → {decimal(profile[key])} {controls[key][2]}
                  </span>
                </li>
              ))}
            </ul>
            <button type="button" disabled={!changed.length} onClick={() => commit(initial)}>
              <Icon name="undo" /> Ausgangswerte wiederherstellen
            </button>
          </details>
        </div>
        {mouthStudio}
        {groups.map(({ title, keys }) => (
          <CorrectionGroup
            key={title}
            title={title}
            changed={keys.filter((key) => changed.includes(key)).length}
            disabled={keys.every((key) => profile[key] === 0)}
            reset={() => {
              const next = { ...profile };
              for (const key of keys) next[key] = 0;
              commit(next);
            }}
          >
            {keys.includes('left') && (
              <ShoulderTools mode={mode} setMode={setMode} profile={profile} commit={commit} />
            )}
            {keys.map((key) => {
              const [name, , unit] = controls[key];
              const { min, max } = limits(profile, key, mode);
              const step = stepFor(key, coarse);
              const fixed = min === max;
              const field = draft?.key === key ? draft : undefined;
              const limited =
                field &&
                field.text !== '' &&
                (Number(field.text) > max || Number(field.text) < min);
              return (
                <div key={key} className={p.row} data-changed={profile[key] !== initial[key]}>
                  <div className={s.control}>
                    <label htmlFor={'slider-' + key}>{name}</label>
                    <input
                      id={'slider-' + key}
                      type="range"
                      title={
                        min <= 0 && max >= 0
                          ? 'Doppelklick zum Zurücksetzen'
                          : 'Null nur im Modus „Einzeln“ erreichbar'
                      }
                      aria-describedby="step-hint"
                      aria-valuetext={decimal(profile[key]) + ' ' + unit}
                      onMouseDown={(e) => {
                        // The first click already moves a native range. A double
                        // click must undo to the position before that move.
                        if (e.detail === 1) start.current.click = start.current.drag ?? history;
                      }}
                      onDoubleClick={() => {
                        const first = start.current.click ?? history;
                        if (min <= 0 && max >= 0) adjust(key, 0, first);
                        else if (first !== history) change(first);
                        start.current = {};
                      }}
                      onKeyDown={(e) => onControlKey(e, key)}
                      min={min}
                      disabled={fixed}
                      max={max}
                      step={stepFor(key, false)}
                      value={profile[key]}
                      onPointerDown={() => {
                        start.current.drag = history;
                      }}
                      onPointerUp={() => {
                        start.current.drag = undefined;
                      }}
                      onPointerCancel={() => {
                        if (start.current.drag && start.current.drag !== history)
                          change(start.current.drag);
                        start.current = {};
                      }}
                      onBlur={() => {
                        start.current = {};
                      }}
                      onChange={(e) => {
                        const value = e.target.valueAsNumber;
                        const snap = coarse && value !== min && value !== max;
                        adjust(key, snap ? Math.round(value / step) * step : value);
                      }}
                    />
                    <label>
                      <input
                        aria-label={name + ' Wert'}
                        type="number"
                        step={stepFor(key, false)}
                        min={min}
                        disabled={fixed}
                        max={max}
                        title={`${decimal(min)} bis ${decimal(max)} ${unit} · Esc zum Verwerfen`}
                        aria-invalid={!!limited}
                        aria-describedby={limited ? 'limit-' + key : 'step-hint'}
                        value={field?.text ?? profile[key]}
                        onChange={(e) => {
                          const from = field?.from ?? history;
                          setDraft({ key, text: e.target.value, from });
                          adjust(key, e.target.valueAsNumber, from);
                        }}
                        onBlur={() => {
                          if (field && !field.text && history !== field.from) change(field.from);
                          setDraft(undefined);
                        }}
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter' && e.key !== 'Escape') return onControlKey(e, key);
                          e.preventDefault();
                          if (e.key === 'Escape' && field?.text && history !== field.from)
                            change(field.from);
                          e.currentTarget.blur();
                        }}
                      />
                      {unit}
                    </label>
                  </div>
                  {limited && (
                    <small className={p.warning} id={'limit-' + key}>
                      Bereich: {decimal(min)} bis {decimal(max)} {unit}. Vorschau:{' '}
                      {decimal(profile[key])} {unit}. Esc verwirft.
                    </small>
                  )}
                  {buttons && (
                    <div className={p.nudges}>
                      {([-1, 1] as const).map((direction) => (
                        <button
                          key={direction}
                          type="button"
                          aria-label={
                            name +
                            ' um ' +
                            decimal(step) +
                            ' ' +
                            unit +
                            (direction === 1 ? ' erhöhen' : ' verringern')
                          }
                          disabled={direction === 1 ? profile[key] >= max : profile[key] <= min}
                          onClick={() => adjust(key, profile[key] + direction * step, history)}
                        >
                          <Icon name={direction === 1 ? 'plus' : 'minus'} />
                          {decimal(step)} {unit}
                        </button>
                      ))}
                      <button
                        type="button"
                        aria-label={name + ' auf null setzen'}
                        disabled={profile[key] === 0 || min > 0 || max < 0}
                        onClick={() => adjust(key, 0, history)}
                      >
                        Null
                      </button>
                    </div>
                  )}
                  {fixed && key === 'left' && (
                    <small>Beide am Anschlag. Wähle „Einzeln“, um den Abstand zu ändern.</small>
                  )}
                </div>
              );
            })}
          </CorrectionGroup>
        ))}
      </div>
      <footer>
        <output aria-live="polite">{notice || 'Avatarprofil · nur in diesem Browser'}</output>
        <button type="button" className={s.primary} disabled={!canApply} onClick={apply}>
          Profil in Master anwenden
          <Icon name="arrow" />
        </button>
      </footer>
    </aside>
  );
}
