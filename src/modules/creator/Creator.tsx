'use client';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import { fetchMasterSettings } from '../master/api';
import {
  activatePortrait,
  validPortrait,
  type PersonalPortrait,
} from '../master/avatar/personalPortrait';
import {
  CreatorPortrait,
  CreatorScope,
  CreatorVisible,
  useCreatorScope,
  useCreatorPortrait,
} from './creatorContext';
import { useCreatorDraft } from './creatorDraft';
import { inspectPhotoSource } from './avatarReferenceImage';
import { datasetClipLimit, datasetPhotoBytes } from './avatarDatasetFormat';
import { NavigateView } from '../app-shell/navigation';
import { View } from '@/shared/domain/types';
import { Inspector, historyFor } from './Inspector';
import { Icon } from './Icon';
import { accepted, restore, download, project } from './project';
import { ProjectStorageFeedback, useProjectStorage } from './ProjectStorage';
import { AvatarTrainingWorkbench, AvatarWorkspaces } from './AvatarTrainingWorkbench';
import { MouthStudio, useMouthStudio } from './MouthStudio';
import { fileSize, material, mediaFiles, nextScan, retainScan, type Item } from './media';
import { faceObj, facePositions } from './faceGeometry';
import Image from 'next/image';
import { neutral } from '../master/avatar/corrections';
import { scan, inFrame, visible, type Scan } from './scan';
import { TrainingPanel } from './TrainingPanel';
import { useSpeechActivation } from './useSpeechActivation';
import { SpeechTest } from './SpeechTest';
import type { SpeechModel } from '../master/avatar/speechModel';
import type { ReferenceRun } from './referenceRun';
import {
  coverage,
  fit,
  inspectDataset,
  defaultTrainingSettings,
  isTrainingSettings,
  type Report,
  type TrainingSettings,
} from './training';
import { Viewer } from './Viewer';
import s from './Creator.module.css';

function measured(file?: File, result?: Scan, sha256?: string): PersonalPortrait | undefined {
  if (!file || !sha256 || !result || result.duration || !result.frames[0]) return;
  const portrait = {
    file,
    sha256,
    width: result.width,
    height: result.height,
    face: result.frames[0].face,
  };
  if (validPortrait(portrait)) return portrait;
}

