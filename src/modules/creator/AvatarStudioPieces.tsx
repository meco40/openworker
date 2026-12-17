import { useCallback, useEffect, useRef, useState } from 'react';
import Image from 'next/image';
import { Icon } from './Icon';
import type { AvatarEvidence } from './avatarDataset';
import type { ReferencePhoto } from './avatarReferenceImage';
import type { Item } from './media';
import type { TrainingReceipt } from './trainingReceipt';
import s from './AvatarTrainingWorkbench.module.css';

export const studioTabs = [
  ['source', 'Quelle'],
  ['review', 'Kontrolle'],
  ['export', 'Export'],
] as const;
export type StudioTab = (typeof studioTabs)[number][0];

export function StudioTabs({
  panel,
  selected,
  change,
  visit,
}: {
  panel: string;
  selected: StudioTab;
  change: (value: StudioTab) => void;
  visit: (value: StudioTab) => void;
}) {
  const tabs = useRef<Array<HTMLButtonElement | null>>([]);
  return (
    <div role="tablist" aria-label="Studio-Arbeitsschritte" className={s.inspectorTabs}>
      {studioTabs.map(([key, label], i) => (
        <button
          ref={(element) => {
            tabs.current[i] = element;
          }}
          key={key}
          type="button"
          role="tab"
          data-step={key}
          aria-selected={selected === key}
          aria-controls={panel}
          id={panel + '-' + key}
          tabIndex={selected === key ? 0 : -1}
          onClick={() => visit(key)}
          onKeyDown={(event) => {
            let next: number;
            if (event.key === 'ArrowRight') next = (i + 1) % studioTabs.length;
            else if (event.key === 'ArrowLeft')
              next = (i + studioTabs.length - 1) % studioTabs.length;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = studioTabs.length - 1;
            else return;
            event.preventDefault();
            tabs.current[next]?.focus();
            change(studioTabs[next][0]);
          }}
        >
          <span aria-hidden="true">{i + 1}</span>
          {label}
        </button>
      ))}
    </div>
  );
}

const clock = (value: number) => {
  if (!Number.isFinite(value) || value < 0) return '–';
  const rounded = Math.round(value * 1000);
  return (
    String(Math.floor(rounded / 60000)).padStart(2, '0') +
    ':' +
    (Math.floor(rounded / 1000) % 60).toString().padStart(2, '0') +
    '.' +
    String(rounded % 1000).padStart(3, '0')
  );
};

