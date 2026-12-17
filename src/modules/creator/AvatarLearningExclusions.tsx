import { useId, useRef, useState, type RefObject } from 'react';
import { AvatarRangeTimeline, describe, rangeValue } from './AvatarRangeTimeline';
import {
  datasetExclusionLimit,
  validAvatarExclusions,
  type AvatarExclusion,
} from './avatarDatasetFormat';
import s from './AvatarTrainingWorkbench.module.css';

const key = (range: AvatarExclusion) => range.startUs + ':' + range.endUs;

export function AvatarLearningExclusions({
  name,
  durationUs,
  entries,
  train,
  validation,
  disabled,
  canUndo,
  update,
  undo,
  video,
}: {
  name: string;
  durationUs?: number;
  entries: readonly AvatarExclusion[];
  train: boolean;
  validation: boolean;
  disabled: boolean;
  canUndo: boolean;
  update: (next: readonly AvatarExclusion[]) => void;
  undo: () => void;
  video: RefObject<HTMLVideoElement | null>;
}) {
  const hint = useId();
  const firstInput = useRef<HTMLInputElement>(null);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [editing, setEditing] = useState<string>();
  const [notice, setNotice] = useState('');
  const [open, setOpen] = useState(false);
  const startUs = rangeValue(start);
  const endUs = rangeValue(end);
  const retained = entries.filter((range) => key(range) !== editing);
  const next = [...retained, { startUs, endUs }].sort((a, b) => a.startUs - b.startUs);
  const inBounds =
    Number.isSafeInteger(startUs) &&
    Number.isSafeInteger(endUs) &&
    durationUs !== undefined &&
    startUs >= 0 &&
    startUs < endUs &&
    endUs <= durationUs;
  const overlaps =
    inBounds && retained.some((range) => startUs < range.endUs && endUs > range.startUs);
  const valid = inBounds && !overlaps && validAvatarExclusions(next, durationUs);
  const message =
    start === '' || end === ''
      ? ''
      : !inBounds
        ? 'Start muss vor dem Ende liegen. Beide Zeiten müssen innerhalb des Clips liegen.'
        : overlaps
          ? 'Bereiche dürfen sich nicht überschneiden.'
          : !valid
            ? 'Ein Teil des Clips muss zum Lernen übrig bleiben.'
            : '';

  function reset() {
    setStart('');
    setEnd('');
    setEditing(undefined);
  }

  function edit(range: AvatarExclusion) {
    setEditing(key(range));
    setStart(String(range.startUs / 1e6));
    setEnd(String(range.endUs / 1e6));
    setNotice('Lernausschluss wird bearbeitet.');
    firstInput.current?.focus();
  }

  function capturePosition(set: (text: string) => void) {
    const current = video.current;
    if (
      !current ||
      current.readyState < 2 ||
      current.seeking ||
      !Number.isFinite(current.currentTime)
    ) {
      setNotice('Warte auf das Videobild oder gib die Zeit direkt ein.');
      return;
    }
    set(String(Math.round(current.currentTime * 1e6) / 1e6));
    setNotice('');
  }

  return (
    <details
      className={s.markers + ' ' + s.learnExclusions}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>Vom Lernen ausschließen · {entries.length}</summary>
      {open && (
        <div className={s.markerBody}>
          <small id={hint}>
            Die Originaldatei bleibt unverändert. Die lokale Vorbereitung lässt Bilder aus diesen
            Bereichen nur beim Lernen weg.
          </small>
          {validation ? (
            <small>Validierungsaufnahmen bleiben vollständig.</small>
          ) : !train ? (
            <small>Wähle eine Lernrolle, um Ausschlüsse hinzuzufügen oder zu bearbeiten.</small>
          ) : !durationUs ? (
            <small>Prüfe diesen Clip zuerst lokal, damit seine Laufzeit bekannt ist.</small>
          ) : (
            <fieldset
              aria-label={'Lernausschluss für ' + name}
              className={s.markerFields}
              aria-describedby={hint}
              disabled={disabled}
            >
              <AvatarRangeTimeline
                kind="Lernausschluss"
                durationUs={durationUs}
                video={video}
                entries={entries}
                label={() => 'Lernausschluss'}
                edit={edit}
                startUs={startUs}
                endUs={endUs}
                select={(from, to) => {
                  setStart(from);
                  setEnd(to);
                  setNotice('');
                }}
              />
              <div className={s.timeField}>
                <label>
                  Start des Ausschlusses (s)
                  <input
                    ref={firstInput}
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={durationUs / 1e6}
                    step="any"
                    value={start}
                    onChange={(e) => {
                      setStart(e.currentTarget.value);
                      setNotice('');
                    }}
                  />
                </label>
                <button type="button" onClick={() => capturePosition(setStart)}>
                  Videozeit als Ausschlussstart
                </button>
              </div>
              <div className={s.timeField}>
                <label>
                  Ende des Ausschlusses (s)
                  <input
                    type="number"
                    inputMode="decimal"
                    min={0}
                    max={durationUs / 1e6}
                    step="any"
                    value={end}
                    onChange={(e) => {
                      setEnd(e.currentTarget.value);
                      setNotice('');
                    }}
                  />
                </label>
                <button type="button" onClick={() => capturePosition(setEnd)}>
                  Videozeit als Ausschlussende
                </button>
              </div>
              {message && retained.length < datasetExclusionLimit && (
                <small className={s.warning}>{message}</small>
              )}
              {retained.length >= datasetExclusionLimit && (
                <small className={s.warning}>
                  Maximal {datasetExclusionLimit} Ausschlüsse je Clip.
                </small>
              )}
              <button
                type="button"
                disabled={!valid}
                onClick={() => {
                  if (!valid) return;
                  update(next);
                  reset();
                  setNotice(editing ? 'Lernausschluss geändert.' : 'Lernausschluss hinzugefügt.');
                }}
              >
                {editing ? 'Änderung übernehmen' : 'Bereich vom Lernen ausschließen'}
              </button>
              {editing && (
                <button
                  type="button"
                  onClick={() => {
                    reset();
                    setNotice('');
                  }}
                >
                  Bearbeitung abbrechen
                </button>
              )}
            </fieldset>
          )}
          {entries.length > 0 && !validation && (
            <ul className={s.markerList} aria-label={'Lernausschlüsse in ' + name}>
              {entries.map((range) => (
                <li key={key(range)}>
                  <span>{describe(range)}</span>
                  <div className={s.exclusionActions}>
                    {train && (
                      <button
                        type="button"
                        aria-label={'Lernausschluss bearbeiten: ' + describe(range)}
                        disabled={disabled}
                        onClick={() => edit(range)}
                      >
                        Bearbeiten
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={'Lernausschluss entfernen: ' + describe(range)}
                      disabled={disabled}
                      onClick={() => {
                        update(entries.filter((item) => key(item) !== key(range)));
                        if (editing === key(range)) reset();
                        setNotice('Lernausschluss entfernt.');
                      }}
                    >
                      Entfernen
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {canUndo && !validation && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                undo();
                reset();
                setNotice('Letzte Lernkorrektur rückgängig gemacht.');
              }}
            >
              Letzte Lernkorrektur rückgängig
            </button>
          )}
          {notice && <output>{notice}</output>}
        </div>
      )}
    </details>
  );
}
