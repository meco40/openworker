import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import { useCreatorDraft } from './creatorDraft';
import { useCreatorScope } from './creatorContext';
import { hashBlob } from './hashBlob';
import {
  avatarEvidenceFor,
  saveAvatarDataset,
  readAvatarDataset,
  inspectAvatarDataset,
  type AvatarAnnotation,
  type AvatarDatasetInput,
  type AvatarDatasetKind,
  type AvatarDatasetRole,
} from './avatarDataset';
import { datasetClipLimit, type AvatarExclusion, type AvatarManifest } from './avatarDatasetFormat';
import { readMouth } from './MouthStudio';
import type { MouthSetup } from '../master/avatar/mouthModel';
import { readReceipt, type TrainingReceipt } from './trainingReceipt';
import { categoryLabels, SegmentMarkers } from './AvatarSegmentMarkers';
import { AvatarLearningExclusions } from './AvatarLearningExclusions';
import { AvatarTrainerGuide } from './AvatarTrainerGuide';
import { AvatarReferencePhotos, PhotoInspector, useReferencePhotos } from './AvatarReferencePhotos';
import { StudioPreview, StudioTabs, StudioComparison, type StudioTab } from './AvatarStudioPieces';
import { TrainingWorkspaceGroup } from './TrainingWorkspaceGroup';
import type { TrainingClip, TrainingGroup } from './TrainingWorkspaceRoles';
import { Icon } from './Icon';
import { fileSize, mediaFiles, type Item } from './media';
import { download, type DownloadLink } from './project';
import { scan } from './scan';
import s from './AvatarTrainingWorkbench.module.css';

type Clip = TrainingClip & { sha256?: string };
type Relationship = NonNullable<AvatarDatasetInput['relationship']>;
type Work = { label: string; done: number; total: number; fraction?: number };
type Consent = { rights: boolean; separateRecordings: boolean; sameTarget: boolean };
const unchecked: Consent = { rights: false, separateRecordings: false, sameTarget: false };
const roles = [
  ['off', 'Nicht verwenden'],
  ['motion-train', 'Bewegung · Lernen'],
  ['motion-eval', 'Bewegung · Validierung'],
  ['target', 'Zielaussehen · Lernen'],
  ['target-eval', 'Zielaussehen · Validierung'],
] as const satisfies readonly [AvatarDatasetRole, string][];
const relationships = [
  ['unassigned', 'Nicht zugeordnet'],
  ['target', 'Zielperson'],
  ['other', 'Andere Person'],
] as const satisfies readonly [Relationship, string][];
const isAppearance = (role: AvatarDatasetRole) => role === 'target' || role === 'target-eval';
const isValidation = (role: AvatarDatasetRole) => role === 'target-eval' || role === 'motion-eval';
const isTraining = (role: AvatarDatasetRole) => role === 'target' || role === 'motion-train';
const laneLabels = { motion: 'Bewegungsquellen', appearance: 'Zielaufnahmen' };
const laneTitles = { motion: 'Bewegungs-Quelldatensatz', appearance: 'Zielaussehen' };
const filenames = {
  motion: 'Creator-Bewegung.bcdataset',
  appearance: 'Creator-Zielavatar.bcdataset',
};
const decimal = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
const preciseSeconds = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 6 });
const maxFiles = 24;
const observedFrames = (clip: Clip) =>
  clip.avatarEvidence?.samples.filter((row) => row.state === 'observed').length ?? 0;
const inLane = (clip: Clip, kind: AvatarDatasetKind) =>
  clip.role !== 'off' &&
  (kind === 'appearance' ? isAppearance(clip.role) : !isAppearance(clip.role));
function marks(clipList: Clip[]) {
  const annotations = clipList.flatMap((clip) => clip.annotations ?? []);
  return Object.entries(categoryLabels)
    .map(
      ([category, label]) =>
        label + ' ' + annotations.filter((item) => item.category === category).length,
    )
    .join(' · ');
}

export function AvatarWorkspaces({
  active,
  change,
}: {
  active: boolean;
  change: (active: boolean) => void;
}) {
  return (
    <fieldset className={s.workspaces} aria-label="Creator-Arbeitsbereich">
      <button type="button" aria-pressed={!active} onClick={() => change(false)}>
        Profilwerkstatt
      </button>
      <button type="button" aria-pressed={active} onClick={() => change(true)}>
        Avatar-Training
      </button>
    </fieldset>
  );
}

function Receipt({ result }: { result: TrainingReceipt }) {
  const percent = new Intl.NumberFormat('de-DE', {
    maximumFractionDigits: 1,
    signDisplay: 'exceptZero',
  });
  return (
    <section className={s.receipt} aria-label="Ergebnis des GPU-Laufs">
      <span className={s.eyebrow}>
        {result.mouth ? 'Mundmodell · Lokaler Prüfbericht' : 'Lokaler Prüfbericht'}
      </span>
      <h3 className={result.passed ? s.good : s.warning}>
        {result.passed ? 'Messziel erreicht' : 'Messziel verfehlt'}
      </h3>
      <p>
        {result.frames} von {result.available} Videobildern und {result.photos} Fotos im Training.{' '}
        {result.checked} Bilder separat geprüft.
      </p>
      <dl className={s.metrics}>
        {result.deltas.map((value, i) => (
          <div key={i}>
            <dt>{i === 0 ? 'Gesichtsfehler' : 'Mundfehler'}</dt>
            <dd className={value === null ? undefined : value <= 0 ? s.good : s.warning}>
              {value === null ? '–' : percent.format(value) + ' %'}
            </dd>
          </div>
        ))}
      </dl>
      <small>
        Gegenüber der geometrischen Vorlage. Kleinere Fehler sind besser. Die Quelldateien und
        Rollen stimmen mit dem Bericht überein.
      </small>
    </section>
  );
}

function ClipQuality({ clip }: { clip: Clip }) {
  const evidence = clip.avatarEvidence;
  if (clip.error) return <p className={s.warning}>{clip.error}</p>;
  if (!evidence)
    return (
      <small>
        {clip.role === 'off' ? 'Rolle wählen, dann lokal prüfen.' : 'Noch nicht lokal geprüft.'}
      </small>
    );
  const observed = observedFrames(clip);
  const measured = evidence.samples.filter((sample) => sample.ptsUs !== null).length;
  return (
    <div className={s.quality}>
      <small>
        {evidence.width} × {evidence.height} px · {decimal.format(evidence.durationUs / 1e6)} s ·{' '}
        {observed} von {evidence.samples.length} Stichproben mit sichtbarem Gesicht
      </small>
      <small>
        {evidence.timing === 'presented-pts'
          ? 'Zeitstempel der gezeigten Bilder erfasst'
          : measured
            ? measured +
              ' von ' +
              evidence.samples.length +
              ' Zeitstempeln gemessen, übrige Bildpositionen angefordert'
            : 'Nur angeforderte Bildpositionen, keine gemessenen Videobild-Zeitstempel'}
      </small>
      {observed < evidence.samples.length && (
        <small className={s.warning}>
          {observed
            ? 'Lücken prüfen: Gesicht vollständig im Bild halten und gleichmäßig ausleuchten.'
            : 'Kein vollständiges Gesicht in den Stichproben. Eine nähere, klarere Aufnahme wählen.'}
        </small>
      )}
    </div>
  );
}

