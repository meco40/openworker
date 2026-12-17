import { useEffect, useState } from 'react';
import { download, supportsProjectPicker, writeProject, type DownloadLink } from './project';
import s from './ProjectStorage.module.css';

type Snapshot = { file: Blob; link?: DownloadLink };
const filename = 'Avatar.bcavatar';

export function useProjectStorage() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [notice, setNotice] = useState('');
  const [writing, setWriting] = useState(false);
  useEffect(() => () => snapshot?.link?.release(), [snapshot]);

  function save(build: () => Blob) {
    let file: Blob;
    try {
      file = build();
    } catch {
      setNotice(
        'Projektdatei konnte nicht erstellt werden. Die Quellen bleiben im geöffneten Projekt.',
      );
      return;
    }
    try {
      const link = download(file, filename, true);
      setSnapshot({ file, link });
      setNotice(
        link?.requested === false
          ? 'Automatischer Download nicht verfügbar.'
          : 'Projekt-Download gestartet',
      );
    } catch {
      setSnapshot({ file });
      setNotice(
        supportsProjectPicker()
          ? 'Download nicht verfügbar. Wähle einen Speicherort.'
          : 'Download nicht verfügbar. Die Quellen bleiben im geöffneten Projekt.',
      );
    }
  }

  async function saveAs() {
    if (!snapshot || writing) return;
    setWriting(true);
    setNotice('Speicherort auswählen …');
    try {
      const written = await writeProject(snapshot.file, filename);
      setNotice(written ? 'Projektdatei gespeichert' : 'Auswahl abgebrochen.');
    } catch {
      setNotice('Datei konnte nicht geschrieben werden. Wähle einen anderen Speicherort.');
    } finally {
      setWriting(false);
    }
  }

  function loaded() {
    setSnapshot(undefined);
    setNotice('Projekt geladen');
  }

  return { snapshot, notice, writing, save, saveAs, loaded };
}

export function ProjectStorageFeedback({
  snapshot,
  notice,
  writing,
  saveAs,
}: ReturnType<typeof useProjectStorage>) {
  if (!notice && !snapshot) return null;
  return (
    <section className={s.feedback} aria-label="Projektsicherung">
      <output>{notice}</output>
      {snapshot && (
        <>
          {snapshot.link && (
            <a download={snapshot.link.name} href={snapshot.link.href}>
              Letzten Projektstand erneut herunterladen
            </a>
          )}
          {supportsProjectPicker() && (
            <button type="button" disabled={writing} onClick={() => void saveAs()}>
              Speicherort wählen
            </button>
          )}
        </>
      )}
    </section>
  );
}
