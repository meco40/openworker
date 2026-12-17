import {
  labels,
  maximumRegression,
  minimumClosures,
  minimumCorrelation,
  minimumGain,
  minimumRows,
  minimumSpread,
  type datasetSummary,
  type Report,
} from './training';
import { factor, weightLabel } from './TrainingOptions';
import { Icon } from './Icon';
import s from './Creator.module.css';
import t from './TrainingPanel.module.css';

const decimal = (n: number, precision = 1) => n.toFixed(precision).replace('.', ',');
const points = (n: number) => decimal(n * 100);

function MeasurementBar({ label, count, clips }: { label: string; count: number; clips: number }) {
  const complete = count >= minimumRows;
  return (
    <div className={t.measure} data-complete={complete}>
      <div>
        <strong>{label}</strong>
        <span>
          {clips} {clips === 1 ? 'Clip' : 'Clips'}
        </span>
        <b>{count}</b>
        {complete && <Icon name="check" />}
      </div>
      <progress
        aria-label={label}
        aria-valuetext={count + ' von mindestens ' + minimumRows + ' Messungen'}
        max={minimumRows}
        value={Math.min(count, minimumRows)}
      />
    </div>
  );
}

function MotionCoverage({
  summary,
  spread,
}: {
  summary: ReturnType<typeof datasetSummary>;
  spread: { train: number[]; test: number[] };
}) {
  const hints = ['A, Ä und M', 'O, U und Ü', 'F, V und I', 'I, E und U'];
  const weak = spread.test.findIndex((value) => value <= minimumSpread);
  return (
    <details className={t.motion}>
      <summary>
        Bewegungen prüfen{weak >= 0 && summary.test >= minimumRows ? ' · wenig Variation' : ''}
      </summary>
      <small>
        Die Streuung zeigt, wie stark sich die Mundstellung verändert. Je höher der Wert, desto mehr
        Abwechslung. Jede nutzbare Messung im Lernbereich und in den Prüfclips zählt gleich.
      </small>
      <table aria-label="Streuung vor dem Training">
        <thead>
          <tr>
            <th scope="col">Bewegung</th>
            <th scope="col">Lernen</th>
            <th scope="col">Prüfen</th>
          </tr>
        </thead>
        <tbody>
          {labels.map((label, i) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{summary.train ? decimal(spread.train[i] * 100, 2) : '–'}</td>
              <td
                className={summary.test && spread.test[i] <= minimumSpread ? t.warning : undefined}
              >
                {summary.test ? decimal(spread.test[i] * 100, 2) : '–'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <small>
        Für die Freigabe müssen die Prüfwerte über {points(minimumSpread)} Punkten liegen. ¹ Aus der
        Lippenform geschätzt.
      </small>
      {weak >= 0 && summary.test > 0 && (
        <p className={t.warning}>
          {labels[weak]}: Ergänze einen Prüfsatz mit {hints[weak]}.
        </p>
      )}
      <small>
        Messungen mit geschlossenen Lippen: {summary.trainClosures} beim Lernen,{' '}
        {summary.testClosures} beim Prüfen.
      </small>
    </details>
  );
}

export function TrainingReadiness({
  summary,
  spread,
  blocked,
  hasClips,
}: {
  summary: ReturnType<typeof datasetSummary>;
  spread: { train: number[]; test: number[] };
  blocked?: string;
  hasClips: boolean;
}) {
  const { train, test, trainClips, testClips, testClosures } = summary;
  return (
    <section className={t.readiness} aria-label="Trainingsbereitschaft">
      <small>Je mindestens {minimumRows} verwertbare Messungen mit Ton</small>
      <MeasurementBar label="Lernen" clips={trainClips} count={train} />
      <MeasurementBar label="Prüfen" clips={testClips} count={test} />
      {(train > 0 || test > 0) && <MotionCoverage summary={summary} spread={spread} />}
      <output id="creator-readiness" data-ready={!blocked}>
        {!hasClips
          ? 'Wähle zwei Videos derselben Person mit unterschiedlichen Sätzen.'
          : (blocked ?? 'Bereit für das lokale Sprachtraining.')}
      </output>
      {test > 0 && testClosures < minimumClosures && (
        <p>
          Für den Kiefer zählen mindestens {minimumClosures} Messungen mit geschlossenen Lippen.
          Bisher: {testClosures}. Ergänze ein Prüfvideo mit M, B und P. Die anderen Bewegungen sind
          unabhängig davon.
        </p>
      )}
    </section>
  );
}

type ClipProps = {
  report: Report;
  clips: { index: number; name: string }[];
  selected: number;
  choose: (index: number) => void;
};

function ClosureError({
  closure,
}: {
  closure: Pick<Report['closure'], 'count' | 'before' | 'after'>;
}) {
  return (
    <p>
      Lippenschluss: {closure.count} {closure.count === 1 ? 'Messung' : 'Messungen'}.
      {closure.count > 0 && (
        <>
          {' '}
          Bei der Kieferöffnung beträgt die durchschnittliche Abweichung vom Video mit dem Standard{' '}
          {points(closure.before)} Punkte und mit dem neuen Profil {points(closure.after)} Punkte.
        </>
      )}
      {closure.count < minimumClosures && (
        <> Unter {minimumClosures} Messungen ist kein eigenständiger Vergleich möglich.</>
      )}
    </p>
  );
}

function ClipEvidence({ report, clips, selected, choose }: ClipProps) {
  const issues = report.clipScores.map(({ scores, closure }) => {
    const problems = labels.filter((_, i) => scores[i].regression);
    if (closure.regression) problems.push('Lippenschluss');
    return problems;
  });
  const flagged = issues.filter((list) => list.length).length;
  const current = clips.findIndex((clip) => clip.index === selected);
  const clip = report.clipScores[current];
  return (
    <details className={t.reasons}>
      <summary>Prüfclips im Detail{flagged > 0 && ' · ' + flagged + ' auffällig'}</summary>
      <label htmlFor="creator-evidence" className={t.visuallyHidden}>
        Prüfclip
      </label>
      <select
        className={t.clipSelect}
        id="creator-evidence"
        value={clip ? selected : ''}
        onChange={(event) => {
          const index = Number(event.target.value);
          if (clips.some((item) => item.index === index)) choose(index);
        }}
      >
        {!clip && (
          <option value="" disabled>
            Für die Vorschau wählen …
          </option>
        )}
        {clips.map(({ index, name }, i) => (
          <option value={index} key={index}>
            {i + 1} · {issues[i].length > 0 && 'Auffällig · '}
            {name}
          </option>
        ))}
      </select>
      {clip && (
        <>
          <small>
            {clip.count} Messungen · Fehler in Punkten vor der Freigabe. Ein positiver Unterschied
            bedeutet mehr Fehler.
          </small>
          <table className={t.comparison} aria-label={'Fehler in Prüfclip ' + (current + 1)}>
            <thead>
              <tr>
                <th scope="col">Bewegung</th>
                <th scope="col">Standard</th>
                <th scope="col">Gelernt</th>
                <th scope="col" aria-label="Unterschied">
                  Δ
                </th>
              </tr>
            </thead>
            <tbody>
              {clip.scores.map(({ before, after, regression }, i) => (
                <tr key={labels[i]} data-regression={regression}>
                  <th scope="row">{labels[i]}</th>
                  <td>{points(before)}</td>
                  <td>{points(after)}</td>
                  <td>
                    {after > before ? '+' : ''}
                    {points(after - before)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ClosureError closure={clip.closure} />
          {issues[current].length > 0 && (
            <p className={t.warning}>
              Mehr als {points(maximumRegression)} Punkte schlechter: {issues[current].join(', ')}.
            </p>
          )}
        </>
      )}
    </details>
  );
}

function CalibrationResult({ report }: { report: Report }) {
  const { trials, settings, regularization, tuning } = report;
  return (
    <details className={t.reasons}>
      <summary>
        Abstimmung · {factor(regularization)} · {weightLabel(settings.weighting)}
      </summary>
      <p>
        {settings.regularization !== 'auto'
          ? 'Du hast die Dämpfung manuell festgelegt. Der automatische Vergleich entfällt.'
          : tuning === 'clips'
            ? 'Automatische Auswahl an zwei getrennten Gruppen von Lernclips.'
            : tuning === 'blocks'
              ? 'Automatische Auswahl an zwei getrennten Abschnitten desselben Lernclips.'
              : 'Zu wenig Lernmaterial für die Aufteilung. Die Automatik verwendet 1×.'}
      </p>
      {trials.length > 0 && (
        <>
          <table aria-label="Vergleich auf Lernmaterial">
            <thead>
              <tr>
                <th scope="col">Stärke</th>
                <th scope="col">Fehler</th>
                <th scope="col">Auswahl</th>
              </tr>
            </thead>
            <tbody>
              {trials.map((trial) => (
                <tr key={trial.regularization} data-pass={trial.regularization === regularization}>
                  <th scope="row">{factor(trial.regularization)}</th>
                  <td>{decimal(trial.rmse * 100, 2)}</td>
                  <td>{trial.regularization === regularization ? 'Verwendet' : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <small>
            Fehler in Punkten über alle Bewegungen. Die Automatik wechselt von 1× nur, wenn das
            Quadrat des Fehlerwerts um mehr als 1 % sinkt.
          </small>
        </>
      )}
      <p>
        Das Profil lernt danach mit allen Lernmessungen. Prüfclips beeinflussen weder die Stärke
        noch die Gewichte.
      </p>
    </details>
  );
}

export function TrainingResult({ report, passed, ...clips }: ClipProps & { passed: number }) {
  const { scores, model, closure, testClips } = report;
  return (
    <section aria-label="Prüfergebnis" className={s.scores}>
      <h3 aria-live="polite">
        {passed} von {scores.length} Bewegungen freigegeben
      </h3>
      <small>
        {report.trainCount} Messungen zum Lernen · {report.count} zur Prüfung in {testClips}{' '}
        {testClips === 1 ? 'Clip' : 'Clips'}
      </small>
      <table className={t.comparison} aria-label="Fehler auf dem Prüfmaterial">
        <thead>
          <tr>
            <th scope="col">Bewegung</th>
            <th scope="col">Standard</th>
            <th scope="col">Gelernt</th>
            <th scope="col">Gewinn</th>
          </tr>
        </thead>
        <tbody>
          {scores.map(({ before, after, gain, correlation, reason }, i) => (
            <tr
              key={labels[i]}
              data-pass={model.enabled[i]}
              title={reason ?? 'Korrelation ' + decimal(correlation, 2)}
            >
              <th scope="row">
                {labels[i]} {model.enabled[i] && <Icon name="check" />}
                <span className={t.visuallyHidden}>
                  {model.enabled[i] ? 'freigegeben' : 'Standard bleibt'}
                </span>
              </th>
              <td>{points(before)}</td>
              <td>{points(after)}</td>
              <td>{before && Number.isFinite(gain) ? decimal(gain) + ' %' : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <small>
        Je kleiner der Fehler in Punkten, desto besser. Der Gewinn zeigt, um wie viel Prozent der
        Fehler sinkt. Nur markierte Bewegungen werden übernommen. ¹ Aus der Lippenform geschätzt.
      </small>
      {passed > 0 ? (
        <p>Vergleiche das Profil mit dem Standard über „Vorher / Nachher“ und im Sprechtest.</p>
      ) : (
        <p>Kein Profil freigegeben. Ergänze einen weiteren Clip mit deutlichen Mundbewegungen.</p>
      )}
      {passed < scores.length && (
        <details className={t.reasons} open={passed === 0}>
          <summary>Wo bleibt der Standard?</summary>
          {scores.map(
            ({ reasons }, i) =>
              !model.enabled[i] && (
                <p key={labels[i]}>
                  <strong>{labels[i]}:</strong> {reasons.join(' ')}
                </p>
              ),
          )}
        </details>
      )}
      <ClipEvidence report={report} {...clips} />
      <CalibrationResult report={report} />
      <details className={t.reasons}>
        <summary>Wie wird geprüft?</summary>
        <p>
          Der Test vergleicht die aus dem Ton berechnete Mundbewegung mit der Bewegung im Prüfvideo.
          Große Abweichungen zählen stärker als kleine. Der Fehler muss gegenüber dem Standard um
          mindestens {minimumGain} % sinken. In einem einzelnen Prüfclip darf er um höchstens{' '}
          {points(maximumRegression)} Punkte steigen.
        </p>
        <table aria-label="Bewegung und Übereinstimmung">
          <thead>
            <tr>
              <th scope="col">Bewegung</th>
              <th scope="col">Streuung</th>
              <th scope="col">Korrelation</th>
            </tr>
          </thead>
          <tbody>
            {scores.map(({ spread, correlation }, i) => (
              <tr key={labels[i]}>
                <th scope="row">{labels[i]}</th>
                <td className={spread <= minimumSpread ? t.warning : undefined}>
                  {decimal(spread * 100, 2)}
                </td>
                <td className={correlation < minimumCorrelation ? t.warning : undefined}>
                  {decimal(correlation, 3)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <small>
          Die Streuung zeigt, wie stark die Bewegung im Video variiert. Sie muss über{' '}
          {points(minimumSpread)} Punkten liegen. Die Korrelation misst, wie gut beide Bewegungen
          zeitlich zusammenpassen. Sie muss mindestens {decimal(minimumCorrelation, 2)} erreichen.
          Es zählen die ungerundeten Werte.
        </small>
        <ClosureError closure={closure} />
        <p>
          Für den Kiefer sind mindestens {minimumClosures} Messungen mit geschlossenen Lippen nötig.
          Der Fehler darf insgesamt und je Clip mit mindestens {minimumClosures} solchen Messungen
          um höchstens {points(maximumRegression)} Punkte steigen. Wenn die Sprachausgabe M, B oder
          P markiert, bleiben die Lippen an diesen Stellen geschlossen.
        </p>
        <p>Die Prüfsätze dienen zur Auswahl, nicht als Nachweis für neue Sätze oder Stimmen.</p>
      </details>
    </section>
  );
}