type WorkbenchProps = {
  reviewMouth?: (setup: MouthSetup) => void;
  active: boolean;
  available: readonly Item[];
};

export function AvatarTrainingWorkbench(props: WorkbenchProps) {
  const scope = useCreatorScope();
  return <ScopedWorkbench key={scope} {...props} />;
}

function ScopedWorkbench({ active, available, reviewMouth }: WorkbenchProps) {
  const [clips, setClips] = useState<Clip[]>([]);
  const [lastExclusions, setLastExclusions] = useState<Record<number, readonly AvatarExclusion[]>>(
    {},
  );
  const [sourceKind, setSourceKind] = useState<'videos' | 'photos'>('videos');
  const [selectedVideo, setSelectedVideo] = useState<number>();
  const [selectedPhoto, setSelectedPhoto] = useState<string>();
  const [tab, setTab] = useState<StudioTab>('source');
  const video = useRef<HTMLVideoElement>(null);
  const connectVideo = useCallback((element: HTMLVideoElement | null) => {
    video.current = element;
  }, []);
  const panel = useId();
  const [imported, setImported] = useState<AvatarManifest>();
  const [receipt, setReceipt] = useState<TrainingReceipt>();
  const [candidate, setCandidate] = useState<MouthSetup>();
  const mouthFile = useRef<HTMLInputElement>(null);
  const [comparison, setComparison] = useState(false);
  const datasetInput = useRef<HTMLInputElement>(null);
  const receiptInput = useRef<HTMLInputElement>(null);
  const confirm = useConfirmDialog();
  const referencePhotos = useReferencePhotos(invalidate);
  const [consent, setConsent] = useState(unchecked);
  const [work, setWork] = useState<Work>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [links, setLinks] = useState<Partial<Record<AvatarDatasetKind, DownloadLink>>>({});
  const running = useRef<AbortController | null>(null);
  const owned = useRef(new Map<AvatarDatasetKind, DownloadLink>());
  const clipId = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const roleInput = useRef<HTMLSelectElement>(null);
  const inspector = useRef<HTMLElement>(null);
  useEffect(() => () => running.current?.abort(), []);
  useEffect(() => {
    if (!active && video.current && !video.current.paused) video.current.pause();
  }, [active]);
  useEffect(() => {
    const urls = owned.current;
    return () => urls.forEach(({ release }) => release());
  }, []);

  const { photos, training } = referencePhotos;
  const portrait = available.find((item) => item.base);
  const [hashes, setHashes] = useState(new Map<File, string>());
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function matchSources() {
      const next = new Map<File, string>();
      const known = new Map(clips.map(({ file, sha256 }) => [file, sha256]));
      for (const { file, base, photoHash } of available) {
        if (signal.aborted) return;
        if (
          file.size > datasetClipLimit ||
          (!base &&
            !clips.some((c) => c.file.size === file.size) &&
            !photos.some((p) => p.file.size === file.size))
        )
          continue;
        try {
          next.set(
            file,
            photoHash ?? known.get(file) ?? hashes.get(file) ?? (await hashBlob(file, signal)),
          );
        } catch {
          if (!signal.aborted && base)
            setError('Prüfsumme des Porträts konnte nicht ermittelt werden.');
        }
      }
      if (
        !signal.aborted &&
        (next.size !== hashes.size || [...next].some(([file, hash]) => hashes.get(file) !== hash))
      )
        setHashes(next);
    }
    void matchSources();
    return () => controller.abort();
  }, [available, clips, photos, hashes]);
  const portraitHash = portrait?.photoHash ?? (portrait && hashes.get(portrait.file));
  const availableVideos = available.filter(
    ({ file }) =>
      file.type.startsWith('video/') &&
      !clips.some((clip) => clip.sha256 && clip.sha256 === hashes.get(file)),
  );
  const busy = Boolean(work || referencePhotos.working);
  const empty = !clips.length && !photos.length;
  const snapshot = useMemo(
    () => ({
      clips,
      lastExclusions,
      sourceKind,
      selectedVideo,
      selectedPhoto,
      tab,
      imported,
      receipt,
      candidate,
      comparison,
      photos: photos.map(({ file, sha256 }) => ({
        file,
        role: training.has(sha256) ? ('train' as const) : ('review' as const),
      })),
    }),
    [
      clips,
      lastExclusions,
      sourceKind,
      selectedVideo,
      selectedPhoto,
      tab,
      imported,
      receipt,
      candidate,
      comparison,
      photos,
      training,
    ],
  );
  const draft = useCreatorDraft(
    'avatar-training',
    snapshot,
    async (saved) => {
      const controller = new AbortController();
      running.current = controller;
      try {
        await referencePhotos.replace(saved.photos, controller.signal);
        controller.signal.throwIfAborted();
        clipId.current = Math.max(0, ...saved.clips.map((c) => c.id));
        setClips(saved.clips);
        setLastExclusions(saved.lastExclusions);
        setSourceKind(saved.sourceKind);
        setSelectedVideo(saved.selectedVideo);
        setSelectedPhoto(saved.selectedPhoto);
        setTab(saved.tab);
        setImported(saved.imported);
        setReceipt(saved.receipt);
        setCandidate(saved.candidate);
        setComparison(saved.comparison);
        setConsent(unchecked);
      } finally {
        if (running.current === controller) running.current = null;
      }
    },
    { busy, empty },
  );
  const pending = clips.filter((clip) => clip.role !== 'off' && !clip.avatarEvidence);
  const summary = useMemo(() => {
    function inspect(kind: AvatarDatasetKind) {
      const base = inspectAvatarDataset(clips, kind);
      const active = clips.filter((clip) => inLane(clip, kind));
      const issue =
        base.issue ??
        (active.some((clip) => !clip.avatarEvidence)
          ? 'Prüfe zuerst alle verwendeten Aufnahmen lokal.'
          : active.some((clip) => observedFrames(clip) === 0)
            ? 'Mindestens eine Aufnahme hat keine vollständige Gesichtsmessung. Ersetze sie oder stelle sie auf „Nicht verwenden“.'
            : undefined);
      const training = active.filter((clip) => isTraining(clip.role));
      const exclusions = training.flatMap((clip) => clip.exclusions ?? []);
      return {
        ...base,
        issue,
        marksTrain: marks(training),
        marksValidation: marks(active.filter((clip) => isValidation(clip.role))),
        exclusions: exclusions.length,
        excludedSeconds:
          exclusions.reduce((sum, range) => sum + range.endUs - range.startUs, 0) / 1e6,
      };
    }
    return { motion: inspect('motion'), appearance: inspect('appearance') };
  }, [clips]);

  function revokeLinks() {
    owned.current.forEach(({ release }) => release());
    owned.current.clear();
    setLinks({});
  }

  function invalidate() {
    setImported(undefined);
    setReceipt(undefined);
    setCandidate(undefined);
    setConsent(unchecked);
    revokeLinks();
    setNotice('');
    setError('');
  }

  function changed(next: Clip[]) {
    setClips(next);
    invalidate();
  }

  async function loadPackage(files: File[]) {
    if (running.current || referencePhotos.working || !files.length) return;
    const mouthFile = files.find((f) => f.name.toLowerCase().endsWith('.bcmouth'));
    const report = files.find((f) => f.name.toLowerCase().endsWith('.json'));
    const bundle = files.find((f) => f.name.toLowerCase().endsWith('.bcdataset'));
    if (
      files.length !== Number(!!report) + Number(!!bundle) + Number(!!mouthFile) ||
      (!bundle && !imported)
    ) {
      setError('Wähle ein .bcdataset, optional mit Bildvergleich.json und Mundmodell.bcmouth.');
      return;
    }
    if (
      bundle &&
      (clips.length || referencePhotos.photos.length) &&
      !(await confirm({
        title: 'Trainingsmaterial ersetzen?',
        description:
          'Aktuelle Trainingsquellen und Markierungen durch dieses Paket ersetzen? Die Profilwerkstatt bleibt erhalten.',
        confirmLabel: 'Ersetzen',
        tone: 'danger',
      }))
    )
      return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setWork({ label: 'Prüfe lokale Dateien', done: 0, total: 0 });
    setError('');
    setNotice('');
    try {
      const pack = bundle ? await readAvatarDataset(bundle, signal) : undefined;
      const manifest = pack?.manifest ?? imported;
      if (!manifest) throw Error('Zuerst das Zielpaket öffnen.');
      const proof = report ? await readReceipt(report, manifest) : !pack ? receipt : undefined;
      if (mouthFile && !proof?.mouth)
        throw Error('Öffne das Mundmodell zusammen mit dem passenden Prüfbericht.');
      const setup = mouthFile
        ? await readMouth(mouthFile, proof?.mouth, portrait?.file)
        : undefined;
      signal.throwIfAborted();
      if (pack) {
        const next = pack.clips.map((c, i) => ({
          ...c,
          sha256: manifest.clips[i].sha256,
          relationship: c.relationship ?? 'unassigned',
          id: ++clipId.current,
        }));
        await referencePhotos.replace(pack.photos, signal);
        changed(next);
        setLastExclusions({});
        setImported(manifest);
        setSelectedVideo(
          (proof?.comparison ? next.find((c) => c.role === 'target-eval') : undefined)?.id ??
            next[0].id,
        );
        setSelectedPhoto(undefined);
        setSourceKind('videos');
      }
      setCandidate(setup);
      setReceipt(proof);
      setComparison(Boolean(proof?.comparison));
      if (proof?.comparison) {
        setSourceKind('videos');
        if (!pack) setSelectedVideo(clips.find((c) => c.role === 'target-eval')?.id);
      }
      setTab(proof ? 'review' : 'source');
      if (!proof) setNotice('Paket geprüft. Rollen und Markierungen übernommen.');
    } catch (reason) {
      if (!signal.aborted)
        setError(
          reason instanceof SyntaxError
            ? 'Ungültige Paket- oder Berichtsdatei.'
            : reason instanceof Error
              ? reason.message
              : 'Öffnen fehlgeschlagen.',
        );
    } finally {
      running.current = null;
      setWork(undefined);
    }
  }

  function annotate(id: number, annotations: AvatarAnnotation[]) {
    if (running.current) return;
    setClips((previous) =>
      previous.map((clip) => (clip.id === id ? { ...clip, annotations } : clip)),
    );
    revokeLinks();
    setNotice('');
    setError('');
  }

  function updateExclusions(clip: Clip, exclusions: readonly AvatarExclusion[], revert = false) {
    if (running.current || isValidation(clip.role)) return;
    setImported(undefined);
    setReceipt(undefined);
    setCandidate(undefined);
    setLastExclusions((previous) => {
      const next = { ...previous };
      if (revert) delete next[clip.id];
      else next[clip.id] = clip.exclusions ?? [];
      return next;
    });
    setClips((previous) =>
      previous.map((item) => (item.id === clip.id ? { ...item, exclusions } : item)),
    );
    revokeLinks();
    setNotice('');
    setError('');
  }

  async function add(
    incoming: Omit<AvatarDatasetInput, 'role' | 'relationship'>[],
    images: File[] = [],
    skipped = 0,
  ) {
    if (running.current || referencePhotos.working) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setError('');
    setNotice('');
    const messages: string[] = [];
    const accepted: Clip[] = [];
    const seen = new Set(clips.map((c) => c.sha256));
    let duplicates = 0;
    try {
      for (const [i, item] of incoming.entries()) {
        if (clips.length + accepted.length >= maxFiles) {
          messages.push('Die Quellenliste ist voll. Weitere Videos wurden übersprungen.');
          break;
        }
        if (item.file.size > datasetClipLimit) {
          skipped++;
          continue;
        }
        setWork({ label: 'Prüfe Videodateien', done: i, total: incoming.length });
        const sha256 = hashes.get(item.file) ?? (await hashBlob(item.file, signal));
        signal.throwIfAborted();
        if (seen.has(sha256)) {
          duplicates++;
          continue;
        }
        seen.add(sha256);
        accepted.push({
          ...item,
          sha256,
          role: 'off',
          relationship: 'unassigned',
          id: ++clipId.current,
        });
      }
      if (accepted.length) {
        changed([...clips, ...accepted]);
        setSelectedVideo(accepted[0].id);
        setSourceKind('videos');
        if (tab === 'export') setTab('source');
        messages.push(
          (accepted.length === 1 ? '1 Video' : accepted.length + ' Videos') +
            ' hinzugefügt. Wähle eine Rolle.',
        );
      }
      if (duplicates) messages.push('Doppelte Videos übersprungen: ' + duplicates + '.');
      if (skipped)
        messages.push(
          'Nicht unterstützte oder zu große Dateien übersprungen: ' +
            skipped +
            '. Höchstens 150 MB pro Video.',
        );
      if (images.length) {
        setWork(undefined);
        if (!accepted.length) pickPhotos();
        await referencePhotos.add(images);
      }
      setNotice(messages.join(' '));
    } catch (reason) {
      if (signal.aborted) setNotice('Import abgebrochen.');
      else
        setError(
          reason instanceof Error ? reason.message : 'Videodateien konnten nicht geprüft werden.',
        );
    } finally {
      running.current = null;
      setWork(undefined);
    }
  }

  function applyGroup(next: Clip[], kind: TrainingGroup) {
    if (running.current || referencePhotos.working) return;
    changed(next);
    setSelectedVideo(next.find((item, index) => item !== clips[index])?.id);
    setTab('source');
    setNotice(
      kind === 'person'
        ? 'Auswahl als Zielperson markiert. Bestehende Rollen wurden nicht geändert.'
        : 'Rollen für ' + laneLabels[kind] + ' übernommen. Prüfe die unabhängige Validierung.',
    );
  }

  async function check() {
    if (running.current || !pending.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setError('');
    setNotice('');
    let checked = 0;
    try {
      for (let i = 0; i < pending.length; i++) {
        signal.throwIfAborted();
        const clip = pending[i];
        setWork({ label: 'Prüfe ' + clip.file.name, done: i, total: pending.length, fraction: 0 });
        let url: string | undefined;
        try {
          url = URL.createObjectURL(clip.file);
          const result = await scan(clip.file, url, signal, (percent) => {
            if (!signal.aborted)
              setWork({
                label: 'Prüfe ' + clip.file.name,
                done: i,
                total: pending.length,
                fraction: percent / 100,
              });
          });
          signal.throwIfAborted();
          const avatarEvidence = avatarEvidenceFor(result);
          setClips((previous) =>
            previous.map((item) =>
              item.id === clip.id
                ? {
                    ...item,
                    avatarEvidence,
                    take: result.take,
                    error: avatarEvidence
                      ? undefined
                      : 'Keine Stichproben verfügbar. Anderen Originalclip wählen.',
                  }
                : item,
            ),
          );
          if (avatarEvidence) checked++;
        } catch {
          signal.throwIfAborted();
          setClips((previous) =>
            previous.map((item) =>
              item.id === clip.id
                ? {
                    ...item,
                    error: 'Datei konnte nicht ausgewertet werden. Spielbaren Originalclip wählen.',
                  }
                : item,
            ),
          );
        } finally {
          if (url) URL.revokeObjectURL(url);
        }
      }
      setNotice(checked + ' von ' + pending.length + ' Aufnahmen lokal geprüft.');
    } catch {
      if (signal.aborted)
        setNotice('Prüfung abgebrochen. Bereits geprüfte Aufnahmen bleiben erhalten.');
      else setError('Lokale Prüfung fehlgeschlagen.');
    } finally {
      running.current = null;
      setWork(undefined);
    }
  }

  async function pack(kind: AvatarDatasetKind) {
    if (
      running.current ||
      summary[kind].issue ||
      !consent.rights ||
      !consent.separateRecordings ||
      (kind === 'appearance' && !consent.sameTarget)
    )
      return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setNotice('');
    setError('');
    setWork({ label: laneLabels[kind] + ' verpacken', done: 0, total: 0 });
    try {
      const file = await saveAvatarDataset(filenames[kind], clips, {
        kind,
        ...(kind === 'appearance' && {
          photos: referencePhotos.photos
            .filter((p) => referencePhotos.training.has(p.sha256))
            .sort((a, b) => Number(b.sha256 === portraitHash) - Number(a.sha256 === portraitHash))
            .map(({ file }) => ({ file, role: 'train' as const })),
        }),
        ...consent,
        signal,
        onProgress: (done, total) => {
          if (!signal.aborted) setWork({ label: laneLabels[kind] + ' verpacken', done, total });
        },
      });
      signal.throwIfAborted();
      owned.current.get(kind)?.release();
      if (!file) {
        owned.current.delete(kind);
        setLinks((previous) => ({ ...previous, [kind]: undefined }));
        setNotice('Paket gespeichert.');
        return;
      }
      const link = download(file, filenames[kind], true);
      owned.current.set(kind, link);
      setLinks((previous) => ({ ...previous, [kind]: link }));
      setNotice(
        link.requested
          ? 'Paket erstellt. Browser-Download angefordert.'
          : 'Paket erstellt. Klicke auf den Download-Link.',
      );
    } catch (reason) {
      if (
        signal.aborted ||
        (typeof reason === 'object' &&
          reason !== null &&
          'name' in reason &&
          reason.name === 'AbortError')
      )
        setNotice('Export abgebrochen.');
      else
        setError(
          reason instanceof Error ? reason.message : 'Datensatz konnte nicht exportiert werden.',
        );
    } finally {
      running.current = null;
      setWork(undefined);
    }
  }

  if (!draft.ready) return active ? <output>Trainingsentwurf wird geladen …</output> : null;
  const clip = clips.find((item) => item.id === selectedVideo) ?? clips[0];
  const photo =
    referencePhotos.photos.find((item) => item.sha256 === selectedPhoto) ??
    referencePhotos.photos[0];
  const shownClip = sourceKind === 'videos' ? clip : undefined;
  const shownPhoto = sourceKind === 'photos' ? photo : undefined;
  const opened = Boolean(shownClip || shownPhoto);
  const needsRole = shownClip?.role === 'off';
  const pair =
    comparison && tab === 'review' && shownClip?.role === 'target-eval'
      ? receipt?.comparison
      : undefined;
  function showResult() {
    if (receipt?.comparison) {
      setComparison(true);
      setSelectedVideo(clips.find((c) => c.role === 'target-eval')?.id);
      setSourceKind('videos');
    }
    openInspector('review');
  }
  const learning = summary.appearance.train + summary.motion.train;
  const testing = summary.appearance.test + summary.motion.test;
  const unassigned = clips.length - learning - testing;
  const photoCount = referencePhotos.training.size;
  const comparisonCount = referencePhotos.photos.length - photoCount;
  const nextInactive =
    clips.find((item) => item.role === 'off' && item.id > (shownClip?.id ?? 0)) ??
    clips.find((item) => item.role === 'off' && item.id !== shownClip?.id);
  const failed = clips.filter(
    (item) =>
      item.role !== 'off' && (item.error || (item.avatarEvidence && observedFrames(item) === 0)),
  );
  const pickPhotos = () => {
    setSourceKind('photos');
    setTab('source');
  };
  function choosePhotos() {
    pickPhotos();
    window.requestAnimationFrame(() => photoInput.current?.click());
  }
  function receiveFiles(files: File[]) {
    if (busy || !files.length) return;
    const images: File[] = [];
    const others: File[] = [];
    for (const file of files) {
      if (/\.(jpe?g|png|webp)$/i.test(file.name) || /^image\/(jpeg|png|webp)$/.test(file.type))
        images.push(file);
      else others.push(file);
    }
    const videos = mediaFiles(others, true);
    if (
      !videos.length &&
      !images.length &&
      files.some((file) => /\.(bcdataset|json|bcmouth)$/i.test(file.name))
    ) {
      void loadPackage(files);
      return;
    }
    void add(
      videos.map((file) => ({ file })),
      images,
      others.length - videos.length,
    );
  }
  const photoControls = shownPhoto && (
    <PhotoInspector
      photo={shownPhoto}
      enabled={referencePhotos.training.has(shownPhoto.sha256)}
      change={(value) => referencePhotos.assign(shownPhoto.sha256, value)}
      disabled={busy}
    />
  );
  const relationFor = (current: Clip, relationship: Relationship) =>
    changed(
      clips.map((item) =>
        item.id === current.id
          ? {
              ...item,
              relationship,
              role: relationship !== 'target' && isAppearance(item.role) ? 'off' : item.role,
            }
          : item,
      ),
    );
  const openVideo = () => fileInput.current?.click();
  function assignVideo(item: Clip) {
    setSelectedVideo(item.id);
    setSourceKind('videos');
    setTab('source');
    window.requestAnimationFrame(() => {
      if (inspector.current) inspector.current.scrollTop = 0;
      roleInput.current?.focus();
    });
  }
  function openInspector(next: StudioTab) {
    setTab(next);
    // The mobile inspector sits below the preview. Following the explicit
    // next-step button should put its controls on screen, not change them offscreen.
    window.requestAnimationFrame(() => {
      if (inspector.current) inspector.current.scrollTop = 0;
      const body = document.getElementById(panel);
      if (body && body.getBoundingClientRect().top > window.innerHeight - 140) body.focus();
      else document.getElementById(panel + '-' + next)?.focus();
    });
  }
  return (
    <div
      role="presentation"
      hidden={!active}
      style={{ display: active ? 'contents' : 'none' }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        receiveFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <section className={s.workbench} aria-label="Avatar-Training">
        <input
          hidden
          ref={datasetInput}
          type="file"
          multiple
          accept=".bcdataset,.json,.bcmouth"
          aria-label="Trainingspaket und optionalen Prüfbericht öffnen"
          onChange={(e) => {
            void loadPackage(Array.from(e.currentTarget.files ?? []));
            e.currentTarget.value = '';
          }}
        />
        <input
          hidden
          ref={mouthFile}
          type="file"
          accept=".bcmouth"
          aria-label="Geprüftes Mundmodell laden"
          onChange={(e) => {
            void loadPackage(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        <input
          hidden
          ref={receiptInput}
          type="file"
          accept=".json"
          aria-label="Prüfbericht laden"
          onChange={(e) => {
            void loadPackage(Array.from(e.currentTarget.files ?? []));
            e.currentTarget.value = '';
          }}
        />
        <header className={s.studioHeader}>
          <div>
            <h2>{empty ? 'Trainingsmaterial vorbereiten' : 'Trainingsmaterial'}</h2>
            {empty ? (
              <p>
                Öffne dein .bcdataset, bei Bedarf zusammen mit Bildvergleich.json und
                Mundmodell.bcmouth. Alle Aufnahmen bleiben lokal.
              </p>
            ) : (
              <div className={s.inventory} aria-label="Geplante Verwendung">
                <span>
                  <b>{learning}</b> {learning === 1 ? 'Lernvideo' : 'Lernvideos'}
                </span>
                <span>
                  <b>{testing}</b> {testing === 1 ? 'Prüfclip' : 'Prüfclips'}
                </span>
                <span>
                  <b>{photoCount}</b> {photoCount === 1 ? 'Trainingsfoto' : 'Trainingsfotos'}
                </span>
                {!!comparisonCount && (
                  <span>
                    <b>{comparisonCount}</b> nur Vergleich
                  </span>
                )}
                {!!unassigned && (
                  <span className={s.warning}>
                    <b>{unassigned}</b> inaktiv
                  </span>
                )}
              </div>
            )}
          </div>
          <div className={s.packageActions}>
            <button type="button" disabled={draft.saving || busy} onClick={() => void draft.save()}>
              {draft.saving ? 'Sichere Entwurf …' : 'Entwurf sichern'}
            </button>
            {draft.error ? (
              <p role="alert" className={s.warning}>
                {draft.error}
              </p>
            ) : (
              draft.saved && <output>Entwurf lokal gesichert</output>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => datasetInput.current?.click()}
              title="Ein .bcdataset mit Bildvergleich.json und optionalem Mundmodell.bcmouth öffnen"
            >
              <Icon name="folder" /> Datensatz öffnen
            </button>
            {imported?.kind === 'appearance' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => (receipt ? showResult() : receiptInput.current?.click())}
              >
                {receipt?.comparison
                  ? 'Bildvergleich'
                  : receipt
                    ? 'Ergebnis ansehen'
                    : 'Bericht öffnen'}
              </button>
            )}
            {(tab !== 'export' || !opened) && (
              <button
                type="button"
                className={s.primaryAction}
                disabled={busy}
                onClick={() => {
                  if (!opened) {
                    if (sourceKind === 'photos') choosePhotos();
                    else openVideo();
                  } else if (needsRole && shownClip && tab === 'source') assignVideo(shownClip);
                  else if (pending.length && tab === 'review') void check();
                  else if (tab === 'source') openInspector('review');
                  else openInspector('export');
                }}
              >
                {!opened
                  ? sourceKind === 'photos'
                    ? 'Fotos auswählen'
                    : 'Video auswählen'
                  : needsRole && tab === 'source'
                    ? 'Quelle zuordnen'
                    : tab === 'source'
                      ? 'Zur Kontrolle'
                      : pending.length
                        ? 'Material lokal prüfen'
                        : 'Zum Export'}
                <Icon name="arrow" />
              </button>
            )}
          </div>
        </header>

        <input
          hidden
          ref={fileInput}
          type="file"
          multiple
          accept="video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov"
          aria-label="Videos für Avatar-Training auswählen"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            receiveFiles(files);
            event.currentTarget.value = '';
          }}
        />

        <div
          className={s.studioGrid}
          data-start={empty && !portrait && tab === 'source'}
          data-step={tab}
          data-comparison={Boolean(pair)}
        >
          <aside className={s.sourcePane} aria-label="Quellen">
            <div className={s.paneTitle}>
              <div>
                <h3>Quellen</h3>
              </div>
              <span className={s.localTag}>
                <Icon name="check" /> Lokal
              </span>
            </div>
            <fieldset className={s.sourceTabs} aria-label="Quellenart">
              <button
                type="button"
                aria-pressed={sourceKind === 'videos'}
                onClick={() => {
                  setSourceKind('videos');
                  setTab('source');
                }}
              >
                Videos <span>{clips.length}</span>
              </button>
              <button type="button" aria-pressed={sourceKind === 'photos'} onClick={pickPhotos}>
                Referenzbilder <span>{referencePhotos.photos.length}</span>
              </button>
            </fieldset>
            {sourceKind === 'photos' ? (
              <AvatarReferencePhotos
                bank={referencePhotos}
                inputRef={photoInput}
                available={available}
                hashes={hashes}
                locked={Boolean(work)}
                selected={photo?.sha256}
                select={(hash) => {
                  setSelectedPhoto(hash);
                  if (tab === 'export') setTab('source');
                }}
              />
            ) : (
              <>
                {referencePhotos.working && (
                  <button type="button" onClick={referencePhotos.cancel}>
                    Bildprüfung abbrechen
                  </button>
                )}
                {referencePhotos.notice && <output>{referencePhotos.notice}</output>}
                {referencePhotos.issues.map(({ name, reason }, index) => (
                  <small key={index} className={s.warning}>
                    {name}: {reason}
                  </small>
                ))}
                <div className={s.railActions}>
                  <button type="button" disabled={busy} onClick={openVideo}>
                    <Icon name="plus" />
                    Videos hinzufügen
                  </button>
                  <button
                    type="button"
                    disabled={busy || !availableVideos.length}
                    onClick={() =>
                      add(
                        availableVideos.map(({ file, avatarEvidence, take }) => ({
                          file,
                          avatarEvidence,
                          take,
                        })),
                      )
                    }
                  >
                    Aufnahmen übernehmen
                  </button>
                </div>
                {clips.some(
                  (item) => item.role === 'off' || item.relationship === 'unassigned',
                ) && <TrainingWorkspaceGroup clips={clips} disabled={busy} apply={applyGroup} />}
                {clips.length ? (
                  <ul className={s.assetList} aria-label="Lokale Videoquellen">
                    {clips.map((item) => (
                      <li
                        key={item.id}
                        className={s.assetRow}
                        data-selected={item.id === clip?.id}
                        data-purpose={
                          isValidation(item.role) ? 'test' : isTraining(item.role) ? 'train' : 'off'
                        }
                      >
                        <button
                          type="button"
                          className={s.assetButton}
                          aria-pressed={item.id === clip?.id}
                          title={item.file.name}
                          aria-label={'Video ansehen: ' + item.file.name}
                          aria-describedby={panel + '-clip-' + item.id}
                          onClick={() => {
                            setSelectedVideo(item.id);
                            if (tab === 'export') setTab('source');
                            if (inspector.current) inspector.current.scrollTop = 0;
                          }}
                        >
                          <span className={s.assetGlyph}>
                            <Icon name="play" />
                          </span>
                          <span>
                            <strong>{item.file.name}</strong>
                            <small id={panel + '-clip-' + item.id}>
                              {item.avatarEvidence
                                ? decimal.format(item.avatarEvidence.durationUs / 1e6) + ' s'
                                : fileSize(item.file.size)}{' '}
                              ·{' '}
                              {item.role === 'off'
                                ? 'Inaktiv'
                                : isValidation(item.role)
                                  ? isAppearance(item.role)
                                    ? 'Prüfclip · Aussehen'
                                    : 'Prüfclip · Bewegung'
                                  : isAppearance(item.role)
                                    ? 'Aussehen'
                                    : 'Bewegung'}
                              {failed.includes(item) && ' · Fehler'}
                            </small>
                          </span>
                          {item.role !== 'off' && (
                            <span
                              className={failed.includes(item) ? s.warning : s.assetState}
                              title={
                                failed.includes(item)
                                  ? 'Prüfung erforderlich'
                                  : item.avatarEvidence
                                    ? 'Lokal geprüft'
                                    : 'Prüfung ausstehend'
                              }
                            >
                              <Icon
                                name={
                                  failed.includes(item)
                                    ? 'info'
                                    : item.avatarEvidence
                                      ? 'check'
                                      : 'minus'
                                }
                              />
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <small className={s.railHint}>
                    Noch keine Videos. MP4, MOV und WebM können lokal geprüft werden.
                  </small>
                )}
                {referencePhotos.photos.length > 0 && (
                  <div className={s.photoStrip}>
                    <span className={s.eyebrow}>Fotoauswahl</span>
                    <div>
                      {referencePhotos.photos.map((p) => {
                        const train = referencePhotos.training.has(p.sha256);
                        const label = p.file.name + ' · ' + (train ? 'Training' : 'Nur Vergleich');
                        return (
                          <button
                            type="button"
                            key={p.sha256}
                            aria-label={label}
                            title={label}
                            data-training={train}
                            onClick={() => {
                              setSelectedPhoto(p.sha256);
                              pickPhotos();
                            }}
                          >
                            <Image src={p.preview} alt="" width={48} height={56} unoptimized />
                          </button>
                        );
                      })}
                    </div>
                    <small>Grün markierte Fotos lernen mit.</small>
                  </div>
                )}
              </>
            )}
          </aside>

          {pair ? (
            <StudioComparison data={pair} close={() => setComparison(false)} />
          ) : (
            <StudioPreview
              key={shownClip?.id ?? shownPhoto?.sha256 ?? 'empty'}
              videoFile={shownClip?.file}
              evidence={shownClip?.avatarEvidence}
              reference={shownPhoto}
              portrait={empty && sourceKind === 'videos' ? portrait : undefined}
              trainingPhoto={Boolean(shownPhoto && referencePhotos.training.has(shownPhoto.sha256))}
              onOpenPackage={() => datasetInput.current?.click()}
              onPhotos={pickPhotos}
              photoMode={sourceKind === 'photos'}
              pickPhotos={choosePhotos}
              disabled={busy}
              connectVideo={connectVideo}
              pick={openVideo}
            />
          )}

          <div className={s.stepsPane}>
            <StudioTabs selected={tab} panel={panel} change={setTab} visit={openInspector} />
          </div>
          <aside ref={inspector} className={s.inspectorPane} aria-label="Studio-Inspektor">
            {(work || notice || error) && (
              <div className={s.feedback}>
                {work && (
                  <div className={s.progress}>
                    <output>
                      {work.label}
                      {work.total ? ' · ' + work.done + '/' + work.total : ''}
                    </output>
                    <progress
                      aria-label={work.label}
                      max={work.total || 1}
                      value={work.total ? work.done + (work.fraction ?? 0) : undefined}
                    />
                    <div className={s.toolbar}>
                      <button type="button" onClick={() => running.current?.abort()}>
                        Abbrechen
                      </button>
                    </div>
                  </div>
                )}
                {notice && <output>{notice}</output>}
                {error && (
                  <p role="alert" className={s.warning}>
                    {error}
                  </p>
                )}
              </div>
            )}
            <div
              className={s.inspectorBody}
              role="tabpanel"
              tabIndex={-1}
              id={panel}
              aria-labelledby={panel + '-' + tab}
            >
              {tab === 'source' &&
                (shownClip ? (
                  <>
                    <div className={s.contextBlock}>
                      <span className={s.eyebrow}>
                        Video {clips.indexOf(shownClip) + 1} von {clips.length}
                      </span>
                      <h3>Quelle einordnen</h3>
                      <p className={s.muted}>
                        Die Person wird nicht automatisch zugeordnet. Wähle die Zielperson für
                        Aufnahmen, die das Aussehen des Avatars bestimmen.
                      </p>
                    </div>
                    <fieldset
                      className={s.relationship}
                      aria-label={'Person für ' + shownClip.file.name + ' im Avatar-Training'}
                      disabled={busy}
                    >
                      <legend>Person</legend>
                      <div className={s.personChoices}>
                        {relationships
                          .filter(([value]) => value !== 'unassigned')
                          .map(([value, label]) => (
                            <label key={value} data-active={shownClip.relationship === value}>
                              <input
                                type="radio"
                                name={panel + '-relationship'}
                                value={value}
                                checked={shownClip.relationship === value}
                                onChange={() => relationFor(shownClip, value)}
                              />
                              {label}
                            </label>
                          ))}
                      </div>
                      {shownClip.relationship === 'unassigned' ? (
                        <small>Nicht zugeordnet · nur Bewegung möglich</small>
                      ) : (
                        <button
                          type="button"
                          className={s.linkButton}
                          onClick={() => relationFor(shownClip, 'unassigned')}
                        >
                          Zuordnung entfernen
                        </button>
                      )}
                    </fieldset>
                    <label className={s.formField}>
                      Rolle im Datensatz
                      <select
                        ref={roleInput}
                        aria-label={'Avatar-Rolle für ' + shownClip.file.name}
                        aria-describedby={
                          shownClip.exclusions?.length ? panel + '-exclusion-role' : undefined
                        }
                        disabled={busy}
                        value={shownClip.role}
                        onChange={(event) => {
                          const role = roles.find(
                            ([key]) => key === event.currentTarget.value,
                          )?.[0];
                          if (
                            role &&
                            (shownClip.relationship === 'target' || !isAppearance(role)) &&
                            (!isValidation(role) || !shownClip.exclusions?.length)
                          )
                            changed(
                              clips.map((item) =>
                                item.id === shownClip.id ? { ...item, role } : item,
                              ),
                            );
                        }}
                      >
                        {roles
                          .filter(
                            ([key]) => shownClip.relationship === 'target' || !isAppearance(key),
                          )
                          .map(([key, label]) => (
                            <option
                              key={key}
                              value={key}
                              disabled={isValidation(key) && Boolean(shownClip.exclusions?.length)}
                            >
                              {label}
                            </option>
                          ))}
                      </select>
                    </label>
                    <div className={s.roleHint} data-validation={isValidation(shownClip.role)}>
                      {shownClip.role === 'off'
                        ? 'Dieser Clip bleibt beim Export außen vor. Wähle Lernen oder reserviere ihn für die Validierung.'
                        : isValidation(shownClip.role)
                          ? 'Dieser Prüfclip bleibt vom Lernen getrennt. Verwende eine eigenständige Originalaufnahme.'
                          : isAppearance(shownClip.role)
                            ? 'Dieser Clip liefert das Aussehen der Zielperson. Ergänze einen unabhängigen Prüfclip derselben Person.'
                            : 'Dieser Clip liefert Bewegungen. Für das Aussehen gibt es ein eigenes Zielpaket.'}
                    </div>
                    {Boolean(shownClip.exclusions?.length) && (
                      <small id={panel + '-exclusion-role'}>
                        Entferne die Lernausschlüsse unter Kontrolle, bevor du diesen Clip der
                        Validierung zuweist.
                      </small>
                    )}
                    <dl className={s.metrics}>
                      <div>
                        <dt>Dateigröße</dt>
                        <dd>{fileSize(shownClip.file.size)}</dd>
                      </div>
                      <div>
                        <dt>Bereich</dt>
                        <dd>Originalclip vollständig</dd>
                      </div>
                      <div>
                        <dt>Prüfung</dt>
                        <dd className={failed.includes(shownClip) ? s.warning : undefined}>
                          {failed.includes(shownClip)
                            ? 'Fehler'
                            : shownClip.avatarEvidence
                              ? 'Abgeschlossen'
                              : 'Ausstehend'}
                        </dd>
                      </div>
                    </dl>
                    {nextInactive && (
                      <button
                        className={s.nextSource}
                        type="button"
                        disabled={busy}
                        onClick={() => assignVideo(nextInactive)}
                      >
                        Nächsten inaktiven Clip zuordnen <Icon name="arrow" />
                      </button>
                    )}
                    <div className={s.toolbar}>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={shownClip.file.name + ' aus Avatar-Datensatz entfernen'}
                        onClick={async () => {
                          if (
                            !(await confirm({
                              title: 'Quelle entfernen?',
                              description:
                                shownClip.file.name +
                                ' mit ihren Zeitmarken und Lernausschlüssen aus dem Datensatz entfernen? Die Originaldatei bleibt erhalten.',
                              confirmLabel: 'Entfernen',
                              tone: 'danger',
                            }))
                          )
                            return;
                          const remaining = clips.filter((item) => item.id !== shownClip.id);
                          changed(remaining);
                          if (!remaining.length && referencePhotos.photos.length) pickPhotos();
                        }}
                      >
                        Quelle entfernen
                      </button>
                    </div>
                  </>
                ) : shownPhoto ? (
                  photoControls
                ) : (
                  <div className={s.contextBlock}>
                    <h3>So legst du los</h3>
                    <ol className={s.introSteps}>
                      <li>
                        <b>Person festlegen</b>Wähle gut ausgeleuchtete Videos. Ordne Aufnahmen der
                        Zielperson dem Zielaussehen zu.
                      </li>
                      <li>
                        <b>Prüfclip reservieren</b>Halte eine eigenständige Aufnahme für die
                        Validierung zurück. Prüfe anschließend die Gesichtserkennung.
                      </li>
                      <li>
                        <b>Ansichten ergänzen</b>Ergänze bei Bedarf ein frontales Foto und Ansichten
                        von schräg links und rechts. Bestätige vor dem Export die Rechte.
                      </li>
                    </ol>
                    <button
                      type="button"
                      className={s.startImport}
                      disabled={busy}
                      onClick={() => datasetInput.current?.click()}
                    >
                      <Icon name="folder" /> Vorhandenes Paket laden
                    </button>
                  </div>
                ))}
              {tab === 'review' && (
                <>
                  {receipt && <Receipt result={receipt} />}
                  {receipt?.mouth && reviewMouth && (
                    <button
                      type="button"
                      className={s.primaryAction}
                      disabled={
                        busy ||
                        !portraitHash ||
                        Boolean(candidate && candidate.model.reference !== portraitHash)
                      }
                      onClick={() =>
                        candidate ? reviewMouth(candidate) : mouthFile.current?.click()
                      }
                    >
                      <Icon name="face" />
                      {candidate ? 'Am Porträt ausprobieren' : 'Passendes Mundmodell laden'}
                    </button>
                  )}
                  {receipt?.mouth &&
                    (!portrait || (candidate && candidate.model.reference !== portraitHash)) && (
                      <small className={s.warning}>
                        Wähle in der Profilwerkstatt das erste Trainingsfoto als Porträt.
                      </small>
                    )}
                  {pair ? (
                    <div className={s.contextBlock}>
                      <h3>Worauf du achten kannst</h3>
                      <p>
                        Vergleiche bei geöffnetem Mund Lippenabstand und sichtbare Zähne. Beobachte
                        bei Kopfdrehungen den Blick, den Haaransatz und den Übergang zum Hals.
                      </p>
                      <p>
                        Die acht Bildpaare stammen aus dem separaten Prüfclip. Die Auswertung nutzt
                        alle geprüften Bilder.
                      </p>
                    </div>
                  ) : (
                    <>
                      <div className={s.contextBlock}>
                        <h3>Material kontrollieren</h3>
                        <p className={s.muted}>
                          Stichproben zeigen Sichtbarkeit, nicht Identität oder spätere
                          Modellqualität.
                        </p>
                      </div>
                      {learning + testing > 0 && (
                        <div className={s.checkOverview}>
                          <span>
                            <b>{learning + testing - pending.length}</b> von {learning + testing}{' '}
                            Videos lokal geprüft
                          </span>
                          <progress
                            aria-label="Lokal geprüfte Videos"
                            value={learning + testing - pending.length}
                            max={learning + testing}
                          />
                          {failed.length > 0 && (
                            <button
                              type="button"
                              className={s.linkButton}
                              onClick={() => {
                                setSourceKind('videos');
                                setSelectedVideo(failed[0].id);
                              }}
                            >
                              {failed.length} mit Fehlern · Erste Aufnahme ansehen
                            </button>
                          )}
                        </div>
                      )}
                      {!learning && !testing && clips.length > 0 && (
                        <button
                          type="button"
                          className={s.nextSource}
                          disabled={busy}
                          onClick={() => assignVideo(clip)}
                        >
                          Zuerst eine Videorolle wählen <Icon name="arrow" />
                        </button>
                      )}
                      <div className={s.toolbar}>
                        <button
                          type="button"
                          className={pending.length ? s.primaryAction : undefined}
                          disabled={busy || !pending.length}
                          onClick={() => void check()}
                        >
                          Material prüfen{pending.length ? ' (' + pending.length + ')' : ''}
                        </button>
                      </div>
                      {shownClip ? (
                        <div className={s.reviewDetail}>
                          <strong className={s.context}>{shownClip.file.name}</strong>
                          <ClipQuality clip={shownClip} />
                          <SegmentMarkers
                            key={shownClip.id}
                            file={shownClip.file}
                            durationUs={shownClip.avatarEvidence?.durationUs}
                            entries={shownClip.annotations ?? []}
                            disabled={busy}
                            update={(annotations) => annotate(shownClip.id, annotations)}
                            activeVideo={video}
                          />
                          <AvatarLearningExclusions
                            key={'exclude-' + shownClip.id}
                            name={shownClip.file.name}
                            durationUs={shownClip.avatarEvidence?.durationUs}
                            entries={shownClip.exclusions ?? []}
                            train={isTraining(shownClip.role)}
                            validation={isValidation(shownClip.role)}
                            disabled={busy}
                            canUndo={lastExclusions[shownClip.id] !== undefined}
                            update={(ranges) => updateExclusions(shownClip, ranges)}
                            undo={() => {
                              const previous = lastExclusions[shownClip.id];
                              if (previous) updateExclusions(shownClip, previous, true);
                            }}
                            video={video}
                          />
                        </div>
                      ) : shownPhoto ? (
                        photoControls
                      ) : (
                        <small>Wähle links eine Quelle für die Kontrolle.</small>
                      )}
                    </>
                  )}
                </>
              )}
              {tab === 'export' && (
                <div className={s.exportBody}>
                  <div className={s.contextBlock}>
                    <h3>Datensätze vorbereiten</h3>
                    <p className={s.muted}>
                      Bewegung und Zielaussehen bleiben getrennt. Pakete enthalten private
                      Originalvideos mit Ton und beim Zielaussehen die gewählten Trainingsfotos.
                      Vergleichsbilder bleiben hier. Kein Upload und kein automatisches Training.
                    </p>
                  </div>
                  <section className={s.mouthGuide} aria-label="Mundmodell für die Profilwerkstatt">
                    <Icon name="face" />
                    <div>
                      <h4>Mund, Lippen und Zähne</h4>
                      <p>
                        Nach der lokalen Aufbereitung trainierst du den Mundrenderer separat.
                        Importiere das fertige Modell als <code>.bcmouth</code> in der{' '}
                        <strong>Profilwerkstatt</strong> unter <strong>Mundmodell</strong>.
                      </p>
                    </div>
                  </section>
                  {pending.length > 0 && (
                    <button
                      type="button"
                      className={s.nextSource}
                      disabled={busy}
                      onClick={() => openInspector('review')}
                    >
                      {pending.length} ausstehende Prüfungen <Icon name="arrow" />
                    </button>
                  )}
                  <fieldset
                    className={s.confirmations}
                    aria-label="Rechte und unabhängige Validierung"
                    disabled={busy}
                  >
                    <legend>Freigabe für den Export</legend>
                    <label>
                      <input
                        type="checkbox"
                        checked={consent.rights}
                        onChange={(e) =>
                          setConsent({ ...consent, rights: e.currentTarget.checked })
                        }
                      />
                      Ich darf die gewählten Aufnahmen für lokales Training verwenden.
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={consent.separateRecordings}
                        onChange={(e) =>
                          setConsent({ ...consent, separateRecordings: e.currentTarget.checked })
                        }
                      />
                      Lernen und Validierung verwenden eigenständige Originalaufnahmen.
                    </label>
                    {clips.some((item) => isAppearance(item.role)) && (
                      <label>
                        <input
                          type="checkbox"
                          checked={consent.sameTarget}
                          onChange={(e) =>
                            setConsent({ ...consent, sameTarget: e.currentTarget.checked })
                          }
                        />
                        Alle Zielclips zeigen dieselbe Person
                        {photoCount ? ' wie die gewählten Trainingsfotos' : ''}.
                      </label>
                    )}
                  </fieldset>
                  <div className={s.datasetLanes}>
                    {(['appearance', 'motion'] as const).map((kind) => {
                      const result = summary[kind];
                      const permitted =
                        consent.rights &&
                        consent.separateRecordings &&
                        (kind !== 'appearance' || consent.sameTarget);
                      const link = links[kind];
                      return (
                        <section
                          className={s.exportLane}
                          key={kind}
                          aria-label={laneTitles[kind]}
                          data-ready={!result.issue && permitted}
                        >
                          <h4>{laneTitles[kind]}</h4>
                          <small>
                            {result.train} Lernen · {result.test} Validierung
                            {kind === 'appearance' && ' · ' + photoCount + ' Trainingsfotos'}
                          </small>
                          {result.issue ? (
                            <small className={result.train || result.test ? s.warning : undefined}>
                              {result.issue}
                            </small>
                          ) : !permitted ? (
                            <small>Quellen geprüft. Bestätige oben die Freigabe.</small>
                          ) : (
                            <small className={s.good}>Quellen geprüft, bereit zum Export.</small>
                          )}
                          <details className={s.markers}>
                            <summary>Manuelle Markierungen</summary>
                            <small>Markierungen Lernen: {result.marksTrain}</small>
                            <small>Markierungen Validierung: {result.marksValidation}</small>
                          </details>
                          {result.exclusions > 0 && (
                            <small>
                              Lernausschlüsse: {result.exclusions} ·{' '}
                              {preciseSeconds.format(result.excludedSeconds)} s
                            </small>
                          )}
                          <div className={s.toolbar}>
                            <button
                              type="button"
                              className={!result.issue && permitted ? s.primaryAction : undefined}
                              disabled={
                                busy ||
                                Boolean(result.issue) ||
                                !permitted ||
                                (kind === 'appearance' &&
                                  !!photoCount &&
                                  !!portrait &&
                                  !portraitHash)
                              }
                              onClick={() => void pack(kind)}
                            >
                              <Icon name="download" />
                              {laneLabels[kind]} exportieren
                            </button>
                            {link && permitted && (
                              <a className={s.download} href={link.href} download={link.name}>
                                {laneLabels[kind]} erneut herunterladen
                              </a>
                            )}
                          </div>
                        </section>
                      );
                    })}
                  </div>
                  <small>
                    Kein Modell trainiert. Der Export speichert die Quellen für den separaten
                    GPU-Lauf.
                  </small>
                  <details className={s.advanced}>
                    <summary>Erweitert · lokale Trainer</summary>
                    <AvatarTrainerGuide />
                  </details>
                </div>
              )}
            </div>
          </aside>
        </div>
      </section>
    </div>
  );
}
