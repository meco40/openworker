import Image from 'next/image';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Icon } from './Icon';
import { useConfirmDialog } from '@/components/shared/ConfirmDialogProvider';
import {
  inspectPhotoSource,
  previewReferencePhoto,
  referencePhotoLimit,
  type ReferencePhoto,
} from './avatarReferenceImage';
import { fileSize, type Item } from './media';
import w from './AvatarTrainingWorkbench.module.css';
import s from './AvatarReferencePhotos.module.css';

type PhotoIssue = { name: string; reason: string };

export function useReferencePhotos(onChange: () => void) {
  const [training, setTraining] = useState<ReadonlySet<string>>(new Set());
  const [photos, setPhotos] = useState<ReferencePhoto[]>([]);
  const [issues, setIssues] = useState<PhotoIssue[]>([]);
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState<{ done: number; total: number }>();
  const owned = useRef(new Map<string, ReferencePhoto>());
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    const candidates = owned.current;
    return () => {
      candidates.forEach((photo) => URL.revokeObjectURL(photo.preview));
      candidates.clear();
    };
  }, []);

  async function add(files: readonly File[]) {
    if (!files.length || pending.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.current = controller;
    setIssues([]);
    setNotice('');
    setWorking({ done: 0, total: files.length });
    let added = 0,
      duplicate = 0,
      skipped = 0;
    const rejected: PhotoIssue[] = [];
    try {
      for (const [i, file] of files.entries()) {
        signal.throwIfAborted();
        if (owned.current.size >= referencePhotoLimit) {
          skipped = files.length - i;
          break;
        }
        try {
          const original = await inspectPhotoSource(file, signal);
          if (owned.current.has(original.sha256)) duplicate++;
          else {
            const photo = await previewReferencePhoto(original, signal);
            if (signal.aborted) {
              URL.revokeObjectURL(photo.preview);
              signal.throwIfAborted();
            }
            onChange();
            owned.current.set(photo.sha256, photo);
            setPhotos(Array.from(owned.current.values()));
            added++;
          }
        } catch (reason) {
          signal.throwIfAborted();
          rejected.push({
            name: file.name,
            reason: reason instanceof Error ? reason.message : 'Bild konnte nicht geprüft werden.',
          });
        }
        setWorking({ done: i + 1, total: files.length });
      }
      setIssues(rejected);
      setNotice(
        [
          added +
            (added === 1 ? ' Referenzkandidat hinzugefügt.' : ' Referenzkandidaten hinzugefügt.'),
          duplicate
            ? duplicate +
              (duplicate === 1
                ? ' exakte Dublette übersprungen.'
                : ' exakte Dubletten übersprungen.')
            : '',
          rejected.length
            ? rejected.length +
              (rejected.length === 1 ? ' Datei abgelehnt.' : ' Dateien abgelehnt.')
            : '',
          skipped ? 'Liste voll: ' + skipped + ' weitere Dateien übersprungen.' : '',
        ]
          .filter(Boolean)
          .join(' '),
      );
    } catch {
      if (signal.aborted)
        setNotice('Prüfung abgebrochen. Bereits geprüfte Kandidaten bleiben erhalten.');
      else setNotice('Referenzbilder konnten nicht geprüft werden.');
    } finally {
      pending.current = null;
      setWorking(undefined);
    }
  }

  function remove(sha256: string) {
    if (pending.current) return;
    const photo = owned.current.get(sha256);
    if (!photo) return;
    assign(sha256, false);
    owned.current.delete(sha256);
    URL.revokeObjectURL(photo.preview);
    setPhotos(Array.from(owned.current.values()));
    setNotice(
      photo.file.name + ' aus den Kandidaten entfernt. Die Originaldatei bleibt unverändert.',
    );
  }

  function assign(hash: string, enabled: boolean) {
    if (pending.current || !owned.current.has(hash)) return;
    onChange();
    setTraining((previous) => {
      const next = new Set(previous);
      if (enabled) next.add(hash);
      else next.delete(hash);
      return next;
    });
  }

  async function replace(entries: { file: File; role: 'train' | 'review' }[], signal: AbortSignal) {
    const staged = new Map<string, ReferencePhoto>();
    const selected = new Set<string>();
    try {
      for (const { file, role } of entries) {
        const source = await inspectPhotoSource(file, signal);
        const photo = await previewReferencePhoto(source, signal);
        staged.set(photo.sha256, photo);
        if (role === 'train') selected.add(photo.sha256);
      }
      signal.throwIfAborted();
    } catch (reason) {
      staged.forEach((p) => URL.revokeObjectURL(p.preview));
      throw reason;
    }
    owned.current.forEach((p) => URL.revokeObjectURL(p.preview));
    owned.current.clear();
    staged.forEach((value, key) => owned.current.set(key, value));
    setTraining(selected);
    setPhotos([...staged.values()]);
    setIssues([]);
    setNotice('');
  }

  return {
    photos,
    issues,
    notice,
    working,
    add,
    remove,
    replace,
    training,
    assign,
    cancel: () => pending.current?.abort(),
  };
}

