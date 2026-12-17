import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { MouthSetup } from '../master/avatar/mouthModel';
import { windowsSpeech } from '../master/voice/windowsSpeech';
import { readSpeechModel, speechStorageKey, type SpeechModel } from '../master/avatar/speechModel';
import { channels, type Corrections } from '../master/avatar/corrections';
import MasterHybrid from '../master/components/MasterHybrid';
import { useCreatorPortrait, useCreatorScope, useCreatorVisible } from './creatorContext';
import { useCreatorDraft } from './creatorDraft';
import { sameProfile } from './profileFiles';
import { Icon } from './Icon';
import {
  comparison,
  cues,
  excerpt,
  names,
  localSample,
  previewVoice,
  phrases,
  seconds,
  type Sample,
  type Voice,
} from './SpeechTestAudio';
import {
  SpeechTestLog,
  SpeechTestReview,
  speechProtocol,
  restoreProtocol,
  type Choice,
  type Judgment,
  type Trial,
} from './SpeechTestReview';
import s from './Creator.module.css';
import t from './TrainingPanel.module.css';
import r from './SpeechTest.module.css';

const maxLength = 240;
type Props = {
  mouth?: MouthSetup | null;
  profile: Corrections;
  candidate?: SpeechModel;
  imported?: boolean;
  close: () => void;
};
export function SpeechTest(props: Props) {
  const scope = useCreatorScope();
  return <ScopedSpeechTest key={scope} {...props} scope={scope} />;
}

