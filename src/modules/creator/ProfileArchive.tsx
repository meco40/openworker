import { useEffect, useRef, useState } from 'react';
import { validModel, type SpeechModel } from '../master/avatar/speechModel';
import { diagnosticFile, profileFile, readProfileFile, sameProfile } from './profileFiles';
import { download } from './project';
import { measuredReference, nameLimit, type ReferenceRun } from './referenceRun';
import { labels, type Report, type Source, type TrainingSettings } from './training';
import s from './Creator.module.css';
import a from './ProfileArchive.module.css';

export type ProfileAudition = {
  model?: SpeechModel;
  change: (model?: SpeechModel) => void;
};

export type RunComparison = {
  reference?: ReferenceRun;
  pin: (run?: ReferenceRun) => void;
  restore: (settings: TrainingSettings) => void;
};

function options({
  settings,
  regularization,
}: {
  settings: TrainingSettings;
  regularization?: number;
}) {
  const scale = regularization ?? settings.regularization;
  return (
    (scale === 'auto'
      ? 'Auto'
      : (settings.regularization === 'auto' ? 'Auto · ' : 'Fest · ') +
        scale.toLocaleString('de-DE') +
        '×') +
    ' · ' +
    (settings.weighting === 'clips' ? 'Clips gleich gewichtet' : 'Messungen gleich gewichtet')
  );
}

function Score({ value, enabled }: { value: number; enabled: boolean }) {
  const points = (value * 100).toFixed(2).replace('.', ',');
  return (
    <td
      data-enabled={enabled}
      aria-label={points + ' Punkte · ' + (enabled ? 'freigegeben' : 'Standard bleibt')}
    >
      {enabled && '✓ '}
      {points}
    </td>
  );
}

function Comparison({ reference, pin, restore, report }: RunComparison & { report?: Report }) {
  const [name, setName] = useState('');
  if (!report && !reference) return null;
  const pinned = !!report && reference?.scores === report.scores;
  return (
    <details className={a.archive} open={!!reference}>
      <summary>Läufe vergleichen</summary>
      {reference && (
        <>
          <output>
            {reference.scores ? 'Referenzlauf: ' : 'Referenzvorgabe: '}
            {reference.name}
          </output>
          <small>{options(reference)}</small>
          {!reference.scores &&
            (reference.failed ? (
              <p role="alert">Referenz nicht berechenbar. Das aktuelle Ergebnis bleibt gültig.</p>
            ) : (
              <small>
                Beim nächsten Sprachtraining wird die Referenz mit denselben Aufnahmen neu geprüft.
              </small>
            ))}
          {reference.scores && reference.replayed && (
            <small>
              {pinned
                ? 'Identische Einstellungen. Dieser Lauf ist zugleich die neu geprüfte Referenz.'
                : 'Referenz mit den aktuellen Lern- und Prüfclips neu berechnet.'}
            </small>
          )}
          {reference.scores && report && !pinned && (
            <>
              <small>Dieser Lauf: {options(report)}</small>
              <table aria-label="Vergleich mit Referenzlauf">
                <thead>
                  <tr>
                    <th scope="col">Bewegung</th>
                    <th scope="col">Referenz</th>
                    <th scope="col">Dieser Lauf</th>
                  </tr>
                </thead>
                <tbody>
                  {report.scores.map((score, i) => (
                    <tr key={labels[i]}>
                      <th scope="row">{labels[i]}</th>
                      <Score value={reference.scores[i].after} enabled={reference.enabled[i]} />
                      <Score value={score.after} enabled={report.model.enabled[i]} />
                    </tr>
                  ))}
                </tbody>
              </table>
              <small>
                Je kleiner der Fehler in Punkten, desto genauer folgt der Mund der Aufnahme. ✓
                markiert freigegebene Bewegungen. Das aktive Master-Profil wird hier nicht
                verglichen.
              </small>
            </>
          )}
          {!report && (
            <button type="button" onClick={() => restore(reference.settings)}>
              Referenzeinstellungen übernehmen
            </button>
          )}
          <button type="button" onClick={() => pin()}>
            Referenz entfernen
          </button>
        </>
      )}
      {report && !pinned && (
        <>
          <label>
            Name des Referenzlaufs
            <input
              maxLength={nameLimit}
              placeholder="Optional"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <button
            type="button"
            onClick={() => {
              pin(measuredReference(name, report));
              setName('');
            }}
          >
            {reference ? 'Referenz durch diesen Lauf ersetzen' : 'Als Referenz festlegen'}
          </button>
        </>
      )}
      <small>
        Das Projekt speichert Name und Einstellungen der Referenz, keine Ergebnisse. Andere Videos,
        Rollen oder Lernbereiche löschen die Referenz.
      </small>
    </details>
  );
}