function VideoCanvas({
  file,
  connectVideo,
  evidence,
}: {
  file: File;
  connectVideo: (element: HTMLVideoElement | null) => void;
  evidence?: AvatarEvidence;
}) {
  const ownVideo = useRef<HTMLVideoElement>(null);
  const attach = useCallback(
    (element: HTMLVideoElement | null) => {
      ownVideo.current = element;
      connectVideo(element);
    },
    [connectVideo],
  );
  const [stamp, setStamp] = useState(0);
  const [duration, setDuration] = useState<number>();
  const [unreadable, setUnreadable] = useState(false);
  function nudge(seconds: number) {
    const element = ownVideo.current;
    if (!element || !Number.isFinite(element.duration)) return;
    element.pause();
    element.currentTime = Math.max(0, Math.min(element.duration, element.currentTime + seconds));
  }
  useEffect(() => {
    const source = ownVideo.current;
    if (!source) return;
    try {
      const owned = URL.createObjectURL(file);
      source.src = owned;
      return () => {
        source.removeAttribute('src');
        URL.revokeObjectURL(owned);
      };
    } catch {
      const handle = window.setTimeout(() => setUnreadable(true));
      return () => window.clearTimeout(handle);
    }
  }, [file]);
  return (
    <>
      <div className={s.previewScreen}>
        {/* Local originals do not necessarily have subtitles. */}
        {/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
        <video
          ref={attach}
          aria-label="Vorschau der gewählten Videoquelle"
          controls
          muted
          playsInline
          preload="auto"
          onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
          onTimeUpdate={(event) => setStamp(event.currentTarget.currentTime)}
          onSeeked={(event) => setStamp(event.currentTarget.currentTime)}
          onError={() => setUnreadable(true)}
        />
        {unreadable && (
          <p className={s.previewError}>
            Video nicht abspielbar. MP4 mit H.264 oder WebM versuchen.
          </p>
        )}
      </div>
      <div className={s.transportMeta}>
        <span>
          <b>Position</b> <time>{clock(stamp)}</time>
        </span>
        <div className={s.fineSeek}>
          <button
            type="button"
            disabled={unreadable || !Number.isFinite(duration)}
            aria-label="100 Millisekunden zurück"
            onClick={() => nudge(-0.1)}
          >
            <Icon name="left" /> 0,1 s
          </button>
          <button
            type="button"
            disabled={unreadable || !Number.isFinite(duration)}
            aria-label="100 Millisekunden vor"
            onClick={() => nudge(0.1)}
          >
            0,1 s <Icon name="arrow" />
          </button>
        </div>
        <span>
          <b>Länge</b>{' '}
          <time>{clock(duration ?? (evidence ? evidence.durationUs / 1e6 : NaN))}</time>
        </span>
      </div>
    </>
  );
}

function ReviewFrame({ pixels, side, label }: { pixels: string; side: number; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d');
    if (!ctx) return;
    const rgb = atob(pixels);
    const image = ctx.createImageData(side, side);
    for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
      image.data[j] = rgb.charCodeAt(i);
      image.data[j + 1] = rgb.charCodeAt(i + 1);
      image.data[j + 2] = rgb.charCodeAt(i + 2);
      image.data[j + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
  }, [pixels, side]);
  return (
    <figure>
      <figcaption>{label}</figcaption>
      <div>
        <canvas ref={canvas} width={side} height={side} aria-label={label} />
      </div>
    </figure>
  );
}

export function StudioComparison({
  data,
  close,
}: {
  data: NonNullable<TrainingReceipt['comparison']>;
  close: () => void;
}) {
  const [index, select] = useState(0);
  const [zoom, setZoom] = useState(false);
  const [focus, setFocus] = useState(34);
  const position = Math.min(index, data.frames.length - 1);
  const frame = data.frames[position];
  return (
    <section className={s.previewPane} aria-label="Zeitgleicher Bildvergleich">
      <header className={s.paneTitle}>
        <div>
          <span className={s.eyebrow}>Prüfclip · {data.side} px</span>
          <h3>Bildvergleich</h3>
        </div>
        <button type="button" className={s.linkButton} onClick={close}>
          Zur Aufnahme <Icon name="arrow" />
        </button>
      </header>
      <div
        className={s.comparison}
        data-zoom={zoom}
        style={{ transformOrigin: '50% ' + focus + '%' }}
      >
        <ReviewFrame label="Original" side={data.side} pixels={frame.original} />
        <ReviewFrame label="Trainierter Avatar" side={data.side} pixels={frame.generated} />
      </div>
      <div className={s.portraitFoot}>
        <button type="button" onClick={() => setZoom(!zoom)} aria-pressed={zoom}>
          <Icon name="zoom" />
          {zoom ? 'Gesamtbild' : 'Vergrößern'}
        </button>
        <output>
          {clock(frame.ptsUs / 1e6)} · {position + 1} / {data.frames.length}
        </output>
      </div>
      {zoom && (
        <label className={s.zoomFocus}>
          Bildausschnitt
          <input
            type="range"
            min={0}
            max={100}
            value={focus}
            aria-valuetext={focus + ' Prozent von oben'}
            onChange={(event) => setFocus(event.currentTarget.valueAsNumber)}
          />
          <span>{focus} %</span>
        </label>
      )}
      <div className={s.frameBar}>
        <button
          type="button"
          aria-label="Vorheriges Bildpaar"
          disabled={position === 0}
          onClick={() => select(position - 1)}
        >
          <Icon name="left" />
        </button>
        <input
          type="range"
          min={0}
          max={data.frames.length - 1}
          aria-label="Bildpaar"
          aria-valuetext={'Bildpaar ' + (position + 1) + ' von ' + data.frames.length}
          value={position}
          onChange={(event) => select(event.currentTarget.valueAsNumber)}
        />
        <button
          type="button"
          aria-label="Nächstes Bildpaar"
          disabled={position === data.frames.length - 1}
          onClick={() => select(position + 1)}
        >
          <Icon name="arrow" />
        </button>
      </div>
    </section>
  );
}

export function StudioPreview({
  videoFile,
  evidence,
  reference,
  portrait,
  trainingPhoto,
  onOpenPackage,
  onPhotos,
  photoMode = false,
  pickPhotos,
  disabled = false,
  connectVideo,
  pick,
}: {
  videoFile?: File;
  evidence?: AvatarEvidence;
  reference?: ReferencePhoto;
  portrait?: Item;
  trainingPhoto?: boolean;
  onOpenPackage: () => void;
  onPhotos: () => void;
  photoMode?: boolean;
  pickPhotos?: () => void;
  disabled?: boolean;
  connectVideo: (element: HTMLVideoElement | null) => void;
  pick: () => void;
}) {
  const source = reference?.file ?? videoFile;
  return (
    <section className={s.previewPane} aria-label="Arbeitsvorschau">
      <header className={s.paneTitle}>
        <div>
          <span className={s.eyebrow}>Arbeitsvorschau</span>
          <h3 title={source?.name}>
            {source?.name ?? (portrait ? portrait.file.name + ' · Porträt' : 'Quellen auswählen')}
          </h3>
        </div>
        {source && (
          <span className={s.statusTag}>{reference ? 'Referenzfoto' : 'Originalvideo'}</span>
        )}
      </header>
      {reference ? (
        <>
          <div className={s.previewScreen}>
            <Image
              priority
              src={reference.preview}
              height={reference.height}
              width={reference.width}
              alt={'Referenzvorschau ' + reference.file.name}
              unoptimized
            />
          </div>
          <div className={s.transportMeta}>
            <span>
              <b>Original</b> {reference.width} × {reference.height} px
            </span>
            <span>{trainingPhoto ? 'Trainingsfoto' : 'Nur Vergleich'}</span>
          </div>
        </>
      ) : videoFile ? (
        <VideoCanvas file={videoFile} evidence={evidence} connectVideo={connectVideo} />
      ) : portrait ? (
        <>
          <div className={s.previewScreen}>
            <Image
              src={portrait.url}
              width={600}
              height={750}
              unoptimized
              alt="Gewähltes Porträt aus der Profilwerkstatt"
            />
          </div>
          <div className={s.portraitFoot}>
            <span>Vorlage aus der Profilwerkstatt</span>
            <button type="button" onClick={onPhotos}>
              Fotos zuordnen <Icon name="arrow" />
            </button>
          </div>
        </>
      ) : (
        <div className={s.previewScreen} data-empty="true">
          <div className={s.previewEmpty}>
            <div className={s.previewIcon}>
              <Icon name="face" />
            </div>
            <h4>{photoMode ? 'Referenzbilder ergänzen' : 'Material öffnen'}</h4>
            <p>
              {photoMode
                ? 'Ziehe JPEG, PNG oder WebP hierher. Jedes Bild dient zunächst nur zum Vergleich.'
                : 'Ziehe MP4, MOV oder WebM bis 150 MB und Referenzbilder hierher. Ein .bcdataset kannst du zusammen mit Bildvergleich.json öffnen.'}
            </p>
            <button
              type="button"
              className={s.primaryAction}
              disabled={disabled}
              onClick={photoMode ? pickPhotos : pick}
            >
              <Icon name="plus" />
              {photoMode ? 'Fotos hinzufügen' : 'Erstes Video wählen'}
            </button>
            <button type="button" disabled={disabled} onClick={onOpenPackage}>
              <Icon name="folder" /> Trainingspaket laden
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