const orientations = {
  landscape: 'Querformat',
  portrait: 'Hochformat',
  square: 'Quadrat',
};
const imageMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function AvatarReferencePhotos({
  bank,
  inputRef,
  available,
  hashes,
  locked,
  selected,
  select,
}: {
  bank: ReturnType<typeof useReferencePhotos>;
  inputRef?: RefObject<HTMLInputElement | null>;
  available: readonly Item[];
  hashes: ReadonlyMap<File, string>;
  locked: boolean;
  selected?: string;
  select: (sha256: string) => void;
}) {
  const localInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? localInput;
  const addButton = useRef<HTMLButtonElement>(null);
  const confirm = useConfirmDialog();
  const present = (file: File) => bank.photos.some((photo) => photo.sha256 === hashes.get(file));
  const originals = available.filter(
    ({ file, base }) => !base && imageMimes.has(file.type) && !present(file),
  );
  const disabled = locked || Boolean(bank.working);
  const full = bank.photos.length >= referencePhotoLimit;
  const portrait = available.find((item) => item.base && imageMimes.has(item.file.type));
  return (
    <section className={s.rail} aria-label="Referenzbilder der Zielperson">
      <input
        hidden
        ref={input}
        type="file"
        multiple
        aria-label="Referenzbilder der Zielperson auswählen"
        accept="image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp"
        onChange={(event) => {
          if (!disabled && !full) void bank.add(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }}
      />
      <div className={w.railActions}>
        <button
          ref={addButton}
          type="button"
          disabled={disabled || full}
          onClick={() => input.current?.click()}
        >
          <Icon name="plus" />
          Referenzbilder wählen
        </button>
        {portrait && !present(portrait.file) && (
          <button
            type="button"
            disabled={disabled || full}
            onClick={() => void bank.add([portrait.file])}
          >
            <Icon name="person" /> Porträt übernehmen
          </button>
        )}
        {originals.length > 0 && (
          <button
            type="button"
            disabled={disabled || full}
            onClick={() => void bank.add(originals.map((x) => x.file))}
          >
            Bilder aus Profilwerkstatt übernehmen
          </button>
        )}
        {bank.working && (
          <button type="button" onClick={bank.cancel}>
            Bildprüfung abbrechen
          </button>
        )}
      </div>
      {bank.working && (
        <div className={w.progress}>
          <output>
            {bank.working.done} von {bank.working.total} Bildern geprüft
          </output>
          <progress
            aria-label="Referenzbilder prüfen"
            max={bank.working.total}
            value={bank.working.done}
          />
        </div>
      )}
      <small>
        {bank.photos.length} / {referencePhotoLimit} eindeutige Referenzkandidaten
      </small>
      {bank.photos.length > 0 && (
        <div className={s.breakdown}>
          <span className={w.good}>{bank.training.size} Training</span>
          <span>{bank.photos.length - bank.training.size} nur Vergleich</span>
        </div>
      )}
      {bank.notice && <output aria-atomic="true">{bank.notice}</output>}
      {bank.issues.length > 0 && (
        <details className={w.markers}>
          <summary>{bank.issues.length} abgelehnt</summary>
          <ul className={s.issues}>
            {bank.issues.map(({ name, reason }, i) => (
              <li key={i}>
                {name}: {reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {bank.photos.length > 0 ? (
        <ul className={w.assetList} aria-label="Lokale Referenzkandidaten">
          {bank.photos.map((photo) => (
            <li
              className={s.item}
              data-selected={selected === photo.sha256}
              data-training={bank.training.has(photo.sha256)}
              key={photo.sha256}
            >
              <button
                type="button"
                className={s.photo}
                aria-label={'Foto ansehen: ' + photo.file.name}
                aria-pressed={selected === photo.sha256}
                title={photo.file.name}
                onClick={() => select(photo.sha256)}
              >
                <Image
                  src={photo.preview}
                  alt=""
                  width={40}
                  height={40}
                  loading="lazy"
                  unoptimized
                />
                <span>
                  <strong>{photo.file.name}</strong>
                  <small className={bank.training.has(photo.sha256) ? w.good : undefined}>
                    {bank.training.has(photo.sha256) ? 'Training' : 'Nur Vergleich'}
                  </small>
                  <small>
                    {photo.width} × {photo.height} px ·{' '}
                    {
                      orientations[
                        photo.width > photo.height
                          ? 'landscape'
                          : photo.width < photo.height
                            ? 'portrait'
                            : 'square'
                      ]
                    }
                  </small>
                </span>
              </button>
              <button
                className={s.remove}
                type="button"
                disabled={disabled}
                aria-label={'Foto aus Kandidaten entfernen: ' + photo.file.name}
                onClick={async (event) => {
                  const wasFocused = document.activeElement === event.currentTarget;
                  if (
                    !(await confirm({
                      title: 'Referenzbild entfernen?',
                      description:
                        photo.file.name +
                        ' aus dem Entwurf entfernen? Die Originaldatei bleibt erhalten.',
                      confirmLabel: 'Entfernen',
                      tone: 'danger',
                    }))
                  )
                    return;
                  bank.remove(photo.sha256);
                  if (wasFocused) window.requestAnimationFrame(() => addButton.current?.focus());
                }}
              >
                <Icon name="close" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <small className={w.railHint}>
          JPEG, PNG oder WebP · bis 20 MiB je Bild. Kandidaten werden separat gehalten.
        </small>
      )}
    </section>
  );
}

export function PhotoInspector({
  photo,
  enabled,
  change,
  disabled,
}: {
  photo: ReferencePhoto;
  enabled: boolean;
  change: (value: boolean) => void;
  disabled: boolean;
}) {
  return (
    <>
      <div className={w.contextBlock}>
        <span className={w.eyebrow}>Referenzbild</span>
        <h3>Foto zuordnen</h3>
        <p>{photo.file.name}</p>
      </div>
      <fieldset className={w.confirmations} disabled={disabled}>
        <label>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => change(e.currentTarget.checked)}
          />
          Für das Aussehen trainieren
        </label>
      </fieldset>
      <p className={w.muted}>
        {enabled
          ? 'Das Foto wird mit dem Zielpaket exportiert. Die lokale Aufbereitung prüft die Gesichtspunkte vor dem Lernen.'
          : 'Dieses Foto dient nur zum Vergleich und bleibt beim Export außen vor.'}
      </p>
      <dl className={w.metrics}>
        <div>
          <dt>Maße</dt>
          <dd>
            {photo.width} × {photo.height} px
          </dd>
        </div>
        <div>
          <dt>Dateigröße</dt>
          <dd>{fileSize(photo.file.size)}</dd>
        </div>
        <div>
          <dt>Verwendung</dt>
          <dd>{enabled ? 'Training' : 'Nur Vergleich'}</dd>
        </div>
      </dl>
      <p className={w.muted}>
        Wähle Front- und Dreiviertelansichten derselben Person mit beiden Augen im Bild. Nutze reine
        Seitenprofile zum Vergleich. Einzelbilder liefern keine Bewegung.
      </p>
      <details className={w.markers}>
        <summary>Fotos für den lokalen Renderer vorbereiten</summary>
        <div className={w.markerBody}>
          <small>
            Im Projektordner starten und vollständige Originalpfade selbst einsetzen. Bis zu acht
            einzelne <code>--photo</code>-Angaben sind möglich. Der Ausgabeordner muss neu sein.
          </small>
          <pre className={s.snippet}>
            node scripts/avatar/prepare-creator-stills.mjs &quot;.local/creator-stills-neu&quot;
            --photo &quot;PFAD_ZUM_ORIGINAL.jpg&quot;
          </pre>
          <small>
            Diese Einzelprüfung ist optional. Trainingsfotos werden im Zielpaket gemeinsam mit den
            Videos aufbereitet.
          </small>
        </div>
      </details>
    </>
  );
}