type Props = {
  audition?: ProfileAudition;
  active?: SpeechModel;
  apply: (model: SpeechModel) => void;
  report?: Report;
  items: (Source & { url: string })[];
  comparison?: RunComparison;
};

function Files({ active, apply, report, items, audition }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const version = useRef(0);
  const [candidate, setCandidate] = useState<{ file: string; model: SpeechModel }>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const trained = validModel(report?.model) ? report?.model : undefined;
  const changeAudition = audition?.change;
  const listening = !!candidate && candidate.model === audition?.model;
  // The viewer must never outlive the staged file (tab switch, changed
  // material, replacing a project, finishing a new training run).
  useEffect(() => () => changeAudition?.(), [changeAudition]);

  async function open(file: File) {
    const id = ++version.current;
    changeAudition?.();
    setCandidate(undefined);
    setError('');
    setNotice('Profil wird geprüft …');
    try {
      const model = await readProfileFile(file);
      if (id !== version.current) return;
      setCandidate({ file: file.name, model });
      setNotice('');
    } catch {
      if (id !== version.current) return;
      setNotice('');
      setError(
        'Keine gültige .bcvoice-Datei (maximal 32 KiB). Das Master-Profil bleibt unverändert.',
      );
    }
  }

  function save(blob: () => Blob, filename: string) {
    setError('');
    setNotice('');
    try {
      download(blob(), filename);
      setNotice('Download gestartet: ' + filename);
    } catch {
      setError('Download fehlgeschlagen. Die Daten bleiben im Browser.');
    }
  }

  return (
    <details className={a.archive}>
      <summary>{report ? 'Profile und Prüfbericht' : 'Sprachprofile'}</summary>
      {report && (
        <>
          <small>
            JSON mit Einstellungen und Messwerten, ohne Quelldateinamen, Medien oder Modellgewichte.
          </small>
          <button
            type="button"
            onClick={() => save(() => diagnosticFile(report, items), 'Avatar-Pruefbericht.json')}
          >
            Prüfbericht speichern
          </button>
        </>
      )}
      <p>
        Ein Sprachprofil (.bcvoice) steuert die Mundbewegungen beim Sprechen. Es enthält keine
        Stimme. Speichere es getrennt vom Projekt (.bcavatar).
      </p>
      {trained && (
        <button
          type="button"
          onClick={() => save(() => profileFile(trained), 'Avatar-Sprachtraining.bcvoice')}
        >
          Trainiertes Profil sichern
        </button>
      )}
      {active && !sameProfile(active, trained) && (
        <button
          type="button"
          onClick={() => save(() => profileFile(active), 'Avatar-Master.bcvoice')}
        >
          Master-Profil sichern
        </button>
      )}
      <input
        hidden
        ref={input}
        type="file"
        accept=".bcvoice"
        aria-label="Sprachprofildatei"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void open(file);
        }}
      />
      <button type="button" onClick={() => input.current?.click()}>
        Profil öffnen
      </button>
      {error && <p role="alert">{error}</p>}
      {notice && <output>{notice}</output>}
      {candidate && (
        <section className={a.imported} aria-label="Geöffnetes Sprachprofil">
          <strong>
            <bdi>{candidate.file}</bdi>
          </strong>
          <small>{labels.filter((_, i) => candidate.model.enabled[i]).join(' · ')}</small>
          {sameProfile(active, candidate.model) ? (
            <output>Import stimmt mit dem aktiven Master-Profil überein.</output>
          ) : (
            <>
              <p>
                Dateiformat gültig. Nicht mit deinen Aufnahmen geprüft. Nur vertraute Profile
                aktivieren. Gilt lokal in diesem Browser.
              </p>
              {changeAudition && (
                <button
                  type="button"
                  aria-pressed={listening}
                  onClick={() => changeAudition(listening ? undefined : candidate.model)}
                >
                  {listening ? 'Importvorschau schließen' : 'Import probehören'}
                </button>
              )}
              <button
                type="button"
                className={s.primary}
                onClick={() => {
                  changeAudition?.();
                  apply(candidate.model);
                }}
              >
                {active ? 'Master-Profil durch Import ersetzen' : 'Import in Master aktivieren'}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              changeAudition?.();
              setCandidate(undefined);
            }}
          >
            Import schließen
          </button>
        </section>
      )}
    </details>
  );
}

export function ProfileArchive(props: Props) {
  return (
    <>
      {props.comparison && <Comparison {...props.comparison} report={props.report} />}
      <Files key={props.items[0]?.url} {...props} />
    </>
  );
}
