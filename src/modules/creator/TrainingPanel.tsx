import { useEffect, useEffectEvent, useState, useMemo } from 'react';
import {
  fit,
  type Example,
  inspectDataset,
  usableRows,
  coverageLabels,
  type Segment,
  type Report,
  type Role,
  type Source,
  type TrainingSettings,
} from './training';
import { outputs } from '../master/avatar/speechModel';
import { useSpeechActivation, type SpeechActivation } from './useSpeechActivation';
import { sameProfile } from './profileFiles';
import { Icon } from './Icon';
import { ProfileArchive, type ProfileAudition, type RunComparison } from './ProfileArchive';
import { replayReference, sameSettings, type ReferenceRun } from './referenceRun';
import { LearningRange, TrainingOptions } from './TrainingOptions';
import { TrainingReadiness, TrainingResult } from './TrainingSummary';
import { TrackingReport } from './TrackingReport';
import type { TrackingCoverage } from './trackingCoverage';
import s from './Creator.module.css';
import t from './TrainingPanel.module.css';

const percentFormat = new Intl.NumberFormat('de-DE', {
  style: 'percent',
  maximumFractionDigits: 1,
});

type Props = {
  activation?: SpeechActivation;
  settings: TrainingSettings;
  setSettings: (next: TrainingSettings) => void;
  comparison?: RunComparison;
  audition?: ProfileAudition;
  items: (Source & { url: string; file: File; tracking?: TrackingCoverage })[];
  report?: Report;
  pending?: { url: string; percent: number };
  selected: number;
  frame: number;
  trim: (segment?: Segment) => void;
  choose: (index: number) => void;
  add: () => void;
  change: (url: string, role: Role) => void;
  finish: (report: Report) => void;
  edit: () => void;
};

// Use the scorer's raw population standard deviation on eligible rows only.
// This is an advisory; only fit() evaluates the final release gates.
function movementSpread(rows: Example[]) {
  if (!rows.length) return [];
  return outputs.map((channel) => {
    let sum = 0,
      squares = 0;
    for (const row of rows) {
      const value = row.target![channel];
      sum += value;
      squares += value * value;
    }
    return Math.sqrt(Math.max(0, squares - (sum * sum) / rows.length) / rows.length);
  });
}

function clipStatus(item: Source, duplicate: boolean, percent?: number) {
  const { role, take, error, segment } = item;
  if (role === 'off') return 'Ausgeschlossen · nur Vorschau';
  if (error || take?.reason) return error || take?.reason;
  if (duplicate) return 'Doppelte Tonspur · auf „Aus“ stellen oder ersetzen.';
  if (percent !== undefined) {
    const stage = take
      ? 'Vorschau'
      : percent < 8
        ? 'Öffnen'
        : percent < 95
          ? 'Bewegung'
          : 'Tonspur';
    return stage + ' · ' + percent + ' %';
  }
  if (!take) return 'Wartet auf Analyse';
  if (role === 'train' && segment) {
    const count = usableRows(item).length;
    const length = Math.max(0, Math.min(take.rows.length, segment[1] + 1) - segment[0]);
    return count + ' / ' + length + ' im Lernbereich verwertbar';
  }
  return take.valid + ' / ' + take.rows.length + ' verwertbar';
}

// The library recreates items when a preview changes. The immutable take,
// its role and trim, not the thumbnail or selected frame, identify this fit.
function sameVideos(before: Props['items'], after: Props['items']) {
  return (
    before.length === after.length &&
    before.every((item, index) => {
      const next = after[index];
      return (
        item.url === next.url &&
        item.role === next.role &&
        (item.role === 'off' ||
          (item.take === next.take &&
            item.segment?.[0] === next.segment?.[0] &&
            item.segment?.[1] === next.segment?.[1]))
      );
    })
  );
}

