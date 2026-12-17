import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { avatarCueKinds, datasetAnnotationLimit, type AvatarAnnotation } from './avatarDataset';
import { validAvatarAnnotations } from './avatarDatasetFormat';
import { AvatarRangeTimeline, describe, rangeValue, stamp } from './AvatarRangeTimeline';
import s from './AvatarTrainingWorkbench.module.css';

type Category = AvatarAnnotation['category'];
type Cue = AvatarAnnotation['cue'];

export const categoryLabels = {
  mouth: 'Mund',
  eyes: 'Augen',
  expression: 'Mimik',
  head: 'Kopf',
} satisfies Record<Category, string>;

const cueLabels: Record<Cue, string> = {
  speech: 'Sprechen',
  'closed-lips': 'Lippen geschlossen',
  blink: 'Blinzeln',
  gaze: 'Blickwechsel',
  smile: 'Lächeln',
  laugh: 'Lachen',
  'sad-look': 'Traurig wirkende Mimik',
  neutral: 'Neutral',
  'turn-left': 'Nach links drehen (aus Betrachtersicht)',
  'turn-right': 'Nach rechts drehen (aus Betrachtersicht)',
  nod: 'Nicken',
  hold: 'Kopf ruhig halten',
};

const categories = Object.keys(categoryLabels) as Category[];
const cap = datasetAnnotationLimit;

function markerId(item: AvatarAnnotation) {
  return [item.category, item.cue, item.startUs, item.endUs].join(':');
}