function ScopedSpeechTest({
  mouth,
  profile,
  candidate,
  imported,
  close,
  scope,
}: Props & { scope: string }) {
  const visible = useCreatorVisible();
  const photo = useCreatorPortrait();
  const portrait = photo?.sha256;
  const [output] = useState(comparison);
  const request = useRef<AbortController | null>(null);
  const [active, setActive] = useState(() => readSpeechModel(scope));
  const model = candidate ?? active;
  // When reviewing an atlas, keep the articulation model identical on both sides.
  const compareMouth = !!mouth && !candidate;
  const paired = compareMouth || !!model;
  const [useMaster, setUseMaster] = useState(false);
  const canCompare = useMemo(
    () => !!candidate && !!active && !sameProfile(candidate, active),
    [candidate, active],
  );
  const baseline = canCompare && useMaster ? active : undefined;
  const reference = compareMouth ? 'Standardmund' : baseline ? 'Master-Profil' : 'Standard';
  const target = compareMouth
    ? 'Mundmodell'
    : candidate
      ? imported
        ? 'Import'
        : 'Trainiert'
      : 'Master-Profil';
  const [trial, setTrial] = useState<Trial>();
  const masked = !!trial && !trial.choice;
  const [results, setResults] = useState<Judgment[]>([]);
  const protocol = useMemo(() => speechProtocol(results), [results]);
  const draft = useCreatorDraft(
    'speech-test',
    protocol,
    (value) => setResults(restoreProtocol(value)),
    {
      busy: masked,
      empty: !results.length,
    },
  );
  const labels = !paired ? [reference] : trial?.swapped ? [target, reference] : [reference, target];
  const [preset, setPreset] = useState(0);
  const [custom, setCustom] = useState('');
  const [voice, setVoice] = useState<Voice>('sarah');
  const [preview, setPreview] = useState<Voice>();
  const canProbe =
    process.env.NODE_ENV === 'development' &&
    process.env.NEXT_PUBLIC_MASTER_PREVIEW === 'lam' &&
    typeof location !== 'undefined' &&
    location.protocol === 'http:' &&
    location.hostname === 'betaclaw.localhost' &&
    /Windows NT|Win32|Win64/i.test(navigator.userAgent);
  const fallback: Voice =
    voice !== 'sarah' && preview === 'sarah' ? 'sarah' : voice === 'de' ? 'en' : 'de';
  const english = voice === 'en';
  const text = (english ? phrases[preset]?.english : phrases[preset]?.line) ?? custom;
  const title = (index: number) =>
    (english && phrases[index]?.englishLabel) || phrases[index]?.label || 'Eigener Satz';
  // Retain one utterance only while this panel is open. Replays use identical
  // samples and marks, even when switching from Standard to Master-Profil.
  const [sample, setSample] = useState<Sample>();
  const prepared =
    sample?.voice === 'file' || (sample?.line === text.trim() && sample.voice === voice)
      ? sample
      : undefined;
  const [cue, setCue] = useState(-1);
  const [padding, setPadding] = useState(350);
  const [passes, setPasses] = useState(1);
  const [gap, setGap] = useState(750);
  const [pass, setPass] = useState(1);
  const places = useMemo(() => (prepared ? cues(prepared) : []), [prepared]);
  const selection = useMemo(
    () => prepared && excerpt(prepared, cue, padding),
    [prepared, cue, padding],
  );
  const [phase, setPhase] = useState<
    'idle' | 'reading' | 'probing' | 'loading' | 'playing' | 'gap'
  >('idle');
  const busy = phase !== 'idle';
  const locked = busy || masked;
  const [error, setError] = useState('');
  const [voiceFailed, setVoiceFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  const points = photo?.face;
  const crop =
    zoom && photo && points?.[291]
      ? {
          width:
            Math.min(1700, 64 / Math.max(0.04, Math.abs(points[61].x - points[291].x))) + 'cqw',
          aspectRatio: photo.width / photo.height,
          height: 'auto',
          bottom: 'auto',
          right: 'auto',
          left: '50%',
          top: '50%',
          transform:
            'translate(-' +
            50 * (points[13].x + points[14].x) +
            '%, -' +
            50 * (points[13].y + points[14].y) +
            '%)',
        }
      : undefined;
  const [left, setLeft] = useState(false);
  const [right, setRight] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const ready = !!portrait && !avatarFailed && left && (!paired || right);
  const canPlay = visible && ready && (preview ? !!text.trim() : prepared?.voice === 'file');
  const stop = useCallback(() => {
    request.current?.abort();
    request.current = null;
    output.cancel();
    setPhase('idle');
  }, [output]);
  const fail = useCallback(() => {
    stop();
    setVoiceFailed(false);
    setAvatarFailed(true);
    setTrial((old) => old && { ...old, completed: false });
    setError('Avatar konnte nicht geladen werden.');
  }, [stop]);
  const updateMaster = useEffectEvent(() => {
    const next = readSpeechModel(scope);
    if ((!active && !next) || sameProfile(active, next)) return;
    if (!candidate || baseline) {
      if (busy || trial) {
        stop();
        setVoiceFailed(false);
        setError('Das Master-Profil hat sich geändert. Starte den Vergleich erneut.');
      }
      setTrial(undefined);
    }
    setUseMaster(false);
    setActive(next);
  });
  const previous = useRef({ profile, candidate, mouth, imported, portrait });
  useEffect(() => {
    const last = previous.current;
    previous.current = { profile, candidate, mouth, imported, portrait };
    if (
      last.mouth === mouth &&
      last.portrait === portrait &&
      last.imported === imported &&
      (last.candidate === candidate || sameProfile(last.candidate, candidate)) &&
      channels.every((key) => last.profile[key] === profile[key])
    )
      return;
    stop();
    setTrial(undefined);
    setVoiceFailed(false);
    setError(
      last.mouth !== mouth
        ? ''
        : 'Porträt, Profil oder Korrekturen geändert. Starte den Vergleich erneut.',
    );
  }, [candidate, profile, mouth, imported, portrait, stop]);
  useEffect(() => {
    const key = speechStorageKey(scope);
    function sync(event: Event) {
      if (event instanceof StorageEvent && event.key !== null && event.key !== key) return;
      updateMaster();
    }
    window.addEventListener(key, sync);
    window.addEventListener('storage', sync);
    return () => {
      request.current?.abort();
      output.cancel();
      window.removeEventListener(key, sync);
      window.removeEventListener('storage', sync);
    };
  }, [output, scope]);
  useEffect(() => {
    if (!busy) return;
    function interrupt() {
      if (visible && !document.hidden) return;
      stop();
      if (masked)
        setError('Blindtest unterbrochen. Spiele den Durchgang im sichtbaren Fenster erneut ab.');
    }
    interrupt();
    // MasterHybrid does not render when hidden. Never count that as a viewed trial.
    document.addEventListener('visibilitychange', interrupt);
    return () => document.removeEventListener('visibilitychange', interrupt);
  }, [busy, masked, stop, visible]);
  function sourceChanged() {
    setVoiceFailed(false);
    setCue(-1);
    setTrial(undefined);
    if (!avatarFailed) setError('');
  }
  async function loadSource(file?: File) {
    if (locked || !visible || !portrait || (!file && !canProbe)) return;
    stop();
    sourceChanged();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPhase(file ? 'reading' : 'probing');
    try {
      if (file) {
        const recording = await localSample(file, signal);
        if (!signal.aborted) setSample(recording);
      } else {
        const available = await previewVoice(signal);
        if (signal.aborted) return;
        setSample(undefined);
        setPreview(available);
        setVoice(available);
      }
    } catch (cause) {
      if (!signal.aborted)
        setError(
          file && cause instanceof Error
            ? cause.message
            : 'Windows-Vorschau nicht verfügbar. Wähle eine lokale Audiodatei.',
        );
    } finally {
      if (!signal.aborted) setPhase('idle');
    }
  }
  function shuffle() {
    setTrial({
      series: trial?.series ?? crypto.randomUUID(),
      swapped: Math.random() < 0.5,
      completed: false,
    });
  }
  function vote(choice: Choice, note: string) {
    if (
      !trial ||
      !trial.completed ||
      trial.choice ||
      busy ||
      !selection ||
      !visible ||
      !draft.ready
    )
      return;
    const winner = choice === 'Gleichwertig' ? choice : labels[choice === 'A' ? 0 : 1];
    const focus = places.find(({ index }) => index === cue)?.label;
    const source = [
      preview ? names[voice] : 'Lokale Audiodatei',
      preview && title(preset),
      focus && focus + ' ± ' + padding + ' ms',
      seconds(selection.pcm.length),
      'A: ' + labels[0],
      'B: ' + labels[1],
    ]
      .filter(Boolean)
      .join(' · ');
    const result = {
      series: trial.series,
      at: new Date().toISOString(),
      reference,
      target,
      source,
      choice,
      winner,
      note,
    };
    setResults((old) => [result, ...old]);
    setTrial({ ...trial, choice });
  }
  async function play() {
    if (!visible) return;
    if (busy) {
      stop();
      return;
    }
    if (!canPlay) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setPhase('loading');
    setPass(1);
    setVoiceFailed(false);
    setError('');
    if (masked) setTrial({ ...trial, completed: false });
    const failed = () => {
      if (signal.aborted) return;
      stop();
      setError('Die Audioausgabe ist fehlgeschlagen. Prüfe die Wiedergabe und versuche es erneut.');
    };
    try {
      await output.prepare('creator');
      signal.throwIfAborted();
      const line = text.trim();
      let speech = prepared;
      if (!speech) {
        if (!preview) throw Error('Keine Aufnahme gewählt.');
        try {
          speech = { voice, line, ...(await windowsSpeech(voice, line, signal)) };
          signal.throwIfAborted();
          setSample(speech);
        } catch {
          if (signal.aborted) return;
          stop();
          setVoiceFailed(true);
          setError(
            names[voice] +
              ' ist nicht verfügbar. Prüfe die lokale Windows-Vorschau und die installierten Windows-Stimmen.' +
              (voice === 'sarah'
                ? ' Sarah benötigt zusätzlich den Docker-Dienst betaclaw-sarah.'
                : ''),
          );
          return;
        }
      }
      const clip = selection ?? excerpt(speech, -1, padding);
      let timer: ReturnType<typeof setTimeout>;
      signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      // Only an explicit play action can start a finite series of repeats.
      const run = async (round: number) => {
        try {
          if (round > 1) await output.prepare('creator');
          if (signal.aborted) return;
          setPhase('playing');
          setPass(round);
          output.play(
            clip,
            () => {
              if (signal.aborted) return;
              if (round < passes) {
                setPhase('gap');
                timer = setTimeout(() => void run(round + 1), gap);
                return;
              }
              setPhase('idle');
              if (masked) setTrial({ ...trial, completed: true });
            },
            failed,
          );
        } catch {
          failed();
        }
      };
      await run(1);
    } catch {
      if (signal.aborted) return;
      stop();
      setError(
        'Keine Audioausgabe. Prüfe die Tonfreigabe und die Web-Audio-Unterstützung des Browsers.',
      );
    }
  }
  return (
    <>
      <div className={s.bar}>
        <button
          onClick={() => {
            stop();
            close();
          }}
        >
          ← {imported ? 'Importtest schließen' : 'Zurück zum Vergleich'}
        </button>
        {canCompare && !masked && (
          <label className={t.reference}>
            {trial ? 'Referenz' : 'Links'}
            <select
              aria-label={trial ? 'Vergleichsprofil' : 'Vergleichsprofil links'}
              disabled={busy}
              value={useMaster ? 'master' : 'standard'}
              onChange={(event) => {
                setTrial(undefined);
                setUseMaster(event.target.value === 'master');
              }}
            >
              <option value="standard">Standard</option>
              <option value="master">Master-Profil</option>
            </select>
          </label>
        )}
        {paired && (
          <button
            className={r.blind}
            aria-pressed={!!trial}
            disabled={busy || (!trial && !canPlay)}
            onClick={() => (trial ? setTrial(undefined) : shuffle())}
          >
            {trial ? 'Blindtest beenden' : 'Blindtest'}
          </button>
        )}
        <button aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
          <Icon name="zoom" />
          {zoom ? 'Porträt' : 'Mund'}
        </button>
      </div>
      <div className={s.stage}>
        {!portrait && <output>Wähle zuerst ein Porträt für den Sprechtest.</output>}
        {portrait &&
          labels.map((identity, i) => {
            const label = masked ? (i ? 'B' : 'A') : identity;
            return (
              <div key={i + ':' + attempt} className={s.panel}>
                <div className={s.surface} style={crop}>
                  <MasterHybrid
                    mouthOverride={compareMouth && identity === reference ? null : mouth}
                    stream={output.stream}
                    corrections={profile}
                    speechProfile={compareMouth || identity === target ? model : baseline}
                    waitForPair={paired && (!left || !right)}
                    state={phase === 'playing' ? 'speaking' : 'idle'}
                    expression="neutral"
                    label={label}
                    onFailure={fail}
                    onReady={i ? setRight : setLeft}
                  />
                </div>
                <span>{label}</span>
              </div>
            );
          })}
      </div>
      <div className={s.spoken + ' ' + t.speech + ' ' + r.controls}>
        {mouth !== undefined && (
          <small>
            {mouth ? 'Mundmodell in der Vorschau' : 'Standardmund'} · Die Stimme steuert die Lippen.
          </small>
        )}
        {imported && <small>Import in der Vorschau. Das Master-Profil wird nicht geändert.</small>}
        {preview ? (
          <>
            <div className={t.presets}>
              <label htmlFor="creator-voice">Sprechtest mit {names[voice]}</label>
              <button
                disabled={locked}
                onClick={() => {
                  sourceChanged();
                  setPreview(undefined);
                  setSample(undefined);
                }}
              >
                Eigene Audiodatei
              </button>
              <select
                value={voice}
                aria-label="Lokale Stimme"
                disabled={locked}
                onChange={(event) => {
                  sourceChanged();
                  setVoice(event.target.value as Voice);
                }}
              >
                {preview === 'sarah' && <option value="sarah">Sarah · DE</option>}
                <option value="de">Hedda · DE</option>
                <option value="en">Zira · EN</option>
              </select>
              <select
                value={preset}
                aria-label="Testsatz"
                disabled={locked}
                onChange={(event) => {
                  sourceChanged();
                  setPreset(Number(event.target.value));
                }}
              >
                {phrases.map(({ label }, index) => (
                  <option key={label} value={index}>
                    {title(index)}
                  </option>
                ))}
                <option value={-1}>Eigener Satz</option>
              </select>
            </div>
            <small id="creator-speech-focus">
              {phrases[preset]?.focus}{' '}
              {paired
                ? 'Beide Ansichten verwenden dieselbe Tonspur.'
                : 'Trainiere ein Profil für den direkten Vergleich.'}
            </small>
            <textarea
              id="creator-voice"
              aria-describedby="creator-speech-focus creator-speech-hint"
              placeholder="Eigenen Testsatz eingeben"
              rows={2}
              lang={english ? 'en' : 'de'}
              maxLength={maxLength}
              value={text}
              disabled={locked}
              onChange={(e) => {
                sourceChanged();
                setPreset(-1);
                setCustom(e.target.value);
              }}
            />
          </>
        ) : (
          <>
            <div className={t.presets}>
              <label htmlFor="creator-audio">Eigene Audiodatei</label>
              {canProbe && portrait && (
                <button disabled={locked} onClick={() => void loadSource()}>
                  Windows-Stimmen prüfen
                </button>
              )}
            </div>
            <small id="creator-audio-hint">
              WAV oder ein vom Browser unterstütztes Audioformat · bis 30 Sekunden und 12 MB. Die
              Aufnahme bleibt im Browser und wird nicht gespeichert.
            </small>
            <div className={r.file}>
              <input
                id="creator-audio"
                type="file"
                accept="audio/*,.wav"
                aria-describedby="creator-audio-hint"
                disabled={locked || !portrait || !visible}
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = '';
                  if (file) void loadSource(file);
                }}
              />
              <span>
                {prepared?.voice === 'file' ? prepared.name + ' · Ändern' : 'Aufnahme wählen …'}
              </span>
            </div>
          </>
        )}
        <button className={s.primary} disabled={!busy && !canPlay} onClick={() => void play()}>
          <Icon name={busy ? 'pause' : 'play'} />
          {!busy
            ? !preview
              ? 'Abspielen'
              : prepared
                ? 'Wiederholen'
                : 'Sprechen'
            : phase === 'playing' || phase === 'gap'
              ? 'Stoppen'
              : 'Abbrechen'}
        </button>
        {preview && (
          <small id="creator-speech-hint" className={t.hint}>
            {prepared
              ? 'Wiederholung ohne neue Sprachanfrage.'
              : 'Nur der Text geht an den lokalen Windows-Sprachdienst.'}
            <span>
              {text.length} / {maxLength}
            </span>
          </small>
        )}
        {(preview || prepared) && (
          <div className={r.tools}>
            <label>
              Durchgänge
              <select
                aria-label="Durchgänge"
                value={passes}
                disabled={busy}
                onChange={(event) => setPasses(Number(event.target.value))}
              >
                {[1, 2, 3, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}×
                  </option>
                ))}
              </select>
            </label>
            {passes > 1 && (
              <label>
                Pause
                <select
                  aria-label="Pause zwischen Durchgängen"
                  value={gap}
                  disabled={busy}
                  onChange={(event) => setGap(Number(event.target.value))}
                >
                  {[350, 750, 1500, 3000].map((n) => (
                    <option key={n} value={n}>
                      {n} ms
                    </option>
                  ))}
                </select>
              </label>
            )}
            {!!places.length && (
              <label>
                Lautstelle
                <select
                  aria-label="Lautstelle"
                  value={cue}
                  disabled={locked}
                  onChange={(event) => {
                    setTrial(undefined);
                    setCue(Number(event.target.value));
                  }}
                >
                  <option value={-1}>Ganzer Satz</option>
                  {places.map(({ index, label }) => (
                    <option key={index} value={index}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {cue >= 0 && selection && (
              <label>
                Kontext
                <select
                  aria-label="Kontext vor und nach Lautstelle"
                  value={padding}
                  disabled={locked}
                  onChange={(event) => {
                    setTrial(undefined);
                    setPadding(Number(event.target.value));
                  }}
                >
                  {[200, 350, 700, 1200].map((n) => (
                    <option key={n} value={n}>
                      ± {n} ms
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
        {(phase === 'playing' || phase === 'gap') && passes > 1 && (
          <output>
            Durchgang {pass} von {passes}
            {phase === 'gap' && ' · Pause'}
          </output>
        )}
        {prepared && (
          <small>
            {seconds(prepared.pcm.length)} ·{' '}
            {prepared.marks.length
              ? prepared.marks.length +
                (prepared.marks.length === 1 ? ' Lautmarke · ' : ' Lautmarken · ') +
                prepared.marks.filter(
                  (mark) => mark.id === 21 && mark.length > 0 && mark.sample < prepared.pcm.length,
                ).length +
                ' für M, B oder P'
              : 'Keine Lautmarken. Der Mund folgt nur dem Ton.'}
            {places.length > 0 && ' · Zeitmarken der Stimme, keine Messung der Lippensynchronität.'}
            {prepared.voice !== 'file' && !places.length && ' Kein prüfbarer Lautabschnitt.'}
          </small>
        )}
        {selection && cue >= 0 && (
          <small>
            Ausschnitt {seconds(selection.start)} – {seconds(selection.end)} ·{' '}
            {seconds(selection.pcm.length)}
          </small>
        )}
        {portrait && !ready && !avatarFailed && <output>Avatar wird geladen …</output>}
        {phase === 'reading' && <output>Aufnahme wird lokal gelesen …</output>}
        {phase === 'probing' && <output>Windows-Vorschau wird geprüft …</output>}
        {phase === 'loading' && (
          <output>
            {preview
              ? names[voice] + ' bereitet den Satz vor …'
              : 'Audioausgabe wird vorbereitet …'}
          </output>
        )}
        {error && <p role="alert">{error}</p>}
        {voiceFailed && preview && (
          <button
            className={t.retry}
            onClick={() => {
              // Recover without revealing which side uses which profile. A new
              // source still requires an explicit playback and a fresh judgment.
              setCue(-1);
              setVoice(fallback);
              setVoiceFailed(false);
              setError('');
              if (masked) setTrial({ ...trial, series: crypto.randomUUID(), completed: false });
            }}
          >
            Zu {names[fallback]} wechseln
          </button>
        )}
        {avatarFailed && (
          <button
            className={t.retry}
            onClick={() => {
              setAvatarFailed(false);
              setLeft(false);
              setRight(false);
              setError('');
              setAttempt((value) => value + 1);
            }}
          >
            <Icon name="reset" />
            Avatar erneut laden
          </button>
        )}
        {trial && paired && (
          <SpeechTestReview
            key={voice}
            trial={trial}
            labels={labels}
            busy={busy || !ready || !visible || !draft.ready}
            onChoice={vote}
            shuffle={shuffle}
          />
        )}
        {!draft.ready && <output>Blindtest-Protokoll wird geladen …</output>}
        {draft.error && <p role="alert">Lokales Protokoll · {draft.error}</p>}
        <div className={r.history} hidden={masked || !results.length}>
          <SpeechTestLog protocol={protocol} saved={draft.saved} clear={() => setResults([])} />
        </div>
      </div>
    </>
  );
}
