import { useCallback, useEffect, useRef, useState } from 'react';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import {
  defaultTuning,
  parseMouth,
  saveMouth,
  watchMouth,
  type MouthSetup,
} from '../master/avatar/mouthModel';
import { useCreatorPortrait, useCreatorScope } from './creatorContext';
import { Icon } from './Icon';
import p from './Inspector.module.css';
import s from './MouthStudio.module.css';

const shapes = [
  { title: 'Aufnahme', lips: undefined },
  { title: 'M · B · P', lips: [0, 0, 0, 0, 0, 0] },
  { title: 'A', lips: [0.87, 0.12, 0.32, 0.05, 0.22, 0.21] },
  { title: 'O', lips: [0.62, 0.95, 0.03, 0, 0, 0.03] },
  { title: 'Lächeln', lips: [0.46, 0, 0.95, 0.94, 0.88, 0.61] },
];
const controls = [
  ['blend', 'Anteil', 0, 100],
  ['opening', 'Öffnung', 60, 140],
  ['teeth', 'Zahnansicht', 0, 160],
  ['width', 'Breite', 85, 115],
  ['offsetY', 'Höhe', -8, 8],
] as const;

async function sha256(file: Blob) {
  if (!crypto.subtle) throw Error('Die lokale Dateiprüfung ist nicht verfügbar.');
  const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function readMouth(file: File, expected?: string, portrait?: File) {
  if (!portrait) throw Error('Wähle zuerst ein Porträt aus.');
  if (file.size > 850000) throw Error('Modell zu groß. Wähle die Datei mit der Endung .bcmouth.');
  if (expected !== undefined && (await sha256(file)) !== expected)
    throw Error('Modell und Prüfbericht stammen aus unterschiedlichen Läufen.');
  const model = parseMouth(await file.text());
  if (model.reference !== (await sha256(portrait)))
    throw Error('Das Mundmodell passt nicht zum gewählten Porträt. Wähle das erste Lernfoto aus.');
  return { model, tuning: defaultTuning };
}

type StudioState = {
  active: MouthSetup | null;
  draft?: MouthSetup;
  shape: number;
  baseline: boolean;
  open: boolean;
};

export function useMouthStudio() {
  const portrait = useCreatorPortrait();
  const scope = useCreatorScope();
  const hash = portrait?.sha256;
  const initial = { owner: { scope, hash }, active: null, shape: 0, baseline: false, open: false };
  const [stored, setState] = useState<StudioState & { owner: typeof initial.owner }>(initial);
  const state: typeof stored =
    stored.owner.scope === scope && stored.owner.hash === hash
      ? stored
      : { ...initial, open: stored.open };
  if (state !== stored) setState(state);
  const { owner, active, draft, shape, baseline, open } = state;

  // A return to the same portrait starts a new session, even if an old import is still running.
  const update = useCallback(
    (patch: Partial<StudioState>) => {
      setState((current) => (current.owner === owner ? { ...current, ...patch } : current));
    },
    [owner],
  );
  useEffect(() => {
    if (scope.trim() && hash) return watchMouth((active) => update({ active }), scope, hash);
  }, [scope, hash, update]);
  const setup = draft ?? active;
  const preview =
    open && setup ? { lips: shapes[shape].lips, setup: baseline ? null : setup } : undefined;
  return {
    ...state,
    portrait,
    setDraft(draft?: MouthSetup) {
      if (!draft || draft.model.reference === hash) update({ draft });
    },
    setShape: (shape: number) => update({ shape }),
    setOpen: (open: boolean) => update({ open }),
    setBaseline: (baseline: boolean) => update({ baseline }),
    setup,
    preview,
  };
}

export type MouthPreview = ReturnType<typeof useMouthStudio>['preview'];
export function MouthStudio({ studio }: { studio: ReturnType<typeof useMouthStudio> }) {
  const { scope, hash } = studio.owner;
  return <MouthEditor key={JSON.stringify([scope, hash])} studio={studio} />;
}

function MouthEditor({ studio }: { studio: ReturnType<typeof useMouthStudio> }) {
  const { active, draft, setDraft, shape, setShape, open, setOpen, baseline, setBaseline, setup } =
    studio;
  const { portrait, owner } = studio;
  const confirm = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const input = useRef<HTMLInputElement>(null);
  async function importFile(file: File) {
    setBusy(true);
    setMessage('');
    try {
      const next = await readMouth(file, undefined, portrait?.file);
      if (next.model.reference !== owner.hash) throw Error('Bitte wähle das Porträt erneut aus.');
      setDraft(next);
      setShape(4);
      setBaseline(false);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Modell konnte nicht geöffnet werden.');
    } finally {
      setBusy(false);
    }
  }
  async function apply(next: MouthSetup | null) {
    if (!portrait || !owner.scope.trim()) return;
    setBusy(true);
    setMessage('');
    try {
      if (!next) {
        const confirmed = await confirm({
          title: 'Standardmund wiederherstellen?',
          description:
            'Das gespeicherte Mundmodell für dieses Porträt und der aktuelle Entwurf werden entfernt.',
          confirmLabel: 'Wiederherstellen',
          tone: 'danger',
        });
        if (!confirmed || !input.current) return;
      }
      await saveMouth(next, owner.scope, portrait.sha256);
      setDraft(undefined);
      setBaseline(false);
      setShape(0);
      setMessage(next ? 'Für dieses Porträt aktiviert.' : 'Standardmund wiederhergestellt.');
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Änderung nicht gespeichert.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className={p.mouth} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <Icon name="face" />
        <span>
          Mundmodell
          <small>
            {!portrait
              ? 'Wähle zuerst ein Porträt aus.'
              : draft
                ? 'Entwurf · nur in der Vorschau'
                : active
                  ? 'In Master aktiv'
                  : 'Lippen und Zähne anpassen'}
          </small>
        </span>
        <Icon name="down" />
      </summary>
      <div className={p.mouthBody}>
        <input
          hidden
          ref={input}
          type="file"
          accept=".bcmouth"
          aria-label="Mundmodell importieren"
          disabled={busy || !portrait}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void importFile(file);
          }}
        />
        <fieldset className={s.editor} disabled={busy || !portrait}>
          {!setup && (
            <small>
              Öffne die .bcmouth-Datei aus dem Avatar-Training. Das erste Lernfoto muss das gewählte
              Porträt sein.
            </small>
          )}
          <button type="button" onClick={() => input.current?.click()}>
            <Icon name="folder" />
            {setup ? 'Modell wechseln' : 'Mundmodell öffnen'}
          </button>
          {setup && (
            <>
              <small>
                {setup.model.anchors.length} Formen aus {setup.model.frames} Videobildern und{' '}
                {setup.model.photos} Fotos
              </small>
              <button
                type="button"
                className={s.apply}
                disabled={!draft || baseline || !owner.scope.trim()}
                onClick={() => void apply(setup)}
              >
                Mund in Master aktivieren
              </button>
              {!owner.scope.trim() && <small>Wähle zum Aktivieren eine Persona aus.</small>}
              <div className={s.pair}>
                <button type="button" aria-pressed={baseline} onClick={() => setBaseline(true)}>
                  Standard
                </button>
                <button type="button" aria-pressed={!baseline} onClick={() => setBaseline(false)}>
                  Trainiert
                </button>
              </div>
              <label>
                Testpose
                <select value={shape} onChange={(e) => setShape(Number(e.target.value))}>
                  {shapes.map(({ title }, i) => (
                    <option key={title} value={i}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
              {controls.map(([key, label, min, max]) => {
                const unit = key === 'offsetY' ? 1 : 100;
                const value = Math.round(setup.tuning[key] * unit);
                return (
                  <label key={key}>
                    {label}
                    <output>
                      {value}
                      {unit === 1 ? ' px' : ' %'}
                    </output>
                    <input
                      type="range"
                      min={min}
                      max={max}
                      aria-label={label}
                      value={value}
                      onChange={(e) => {
                        setDraft({
                          ...setup,
                          tuning: { ...setup.tuning, [key]: Number(e.target.value) / unit },
                        });
                        setBaseline(false);
                        setMessage('');
                      }}
                    />
                  </label>
                );
              })}
              <div className={s.pair}>
                <button
                  type="button"
                  onClick={() => {
                    setDraft({ ...setup, tuning: defaultTuning });
                    setBaseline(false);
                    setMessage('');
                  }}
                >
                  Zurücksetzen
                </button>
                <button
                  type="button"
                  disabled={!draft}
                  onClick={() => {
                    setDraft(undefined);
                    setShape(0);
                    setBaseline(false);
                    setMessage('');
                  }}
                >
                  Verwerfen
                </button>
              </div>
              <small>
                Die Testpose gilt nur für die Vorschau. Die Aktivierung speichert das Mundmodell in
                diesem Browser.
              </small>
              {active && (
                <button type="button" onClick={() => void apply(null)}>
                  Standardmund wiederherstellen
                </button>
              )}
            </>
          )}
          {message && <output>{message}</output>}
        </fieldset>
      </div>
    </details>
  );
}