function Editor({
  file,
  durationUs,
  entries,
  disabled,
  update,
  undo,
  activeVideo,
}: {
  file: File;
  durationUs: number;
  entries: readonly AvatarAnnotation[];
  disabled: boolean;
  update: (next: AvatarAnnotation[]) => void;
  undo?: () => void;
  activeVideo?: RefObject<HTMLVideoElement | null>;
}) {
  const hint = useId();
  const firstInput = useRef<HTMLInputElement>(null);
  const ownVideo = useRef<HTMLVideoElement>(null);
  const video = activeVideo ?? ownVideo;
  const [category, setCategory] = useState<Category>('mouth');
  const [cue, setCue] = useState<Cue>('speech');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [editing, setEditing] = useState<string>();
  const [notice, setNotice] = useState('');
  const [videoError, setVideoError] = useState(false);
  useEffect(() => {
    const element = ownVideo.current;
    if (activeVideo) return;
    if (!element) return;
    try {
      const owned = URL.createObjectURL(file);
      element.src = owned;
      return () => {
        element.removeAttribute('src');
        URL.revokeObjectURL(owned);
      };
    } catch {
      const handle = window.setTimeout(() => setVideoError(true));
      return () => window.clearTimeout(handle);
    }
  }, [file, activeVideo]);

  const startUs = rangeValue(start),
    endUs = rangeValue(end);
  const valid =
    Number.isSafeInteger(startUs) &&
    Number.isSafeInteger(endUs) &&
    startUs >= 0 &&
    startUs < endUs &&
    endUs <= durationUs;
  const retained = entries.filter((item) => markerId(item) !== editing);
  const duplicate = retained.some(
    (mark) =>
      mark.category === category &&
      mark.cue === cue &&
      mark.startUs === startUs &&
      mark.endUs === endUs,
  );
  const issue = duplicate
    ? 'Diese Markierung ist schon vorhanden.'
    : start !== '' && end !== ''
      ? valid
        ? ''
        : 'Start muss vor dem Ende liegen, beide Zeiten innerhalb des Clips.'
      : '';
  function edit(item: AvatarAnnotation) {
    setEditing(markerId(item));
    setCategory(item.category);
    setCue(item.cue);
    setStart(String(item.startUs / 1e6));
    setEnd(String(item.endUs / 1e6));
    setNotice('Markierung wird bearbeitet.');
    firstInput.current?.focus();
  }

  function reset() {
    setEditing(undefined);
    setStart('');
    setEnd('');
    setNotice('');
  }

  function position(set: (value: string) => void) {
    const current = video.current;
    if (
      current &&
      current.readyState >= 2 &&
      !current.seeking &&
      Number.isFinite(current.currentTime)
    ) {
      set(String(Math.round(current.currentTime * 1e6) / 1e6));
      setNotice('');
    } else setNotice('Video noch nicht bereit. Zeit direkt eingeben.');
  }

  return (
    <div className={s.markerBody}>
      <small id={hint}>
        Markierungen sind manuelle Notizen. Sie schneiden den Clip nicht und haben dieselbe Lern-
        oder Validierungsrolle wie dieser Originalclip.
      </small>
      {!activeVideo && !videoError && (
        // User-selected local footage without a caption file.
        // oxlint-disable-next-line jsx-a11y/media-has-caption
        <video
          ref={ownVideo}
          controls
          playsInline
          muted
          preload="metadata"
          aria-label={'Vorschau zum Markieren: ' + file.name}
          onError={() => setVideoError(true)}
        />
      )}
      {videoError && (
        <small className={s.warning}>
          Vorschau nicht lesbar. Die Zeiten können direkt eingegeben werden.
        </small>
      )}
      <fieldset
        className={s.markerFields}
        aria-label={(editing ? 'Markierung bearbeiten für ' : 'Neue Markierung für ') + file.name}
        aria-describedby={hint}
        disabled={disabled}
      >
        <AvatarRangeTimeline
          kind="Markierung"
          durationUs={durationUs}
          video={video}
          entries={entries}
          label={(item) => cueLabels[item.cue]}
          edit={edit}
          startUs={startUs}
          endUs={endUs}
          select={(from, to) => {
            setStart(from);
            setEnd(to);
            setNotice('');
          }}
        />
        <label>
          Kategorie
          <select
            value={category}
            onChange={(e) => {
              const next = categories.find((item) => item === e.currentTarget.value);
              if (!next) return;
              setCategory(next);
              setCue(avatarCueKinds[next][0]);
              setNotice('');
            }}
          >
            {categories.map((item) => (
              <option key={item} value={item}>
                {categoryLabels[item]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Ausdruck oder Aktion
          <select
            value={cue}
            onChange={(e) => {
              const next = (avatarCueKinds[category] as readonly Cue[]).find(
                (item) => item === e.currentTarget.value,
              );
              if (next) setCue(next);
              setNotice('');
            }}
          >
            {avatarCueKinds[category].map((item) => (
              <option key={item} value={item}>
                {cueLabels[item]}
              </option>
            ))}
          </select>
        </label>
        <div className={s.timeField}>
          <label>
            Start (s)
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
          {(activeVideo || !videoError) && (
            <button type="button" onClick={() => position(setStart)}>
              Videozeit als Start
            </button>
          )}
        </div>
        <div className={s.timeField}>
          <label>
            Ende (s)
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
          {(activeVideo || !videoError) && (
            <button type="button" onClick={() => position(setEnd)}>
              Videozeit als Ende
            </button>
          )}
        </div>
        {category === 'head' && (
          <small>
            Links und rechts beziehen sich auf das ungespiegelte Originalbild, nicht auf die
            Körperseite der gefilmten Person.
          </small>
        )}
        {issue && <small className={s.warning}>{issue}</small>}
        {retained.length >= cap && (
          <small className={s.warning}>Maximal {cap} Markierungen je Clip.</small>
        )}
        <button
          type="button"
          disabled={!valid || duplicate || retained.length >= cap}
          onClick={() => {
            if (!valid || duplicate || retained.length >= cap) return;
            const next = [...retained, { category, cue, startUs, endUs }].sort(
              (a, b) => a.startUs - b.startUs || a.endUs - b.endUs,
            );
            if (!validAvatarAnnotations(next, durationUs)) {
              setNotice('Markierung passt nicht zum gewählten Clip oder zur Kategorie.');
              return;
            }
            update(next);
            reset();
            setNotice(editing ? 'Markierung geändert.' : 'Markierung hinzugefügt.');
          }}
        >
          {editing ? 'Änderung übernehmen' : 'Markierung hinzufügen'}
        </button>
        {editing && (
          <button type="button" onClick={reset}>
            Bearbeitung abbrechen
          </button>
        )}
      </fieldset>
      {undo && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            undo();
            reset();
            setNotice('Letzte Änderung an Zeitmarken rückgängig gemacht.');
          }}
        >
          Letzte Änderung an Zeitmarken rückgängig
        </button>
      )}
      {notice && <output>{notice}</output>}
      {entries.length > 0 && (
        <ul className={s.markerList} aria-label={'Markierungen in ' + file.name}>
          {entries.map((item) => (
            <li key={markerId(item)}>
              <div>
                <strong>
                  {categoryLabels[item.category]} · {cueLabels[item.cue]}
                </strong>
                <small>
                  {stamp(item.startUs)}–{stamp(item.endUs)} s
                </small>
              </div>
              <div className={s.exclusionActions}>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={
                    'Markierung bearbeiten: ' + cueLabels[item.cue] + ' ' + describe(item)
                  }
                  onClick={() => edit(item)}
                >
                  Bearbeiten
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={
                    'Markierung entfernen: ' +
                    cueLabels[item.cue] +
                    ' ' +
                    stamp(item.startUs) +
                    ' s'
                  }
                  onClick={() => {
                    update(entries.filter((x) => x !== item));
                    if (editing === markerId(item)) reset();
                    setNotice('Markierung entfernt.');
                  }}
                >
                  Entfernen
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SegmentMarkers({
  file,
  durationUs,
  entries,
  disabled,
  update,
  activeVideo,
}: {
  file: File;
  durationUs?: number;
  entries: readonly AvatarAnnotation[];
  disabled: boolean;
  update: (next: AvatarAnnotation[]) => void;
  activeVideo?: RefObject<HTMLVideoElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const [last, setLast] = useState<{
    before: readonly AvatarAnnotation[];
    after: AvatarAnnotation[];
  }>();
  return (
    <details className={s.markers} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>Abschnitte markieren · {entries.length}</summary>
      {open &&
        (durationUs ? (
          <Editor
            file={file}
            durationUs={durationUs}
            entries={entries}
            disabled={disabled}
            update={(next) => {
              setLast({ before: entries, after: next });
              update(next);
            }}
            undo={
              last?.after === entries
                ? () => {
                    update([...last.before]);
                    setLast(undefined);
                  }
                : undefined
            }
            activeVideo={activeVideo}
          />
        ) : (
          <small>Für sichere Zeitgrenzen zunächst diesen Clip lokal prüfen.</small>
        ))}
    </details>
  );
}