function assignRoles(entries: Item[], prior: Item[] = []) {
  let hasTrain = prior.some((i) => i.role === 'train'),
    hasTest = prior.some((i) => i.role === 'test');
  for (const item of entries) {
    if (!item.file.type.startsWith('video/')) continue;
    item.role ??= hasTrain && !hasTest ? 'test' : 'train';
    if (item.role === 'train') hasTrain = true;
    if (item.role === 'test') hasTest = true;
  }
  return entries;
}
function Recognition({ result, index }: { result: Scan; index: number }) {
  const frame = result.frames[index];
  const { analysis, sourceSignals } = result;
  const body = frame.body.filter(visible).length;
  const neck = frame.extra.filter((n, i) => i >= 478 * 3 && i % 3 === 2 && n > 0).length;
  const extra = frame.extra.filter((n, i) => i < 478 * 3 && i % 3 === 2 && n > 0).length;
  const angle =
    result.frames.some((f) => (f.yaw ?? 0) > 18) && result.frames.some((f) => (f.yaw ?? 0) < -18);
  return (
    <section className={s.recognition}>
      <h2>Erkennung</h2>
      {(
        [
          ['face', 'Gesicht', frame.face.filter(inFrame).length, 478],
          ['person', 'Körper', body, 33],
          ['neck', 'Hals', neck, 64],
        ] as const
      ).map(([icon, label, count, max]) => (
        <div key={label}>
          <Icon name={icon} />
          {label}
          <small>{icon === 'neck' && frame.neckGuide ? 'Raster' : count + ' / ' + max}</small>
          {count === max ? (
            <Icon name="check" />
          ) : (
            <b data-partial={count > 0}>{count > 0 ? '◐' : '–'}</b>
          )}
        </div>
      ))}
      <p>
        <Icon name="info" />
        {!frame.face.length
          ? 'Kein Gesicht erkannt. Wähle eine nähere Aufnahme.'
          : frame.face.some((p) => !inFrame(p))
            ? 'Ein Teil des Gesichts liegt außerhalb des Bildes.'
            : !result.duration
              ? 'Gesicht vollständig erkannt.'
              : !visible(frame.body[11]) || !visible(frame.body[12])
                ? 'Beide Schultern müssen im Bild sein.'
                : !angle
                  ? 'Für beide Seiten noch Kopfdrehungen nach links und rechts aufnehmen.'
                  : 'Beide Drehrichtungen im Material vorhanden.'}
      </p>
      <small>
        {result.duration
          ? extra +
            ' zusätzliche Gesichtspunkte mit Bewegung · ' +
            Math.min(24, result.frames.length / result.duration)
              .toFixed(1)
              .replace('.', ',') +
            ' Hz'
          : frame.neckGuide
            ? 'Gestrichelt ist das geschätzte Halsraster. Die Bewegung lässt sich im Video messen.'
            : 'Bewegungsmessung nur bei Videos'}
        {sourceSignals && (
          <>
            <br />
            {sourceSignals.timing.observed} von {sourceSignals.samples} Bildzeitstempeln gemessen
            {sourceSignals.timing.duplicateTimestamps > 0 &&
              ' · ' + sourceSignals.timing.duplicateTimestamps + ' Wiederholungen'}
            {sourceSignals.coverage.criticalCrop > 0 &&
              ' · Augen oder Mund bei ' +
                sourceSignals.coverage.criticalCrop +
                ' Messungen angeschnitten'}
          </>
        )}
        {analysis && (
          <>
            <br />
            Analyse: {analysis.accelerated ? 'GPU' : 'CPU'} · {analysis.width} × {analysis.height} ·{' '}
            {(analysis.elapsedMs / 1000).toFixed(1).replace('.', ',')} s
          </>
        )}
      </small>
    </section>
  );
}
// Master owns the identity. The selected inbox persona can belong to a different conversation.
export function PersonaCreator({ active }: { active: boolean }) {
  const [persona, setPersona] = useState<{ id: string; name: string }>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void fetchMasterSettings()
      .then(({ persona }) => {
        if (!persona?.id?.trim()) throw Error();
        if (!cancelled) {
          setFailed(false);
          setPersona(persona);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [active, attempt]);
  if (failed && !persona)
    return (
      <div className={s.empty}>
        <p role="alert">
          Die Master-Persona konnte nicht geladen werden. Prüfe die Verbindung und ob Master
          aktiviert ist.
        </p>
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            retry((v) => v + 1);
          }}
        >
          Erneut versuchen
        </button>
      </div>
    );
  if (!persona) return <output>Master-Persona wird geladen …</output>;
  return (
    <CreatorScope.Provider value={persona.id} key={persona.id}>
      <Creator active={active} personaName={persona.name} />
    </CreatorScope.Provider>
  );
}