export function TrainingPanel({
  activation,
  settings,
  setSettings,
  comparison,
  audition,
  items,
  report,
  pending,
  selected,
  frame,
  trim,
  choose,
  add,
  change,
  finish,
  edit,
}: Props) {
  const local = useSpeechActivation(!activation);
  const { active, previous, apply, error: activationError } = activation ?? local;
  const [error, setError] = useState('');
  const { batch, issue, summary, videos, counts, statuses, training, clips, spread } =
    useMemo(() => {
      const dataset = inspectDataset(items);
      const statuses = items.map((item, index) =>
        clipStatus(item, dataset.summary.duplicates.includes(index)),
      );
      const videos = items.filter((i) => i.role);
      const counts = coverageLabels.map((_, k) =>
        videos.reduce(
          (total, item) => total + (item.role === 'off' ? 0 : (item.coverage?.[k] ?? 0)),
          0,
        ),
      );
      // Report arrays follow enabled clips in import order, not library indices.
      const training = new Map<string, number>();
      const clips: { index: number; name: string }[] = [];
      items.forEach((item, index) => {
        if (item.role === 'train') training.set(item.url, training.size);
        if (item.role === 'test') clips.push({ index, name: item.file.name });
      });
      const spread = {
        train: movementSpread(dataset.batch.train),
        test: movementSpread(dataset.batch.test),
      };
      return { ...dataset, videos, counts, statuses, training, clips, spread };
    }, [items]);
  // Both phases run against the submitted batch. Never replay a different
  // recipe or silently discard a valid run on an unrelated preview refresh.
  const reference = comparison?.reference;
  const [job, setJob] = useState<{
    batch: typeof batch;
    videos: typeof videos;
    reference?: ReferenceRun;
    settings: TrainingSettings;
    candidate?: Report;
  }>();
  const complete = useEffectEvent((result: Report, replay?: ReferenceRun) => {
    if (replay) comparison?.pin(replay);
    finish(result);
  });
  useEffect(() => {
    if (!job) return;
    const timer = window.setTimeout(() => {
      setJob(undefined);
      if (
        issue ||
        job.reference !== reference ||
        !sameSettings(job.settings, settings) ||
        !sameVideos(job.videos, videos)
      ) {
        setError('Material oder Einstellungen geändert. Bitte das Sprachtraining erneut starten.');
        return;
      }
      try {
        const candidate = job.candidate ?? fit(job.batch, job.settings);
        if (reference && !reference.scores) {
          // A project stores a recipe, not proof. Yield before any extra fit;
          // both runs must use exactly this job's measurements and clip split.
          if (!job.candidate && !sameSettings(reference.settings, job.settings)) {
            setJob({ ...job, candidate });
            return;
          }
          complete(
            candidate,
            replayReference(reference, candidate, () => fit(job.batch, reference.settings)),
          );
        } else {
          complete(candidate);
        }
      } catch {
        setError(
          'Sprachtraining fehlgeschlagen. Prüfe die Messungen und lade die Videos bei Bedarf erneut.',
        );
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [issue, videos, job, settings, reference]);
  const video = items[selected];
  const last = (video?.take?.rows.length ?? 1) - 1;
  const passed = report?.model.enabled.filter(Boolean).length ?? 0;
  const installed = useMemo(() => sameProfile(active, report?.model), [active, report]);
  const hasLearn = videos.some(({ role }) => role === 'train');
  const hasTest = videos.some(({ role }) => role === 'test');
  const addRequired = !hasLearn
    ? hasTest
      ? 'Lernvideo hinzufügen'
      : 'Erstes Video hinzufügen'
    : !hasTest
      ? 'Prüfvideo hinzufügen'
      : '';
  return (
    <aside className={s.inspector} aria-label="Sprachtraining">
      <div className={s.training + ' ' + t.training} key={report ? 'report' : 'setup'}>
        <h2>Sprachtraining</h2>
        {report ? (
          <>
            <TrainingResult
              report={report}
              passed={passed}
              clips={clips}
              selected={selected}
              choose={choose}
            />
            <button className={t.edit} onClick={edit}>
              <Icon name="undo" /> Material bearbeiten
            </button>
          </>
        ) : (
          <>
            <p>
              Das Sprachprofil lernt aus deinen Videos, welche Mundbewegung zum Ton passt. Die
              Stimme bleibt gleich. Für das Aussehen nutze „Avatar-Training“. Deine Videos bleiben
              im Browser. Das Profil braucht eine Stimme mit Audiodaten. Die Browserstimme schätzt
              die Mundbewegungen aus dem Text.
            </p>
            <TrainingReadiness
              summary={summary}
              spread={spread}
              blocked={issue}
              hasClips={videos.length > 0}
            />
            <TrainingOptions
              settings={settings}
              setSettings={setSettings}
              trainEnds={batch.trainEnds}
              busy={!!job}
            />
          </>
        )}
        <ProfileArchive
          audition={audition}
          active={active}
          apply={apply}
          report={report}
          items={items}
          comparison={comparison}
        />
        <div className={s.subhead}>
          <h3>Aufnahmen</h3>
          <button onClick={add} aria-label="Videos hinzufügen">
            <Icon name="plus" />
            Video
          </button>
        </div>
        {items.map((item, i) => {
          const { role, url, file, take } = item;
          if (!role) return null;
          const percent = pending?.url === url ? pending.percent : undefined;
          const duplicate = summary.duplicates.includes(i);
          const ordinal = training.get(url);
          const share = ordinal !== undefined ? report?.trainShares[ordinal] : undefined;
          return (
            <div
              key={url}
              className={s.clip}
              data-current={i === selected}
              data-issue={role !== 'off' && (duplicate || !!item.error || !!take?.reason)}
            >
              <div>
                <button title={file.name} onClick={() => choose(i)} aria-pressed={i === selected}>
                  {file.name}
                </button>
                <select
                  aria-label={'Rolle für ' + file.name}
                  value={role}
                  onChange={(e) => change(url, e.target.value as Role)}
                >
                  <option value="train">Lernen</option>
                  <option value="test">Prüfen</option>
                  <option value="off">Aus</option>
                </select>
              </div>
              <small>
                {percent === undefined ? statuses[i] : clipStatus(item, duplicate, percent)}
              </small>
              {share !== undefined && (
                <small className={t.share}>
                  Gewicht beim Lernen: {share < 0.001 ? '< 0,1 %' : percentFormat.format(share)}
                </small>
              )}
              {percent !== undefined && (
                <progress aria-label={'Analyse: ' + file.name} value={percent} max="100" />
              )}
              {role !== 'off' && !duplicate && !item.error && !!take?.excluded?.length && (
                <details className={t.excluded}>
                  <summary>Ausgelassene Messungen im Clip</summary>
                  {take.excluded.map(({ label, count }) => (
                    <small key={label}>
                      {label}: {count}
                    </small>
                  ))}
                </details>
              )}
              {item.tracking && !item.error && <TrackingReport coverage={item.tracking} />}
            </div>
          );
        })}
        {!report && video?.role === 'train' && last > 0 && pending?.url !== video.url && (
          <LearningRange
            key={video.url}
            segment={video.segment}
            last={last}
            frame={frame}
            trim={trim}
          />
        )}
        {!report && (
          <details className={s.cut} open={!videos.length}>
            <summary>Tipps für gute Aufnahmen</summary>
            <p>
              10–30 Sekunden pro Video, eine Stimme, ruhige Kamera. Augen und Mund gut ausleuchten
              und im Bild halten. Maximal 2 Minuten und 150 MB pro Clip.
            </p>
            <p>Zum Lernen: „Mama fährt mit dem blauen Bus über die Brücke.“</p>
            <p>Zum Prüfen: „Paul und Mia frühstücken um sieben und gehen danach spazieren.“</p>
          </details>
        )}
        {videos.some((v) => v.coverage && v.role !== 'off') && (
          <details className={s.cut}>
            <summary>
              Bewegungen im Material · {counts.filter((n) => n > 0).length} / {counts.length}
            </summary>
            <p>
              Erkannte Messungen in ganzen Videos. Fehlende Bewegungen kannst du gezielt
              nachreichen. Das Sprachprofil steuert nur den Mund.
            </p>
            {counts.map((count, k) => (
              <div key={coverageLabels[k]}>
                <small>{coverageLabels[k]}</small>
                <small>{count || 'Fehlt'}</small>
              </div>
            ))}
          </details>
        )}
      </div>
      <footer>
        {(activationError || error) && <p role="alert">{activationError || error}</p>}
        {!report && issue && (
          <>
            <small id="creator-training-blocker">
              {!hasLearn && !hasTest
                ? 'Zum Lernen und Prüfen brauchst du zwei getrennte Videos mit unterschiedlichen Sätzen.'
                : !hasLearn
                  ? 'Lernvideo fehlt. Füge eine andere Aufnahme als das Prüfvideo hinzu.'
                  : !hasTest
                    ? 'Prüfvideo fehlt. Nimm einen anderen Satz derselben Person auf. Das Projekt kannst du schon speichern.'
                    : issue}
            </small>
            {addRequired && (
              <button type="button" onClick={add}>
                <Icon name="plus" /> {addRequired}
              </button>
            )}
          </>
        )}
        {!report ? (
          <button
            className={s.primary}
            disabled={!!issue || !!job}
            aria-busy={!!job}
            aria-describedby={issue ? 'creator-training-blocker' : 'creator-readiness'}
            onClick={() => {
              if (issue || job) return;
              setError('');
              setJob({ batch, videos, reference, settings });
            }}
          >
            {job?.candidate
              ? 'Prüfe Referenz …'
              : job
                ? 'Trainiere und prüfe …'
                : 'Lokal trainieren'}
          </button>
        ) : passed > 0 && !installed ? (
          <button className={s.primary} onClick={() => apply(report.model)}>
            {active ? 'Profil in Master ersetzen' : 'In Master aktivieren'}
          </button>
        ) : null}
        <output>
          {active
            ? installed
              ? 'Dieses Profil ist in Master aktiv'
              : 'Master nutzt ein gespeichertes Profil'
            : 'Master nutzt den Standard'}
        </output>
        {previous?.model && (
          <button className={s.reset} onClick={() => apply(previous.model, true)}>
            <Icon name="undo" />
            Voriges Profil wiederherstellen
          </button>
        )}
        {active && (
          <button
            className={s.reset}
            title={previous && !previous.model ? 'Aktivierung rückgängig machen' : undefined}
            onClick={() => apply()}
          >
            Auf Standard zurücksetzen
          </button>
        )}
      </footer>
    </aside>
  );
}