export default function Creator({
  active = true,
  personaName,
}: {
  active?: boolean;
  personaName?: string;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const base = items.find((item) => item.base);
  const portrait = useMemo(
    () => measured(base?.file, base?.result, base?.photoHash),
    [base?.file, base?.result, base?.photoHash],
  );
  return (
    <CreatorPortrait.Provider value={portrait}>
      <Workspace active={active} items={items} setItems={setItems} personaName={personaName} />
    </CreatorPortrait.Provider>
  );
}

function Workspace({
  active,
  items,
  setItems,
  personaName,
}: {
  active: boolean;
  items: Item[];
  setItems: React.Dispatch<React.SetStateAction<Item[]>>;
  personaName?: string;
}) {
  const navigate = useContext(NavigateView);
  const confirm = useConfirmDialog();
  const scope = useCreatorScope();
  const portrait = useCreatorPortrait();
  const [applying, setApplying] = useState(false);
  const [training, setTraining] = useState(false);
  const [avatarTraining, setAvatarTraining] = useState(
    () =>
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('studio') === 'training',
  );
  function changeWorkspace(training: boolean) {
    setAvatarTraining(training);
    const url = new URL(location.href);
    if (url.searchParams.get('studio') === 'training') {
      url.searchParams.delete('studio');
      window.history.replaceState(window.history.state, '', url);
    }
  }
  const activation = useSpeechActivation();
  const mouth = useMouthStudio();
  const projectStorage = useProjectStorage();
  const [audition, setAudition] = useState<SpeechModel>();
  const [settings, setSettings] = useState(defaultTrainingSettings);
  // A pinned run is comparable across setting changes only. Any change to
  // measurements, split or trim invalidates both results together.
  const [{ report, reference }, setRun] = useState<{
    report?: Report;
    reference?: ReferenceRun;
  }>({});
  const [selected, setSelected] = useState(0);
  const [history, setHistory] = useState(() => historyFor(neutral));
  const [notice, setNotice] = useState('');
  const [status, setStatus] = useState('');
  const [pending, setPending] = useState<{ url: string; percent: number }>();
  const progress = pending?.url === items[selected]?.url ? (pending?.percent ?? 0) : 0;
  const fileInput = useRef<HTMLInputElement>(null);
  const videosOnly = useRef(false);
  const selectedUrl = items[selected]?.url;
  const selectedFile = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const file = selectedFile.current;
    const list = file?.parentElement;
    if (!active || avatarTraining || !file || !list) return;
    // Keep the preview in place when a file is imported on a narrow screen.
    const bounds = list.getBoundingClientRect();
    const entry = file.getBoundingClientRect();
    if (entry.top < bounds.top) list.scrollTop += entry.top - bounds.top;
    else if (entry.bottom > bounds.bottom) list.scrollTop += entry.bottom - bounds.bottom;
    if (entry.left < bounds.left) list.scrollLeft += entry.left - bounds.left;
    else if (entry.right > bounds.right) list.scrollLeft += entry.right - bounds.right;
  }, [selectedUrl, active, avatarTraining]);
  const projectInput = useRef<HTMLInputElement>(null);
  const urls = useRef(new Set<string>());
  const openVersion = useRef(0);
  const selectedItem = items[selected];
  const result = selectedItem?.result;

  const [index, select] = useState(0);
  const current = result ? Math.min(result.frames.length - 1, index) : index;
  const meshFrame = result?.frames[current];
  const meshAspect = result ? result.width / result.height : 0;
  const canExportMesh = useMemo(
    () => !!meshFrame && !!facePositions(meshFrame, meshAspect),
    [meshFrame, meshAspect],
  );
  const { profile } = history;

  useEffect(() => {
    const owned = urls.current;
    return () => {
      openVersion.current = 0;
      owned.forEach((url) => URL.revokeObjectURL(url));
      owned.clear();
    };
  }, []);

  // Run a single tracker at a time. Unselected clips only need the small
  // acoustic rows after analysis. The displayed motion stays resident.
  const job = nextScan(items, selectedItem);
  const jobFile = job?.file,
    jobUrl = job?.url,
    cachedTake = job?.take;
  // Blob URLs and WeakMap-backed evaluation proofs belong to this page only.
  // Recreate URLs and re-score the stored measurements before offering activation.
  const snapshot = useMemo(
    () => ({
      items: items.map(({ url: _url, ...item }) => item),
      selected,
      history,
      settings,
      reference: reference && { name: reference.name, settings: reference.settings },
      trained: !!report,
      training,
      avatarTraining,
      audition,
    }),
    [items, selected, history, settings, reference, report, training, avatarTraining, audition],
  );
  const draft = useCreatorDraft(
    'profile-v1',
    snapshot,
    (saved) => {
      const sources = material(saved.items.map((item) => item.file));
      const restored = sources.map(({ url }, i) => ({ ...saved.items[i], url }));
      restored.forEach((item) => urls.current.add(item.url));
      setItems(restored);
      setSelected(saved.selected);
      select(restored[saved.selected]?.frame ?? 0);
      setHistory(saved.history);
      setTraining(saved.training);
      if (new URLSearchParams(location.search).get('studio') !== 'training')
        setAvatarTraining(saved.avatarTraining);
      setSettings(saved.settings);
      setAudition(saved.audition);
      const batch = saved.trained ? inspectDataset(restored).batch : undefined;
      setRun({
        reference: saved.reference,
        report:
          batch && batch.train.length && batch.test.length ? fit(batch, saved.settings) : undefined,
      });
    },
    {
      busy: !!jobFile || applying || projectStorage.writing,
      empty: !items.length && !history.past.length && !audition && !avatarTraining && !training,
    },
  );
  const displayed = useRef(selectedUrl);
  const previousDisplay = useRef<string | undefined>(undefined);
  useEffect(() => {
    previousDisplay.current = displayed.current;
    displayed.current = selectedUrl;
  }, [selectedUrl]);
  useEffect(() => {
    if (!draft.ready || !jobFile || !jobUrl) return;
    const file = jobFile,
      url = jobUrl;
    const controller = new AbortController();
    const { signal } = controller;
    async function analyze() {
      const source = file.type.startsWith('image/')
        ? await inspectPhotoSource(file, signal)
        : undefined;
      const value = await scan(
        file,
        url,
        signal,
        (percent) => {
          if (!signal.aborted) setPending({ url, percent });
        },
        cachedTake,
      );
      return { value, hash: source?.sha256 };
    }
    void analyze()
      .then(({ value, hash }) => {
        if (signal.aborted) return;
        if (cachedTake && cachedTake !== value.take) setRun({});
        const counts = coverage(value.frames);
        const shown = displayed.current,
          previous = previousDisplay.current;
        setItems((items) => {
          const next = retainScan(items, url, value, counts, shown, previous);
          if (!hash) return next;
          const usable = !!measured(file, value, hash);
          const first = usable && !items.some((i) => i.base);
          return next.map((item) =>
            item.url === url
              ? { ...item, photoHash: hash, base: usable && (item.base || first) }
              : item,
          );
        });
      })
      .catch((error) => {
        if (signal.aborted) return;
        if (cachedTake) setRun({});
        setItems((previous) =>
          previous.map((item) =>
            item.url === url
              ? {
                  ...item,
                  error: error instanceof Error ? error.message : 'Fehler bei der Analyse.',
                }
              : item,
          ),
        );
      });
    return () => {
      controller.abort();
      setPending(undefined);
    };
  }, [jobFile, jobUrl, cachedTake, draft.ready, setItems]);

  function editRun() {
    setRun(({ reference }) => ({ reference }));
  }
  function changeSettings(next: TrainingSettings) {
    if (!isTrainingSettings(next)) return;
    setSettings(next);
    editRun();
  }
  function choose(i: number) {
    if (i === selected) return;
    setItems((items) =>
      items.map((item, k) => (k === selected ? { ...item, frame: current } : item)),
    );
    setSelected(i);
    select(items[i].frame);
    setStatus('');
  }
  async function remove(i: number) {
    const item = items[i];
    if (
      !(await confirm({
        title: item.base ? 'Porträt aus dem Projekt entfernen?' : 'Quelle entfernen?',
        description:
          item.file.name +
          ' und die zugehörigen Messungen werden aus dem Entwurf entfernt. Originaldatei und bereits aktivierter Avatar bleiben erhalten.',
        tone: 'danger',
        confirmLabel: 'Entfernen',
        cancelLabel: 'Abbrechen',
      }))
    )
      return;
    if (!urls.current.has(item.url)) return;
    openVersion.current++;
    if (item.role) setRun({});
    urls.current.delete(item.url);
    URL.revokeObjectURL(item.url);
    const remaining = items.filter((entry) => entry !== item);
    const next = selected > i ? selected - 1 : Math.min(selected, remaining.length - 1);
    setItems((items) => items.filter((entry) => entry.url !== item.url));
    setSelected(Math.max(0, next));
    if (i === selected) select(remaining[next]?.frame ?? 0);
    setStatus('');
  }
  function switchPanel(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? false : event.key === 'End' ? true : !training;
    setTraining(next);
    event.currentTarget.parentElement?.querySelectorAll('button')[Number(next)]?.focus();
  }
  function pick(filter?: 'video' | 'image') {
    const input = fileInput.current;
    if (!input) return;
    videosOnly.current = filter === 'video';
    input.accept = accepted.filter((type) => !filter || type.startsWith(filter + '/')).join(',');
    input.click();
  }
  function append(files: File[], onlyVideo = false) {
    if (!files.length) return;
    const valid = mediaFiles(files, onlyVideo);
    if (!valid.length) {
      setStatus(
        !onlyVideo &&
          files.some(
            (file) =>
              file.size > datasetPhotoBytes &&
              (file.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(file.name)),
          )
          ? 'Zu großes Foto. Wähle JPEG, PNG oder WebP bis 20 MiB.'
          : files.some((file) => file.size > datasetClipLimit)
            ? 'Zu große Datei. Videos dürfen höchstens 150 MB groß sein.'
            : onlyVideo
              ? 'Bitte MP4, MOV oder WebM wählen.'
              : 'Bitte PNG, JPEG, WebP, MP4, MOV oder WebM wählen.',
      );
      return;
    }
    if (valid.length + items.length > 100) {
      setStatus('Maximal 100 Dateien. Noch verfügbar: ' + (100 - items.length) + '.');
      return;
    }
    let entries: Item[];
    try {
      entries = assignRoles(material(valid), items);
    } catch {
      setStatus('Import fehlgeschlagen. Bitte weniger Dateien auf einmal auswählen.');
      return;
    }
    openVersion.current++;
    if (entries.some((i) => i.role)) {
      setTraining(true);
      setRun({});
    }
    entries.forEach((item) => urls.current.add(item.url));
    setItems((items) => [
      ...items.map((item, i) => (i === selected ? { ...item, frame: current } : item)),
      ...entries,
    ]);
    setSelected(items.length);
    select(0);
    setStatus(
      valid.length === files.length
        ? ''
        : 'Leere, zu große oder nicht unterstützte Dateien übersprungen. Fotos bis 20 MiB, Videos bis 150 MB.',
    );
  }
  async function open(file: File) {
    const version = ++openVersion.current;
    try {
      const restored = await restore(file);
      if (version !== openVersion.current) return;
      if (
        urls.current.size &&
        !(await confirm({
          title: 'Projekt ersetzen?',
          description:
            'Aktuelles Projekt und lokalen Entwurf durch die Datei ersetzen? Das Avatar-Training bleibt erhalten.',
          tone: 'danger',
          confirmLabel: 'Ersetzen',
          cancelLabel: 'Abbrechen',
        }))
      )
        return;
      if (version !== openVersion.current) return;
      const entries = assignRoles(
        material(restored.files).map((item, i) => ({
          role: restored.roles[i],
          segment: restored.segments[i],
          ...item,
          base: i === restored.base,
        })),
      );
      urls.current.forEach((url) => URL.revokeObjectURL(url));
      urls.current.clear();
      setAudition(undefined);
      setRun({ reference: restored.reference });
      setSettings(restored.settings);
      setTraining(entries.some((i) => i.role));
      entries.forEach((item) => urls.current.add(item.url));
      setItems(entries);
      setSelected(restored.selected);
      select(restored.frame);
      setHistory(historyFor(restored.profile));
      setStatus('');
      projectStorage.loaded();
      setNotice('');
    } catch {
      if (version === openVersion.current) setStatus('Projektdatei ungültig oder beschädigt.');
    }
  }
  const preview = training && report?.model.enabled.some(Boolean) ? report.model : undefined;
  const candidate = measured(selectedItem?.file, result, selectedItem?.photoHash);
  async function apply() {
    if (!portrait || applying) {
      setNotice('Wähle zuerst ein Foto mit vollständig sichtbarem Gesicht.');
      return;
    }
    setApplying(true);
    try {
      await activatePortrait(scope, portrait, profile);
      setNotice('In Master aktiv · ' + portrait.file.name);
    } catch {
      setNotice('Porträt nicht übernommen. Prüfe den lokalen Speicherplatz.');
    } finally {
      setApplying(false);
    }
  }
  if (!draft.ready) return <output>Lokalen Entwurf laden …</output>;
  return (
    <CreatorVisible.Provider value={active && !avatarTraining}>
      <section
        lang="de"
        aria-label="Avatar Creator"
        className={s.root}
        style={active ? undefined : { display: 'none' }}
      >
        <input
          hidden
          ref={fileInput}
          aria-label="Material importieren"
          type="file"
          multiple
          accept={accepted.join(',')}
          onChange={(e) => {
            append(Array.from(e.target.files ?? []), videosOnly.current);
            e.target.value = '';
          }}
        />
        <input
          hidden
          ref={projectInput}
          aria-label="Projektdatei"
          type="file"
          accept=".bcavatar"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void open(file);
            e.target.value = '';
          }}
        />
        <header className={s.header}>
          <div className={s.brand}>
            <Icon name="cube" />
            <h2>Creator</h2>
          </div>
          <div className={s.workspaces}>
            <AvatarWorkspaces active={avatarTraining} change={changeWorkspace} />
          </div>
          {navigate && (
            <button
              type="button"
              className={s.studioLink}
              title="In Master Studio ein 3D-Modell auswählen und Bewegung trainieren"
              onClick={() => navigate(View.MASTER, 'avatar')}
            >
              3D-Avatar <Icon name="arrow" />
            </button>
          )}
          {!avatarTraining && (
            <div className={s.projectActions}>
              <button type="button" onClick={() => projectInput.current?.click()}>
                <Icon name="folder" />
                Projekt öffnen
              </button>
              <button
                type="button"
                className={s.saveProject}
                disabled={!items.length || projectStorage.writing}
                title="Enthält Originaldateien samt Ton, Korrekturen, Rollen, Ausschnitte, Trainings- und Referenzeinstellungen. Profile und Prüfberichte separat sichern."
                onClick={() =>
                  projectStorage.save(() =>
                    project(
                      items.map((item) => item.file),
                      profile,
                      selected,
                      current,
                      items.findIndex((item) => item.base),
                      items.map((item) => item.role),
                      items.map((item) => item.segment),
                      settings,
                      reference,
                    ),
                  )
                }
              >
                <Icon name="save" />
                Projekt speichern
              </button>
            </div>
          )}
          <button
            type="button"
            className={s.masterLink}
            title="Master-Gespräch mit dem zuletzt aktivierten Avatar öffnen"
            onClick={() => navigate?.(View.MASTER)}
          >
            Master <Icon name="arrow" />
          </button>
        </header>
        {draft.error && scope && <output role="alert">{draft.error}</output>}
        <AvatarTrainingWorkbench
          active={active && avatarTraining}
          available={items}
          reviewMouth={(setup) => {
            const base = items.findIndex((i) => i.base);
            if (base >= 0) choose(base);
            mouth.setDraft(setup);
            mouth.setShape(4);
            mouth.setOpen(true);
            mouth.setBaseline(false);
            setTraining(false);
            changeWorkspace(false);
          }}
        />
        {!avatarTraining && <ProjectStorageFeedback {...projectStorage} />}
        <div
          className={s.layout}
          hidden={avatarTraining}
          style={avatarTraining ? { display: 'none' } : undefined}
        >
          <aside className={s.library} aria-label="Material">
            <h2>
              Material
              <span aria-hidden="true">{items.length}</span>
            </h2>
            <div className={s.draft}>
              <small>
                {personaName} ·{' '}
                {draft.saving
                  ? 'Speichert …'
                  : draft.saved
                    ? 'Lokal gesichert'
                    : 'Nur in diesem Browser'}
              </small>
              {portrait && (
                <strong title={portrait.file.name}>Porträt · {portrait.file.name}</strong>
              )}
            </div>
            <button
              type="button"
              className={s.drop}
              title="Dateien auswählen oder hier ablegen"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                append(Array.from(e.dataTransfer.files));
              }}
              onClick={() => pick()}
            >
              <Icon name="plus" />
              <span>
                <b>Bilder & Videos</b>
                <small>Dateien importieren</small>
              </span>
            </button>
            {status && <output>{status}</output>}
            <div className={s.files}>
              {items.map(({ url, file, result: info, thumbnail, base }, i) => (
                <div
                  ref={i === selected ? selectedFile : undefined}
                  key={url}
                  data-selected={i === selected}
                >
                  <button onClick={() => choose(i)} title={file.name} aria-pressed={i === selected}>
                    {thumbnail ? (
                      <Image width={56} height={56} unoptimized alt="" src={thumbnail} />
                    ) : (
                      <Icon name="person" />
                    )}
                    <span>
                      <b>{file.name}</b>
                      <small>
                        {pending?.url === url
                          ? 'Analyse · ' + pending.percent + ' %'
                          : items[i].error
                            ? 'Analyse gestoppt'
                            : info
                              ? info.width + ' × ' + info.height
                              : thumbnail
                                ? 'Analysiert'
                                : items[i].role === 'off'
                                  ? 'Aus · Bei Auswahl analysieren'
                                  : 'Wartet auf Analyse'}
                      </small>
                      <small>
                        {fileSize(file.size)} ·{' '}
                        {file.type.startsWith('video/') ? 'Video' : base ? 'Porträt' : 'Bild'}
                      </small>
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={file.name + ' entfernen'}
                    title={file.name + ' entfernen'}
                    onClick={() => void remove(i)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              ))}
            </div>
            {candidate && !selectedItem.base && (
              <button
                className={s.primary}
                type="button"
                onClick={() => {
                  setItems((previous) =>
                    previous.map((item) => ({ ...item, base: item.url === selectedUrl })),
                  );
                  setNotice('Vorschau · noch nicht angewendet');
                  setTraining(false);
                }}
              >
                Als Porträt verwenden
              </button>
            )}
            {result && !result.duration && !candidate && (
              <output>
                Kein vollständiges Gesicht erkannt. Wähle ein scharfes Foto von vorn mit sichtbarer
                Stirn und Kinn.
              </output>
            )}
            {result && <Recognition result={result} index={current} />}
            {meshFrame && canExportMesh && (
              <button
                className={s.export}
                onClick={() => {
                  const blob = faceObj(meshFrame, meshAspect);
                  if (!blob) return;
                  try {
                    download(blob, 'Gesicht-' + (current + 1) + '.obj');
                  } catch {
                    setStatus('OBJ-Download fehlgeschlagen.');
                  }
                }}
              >
                <Icon name="download" />
                Referenznetz · OBJ
              </button>
            )}
          </aside>
          <section className={s.viewer} aria-label="Vorschau">
            {training && audition ? (
              <SpeechTest
                imported
                profile={profile}
                candidate={audition}
                close={() => setAudition(undefined)}
              />
            ) : result ? (
              <Viewer
                mouth={training ? undefined : mouth.preview}
                key={selectedItem.url}
                scan={result}
                segment={selectedItem.role === 'train' ? selectedItem.segment : undefined}
                model={preview}
                url={selectedItem.url}
                index={current}
                select={select}
                base={selectedItem.base}
                profile={profile}
              />
            ) : (
              <div className={s.empty}>
                <Icon name="cube" />
                {selectedItem?.error ? (
                  <>
                    <p role="alert">{selectedItem.error}</p>
                    <button
                      onClick={() =>
                        setItems(
                          items.map((item) =>
                            item === selectedItem ? { ...item, error: undefined } : item,
                          ),
                        )
                      }
                    >
                      Erneut versuchen
                    </button>
                  </>
                ) : selectedItem ? (
                  <>
                    <output aria-live="off">
                      {progress < 8
                        ? 'Quelle und Erkennung laden'
                        : progress >= 95 && !cachedTake
                          ? 'Tonspur prüfen'
                          : 'Lokale Analyse'}{' '}
                      · {progress} %
                    </output>
                    <progress aria-label="Lokale Analyse" value={progress} max="100" />
                    <button
                      onClick={() => {
                        if (selectedItem.take) setRun({});
                        setItems(
                          items.map((item) =>
                            item === selectedItem
                              ? { ...item, error: 'Analyse abgebrochen.' }
                              : item,
                          ),
                        );
                      }}
                    >
                      Abbrechen
                    </button>
                  </>
                ) : (
                  <div className={s.start}>
                    <h2>Eigenen Avatar erstellen</h2>
                    <p>
                      Wähle ein gut beleuchtetes Foto von vorn. Halte den Mund entspannt und zeige
                      das ganze Gesicht.
                    </p>
                    <button type="button" className={s.primary} onClick={() => pick('image')}>
                      Porträt auswählen
                    </button>
                    <small>JPEG, PNG oder WebP · bis 20 MiB</small>
                    <p>
                      Dein Entwurf mit Originalen und Messungen bleibt in diesem Browser. Mit
                      „Profil in Master anwenden“ aktivierst du das Porträt.
                    </p>
                  </div>
                )}
              </div>
            )}
          </section>
          <div className={s.settings}>
            <fieldset className={s.tabs} aria-label="Profilbereich">
              <button
                type="button"
                onKeyDown={switchPanel}
                aria-pressed={!training}
                onClick={() => setTraining(false)}
              >
                Korrekturen
              </button>
              <button
                type="button"
                title="Sprachtraining und Stimmprofil"
                onKeyDown={switchPanel}
                aria-pressed={training}
                onClick={() => setTraining(true)}
              >
                Sprachtraining
              </button>
            </fieldset>
            {training ? (
              <TrainingPanel
                activation={activation}
                items={items}
                audition={{ model: audition, change: setAudition }}
                pending={pending}
                selected={selected}
                frame={current}
                trim={(segment) => {
                  setRun({});
                  setItems((prev) =>
                    prev.map((item, i) => (i === selected ? { ...item, segment } : item)),
                  );
                }}
                choose={choose}
                add={() => pick('video')}
                report={report}
                settings={settings}
                setSettings={changeSettings}
                comparison={{
                  reference,
                  pin: (next) => setRun((run) => ({ ...run, reference: next })),
                  restore: changeSettings,
                }}
                edit={editRun}
                finish={(value) => {
                  setRun((run) => ({ ...run, report: value }));
                  const i = items.findIndex((item) => item.role === 'test');
                  if (i !== -1) {
                    choose(i);
                    const rows = items[i].take?.rows ?? [];
                    const start = rows.findIndex(
                      (r, k) => k >= 12 && r.target && r.target[0] > 0.25,
                    );
                    if (start >= 0) select(start);
                  }
                }}
                change={(url, role) => {
                  setRun({});
                  setItems((prev) => prev.map((i) => (i.url === url ? { ...i, role } : i)));
                }}
              />
            ) : (
              <Inspector
                history={history}
                canApply={!!portrait && !applying}
                notice={notice}
                mouthStudio={<MouthStudio studio={mouth} />}
                change={(next) => {
                  setHistory(next);
                  setNotice('Vorschau · noch nicht angewendet');
                }}
                apply={() => void apply()}
              />
            )}
          </div>
        </div>
      </section>
    </CreatorVisible.Provider>
  );
}
