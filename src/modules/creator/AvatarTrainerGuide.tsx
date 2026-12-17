'use client';

import { useState } from 'react';
import { datasetTarget } from './avatarDatasetFormat';
import s from './AvatarTrainingWorkbench.module.css';

const mouthCommand =
  'pwsh -NoProfile -File scripts/avatar/train-creator-mouth.ps1 -Package "$HOME/Downloads/Creator-Zielavatar.bcdataset"';

const prepare = (name: string) => [
  "$paket = Join-Path $HOME 'Downloads\\Creator-" + name + ".bcdataset'",
  "$ordner = Join-Path $HOME ('Creator-Lauf-' + (Get-Date -Format 'yyyyMMdd-HHmmssfff'))",
  'New-Item -ItemType Directory -Path $ordner -ErrorAction Stop | Out-Null',
  "$roh = Join-Path $ordner 'quellen'",
  "$daten = Join-Path $ordner 'vorbereitet'",
  'node scripts/avatar/creator-dataset.mjs extract "$paket" "$roh"',
  "if ($LASTEXITCODE -ne 0) { throw 'Quellpaket konnte nicht entpackt werden.' }",
];
const motionCommand = [
  ...prepare('Bewegung'),
  'node scripts/avatar/prepare-creator-renderer.mjs "$roh/avatar-dataset.json" "$daten" --motion-only',
  "if ($LASTEXITCODE -ne 0) { throw 'Bewegungen konnten nicht vorbereitet werden.' }",
  'node --import tsx scripts/avatar/train-donor-dynamics.mjs "$daten/motion.json" "$ordner/dynamics.json"',
].join('\n');
const script = [
  ...prepare('Zielavatar'),
  "$modell = Join-Path $ordner 'modell'",
  'node scripts/avatar/prepare-creator-renderer.mjs "$roh/avatar-dataset.json" "$daten" --appearance --size 512 --max-frames 120',
  "if ($LASTEXITCODE -ne 0) { throw 'Zielbilder konnten nicht vorbereitet werden.' }",
  'python scripts/avatar/creator_neural_renderer.py train --manifest "$daten/frames.json" --subject ' +
    datasetTarget +
    ' --output "$modell" --device cuda --batch-size 2 --epochs 2',
].join('\n');

function Commands({ command, label }: { command: string; label: string }) {
  const mouth = command === mouthCommand;
  const [notice, setNotice] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setNotice(label + ' kopiert.');
    } catch {
      setNotice('Kopieren nicht verfügbar. Markiere den Text und kopiere ihn manuell.');
    }
  }
  return (
    <>
      <textarea
        className={s.commands}
        wrap={mouth ? 'soft' : 'off'}
        style={mouth ? { minHeight: '6em', overflowWrap: 'anywhere' } : undefined}
        rows={mouth ? 5 : undefined}
        readOnly
        spellCheck={false}
        onFocus={(event) => event.currentTarget.select()}
        aria-label={label}
        value={command}
      />
      <div className={s.toolbar}>
        <button type="button" onClick={() => void copy()}>
          {label} kopieren
        </button>
      </div>
      {notice && <output>{notice}</output>}
    </>
  );
}

export function AvatarTrainerGuide() {
  return (
    <>
      <section className={s.panel} aria-label="Lokales Mundtraining">
        <h3>Mundmodell unter Windows trainieren</h3>
        <p>
          Verwende nur freigegebene Aufnahmen derselben Zielperson. Wähle in der Profilwerkstatt
          dein Porträt. Übernimm es unter „Referenzbilder“ und aktiviere „Für das Aussehen
          trainieren“. Beim Export der Zielaufnahmen steht dieses Foto an erster Stelle. Ergänze
          mindestens einen Lernclip und einen unabhängigen Prüfclip.
        </p>
        <p>
          Öffne PowerShell 7 im Projektordner. Kopiere den Befehl und passe den Pfad in
          Anführungszeichen an, falls dein Paket woanders liegt. Der Browser startet kein Training.
        </p>
        <Commands command={mouthCommand} label="PowerShell-Befehl für das Mundmodell" />
        <small>
          Benötigt lokal Node.js, Playwright, Chrome oder Chromium, FFmpeg mit ffprobe und Docker
          mit dem vorhandenen PyTorch-Image. Standard ist die NVIDIA-GPU. Für die CPU hänge{' '}
          <code>-Device cpu</code> an. Kein Download oder Upload.
        </small>
        <p>
          Jeder Lauf erhält einen eigenen Ordner unter <code>.local/creator-mouth</code>. PowerShell
          zeigt die Dateipfade an. Wähle unter „Datensatz öffnen“ das Zielpaket,{' '}
          <code>Bildvergleich.json</code> und <code>Mundmodell.bcmouth</code> gemeinsam aus. Prüfe
          die acht Bildpaare. „Am Porträt ausprobieren“ öffnet in der Profilwerkstatt unter
          „Korrekturen“ das Mundmodell im Vergleich mit einer statischen Lächelpose. Starte den
          Sprechtest anschließend selbst.
        </p>
        <small>
          Das Modell verwendet Mundbilder aus deinen Aufnahmen. Halte Paket, Modell und Vergleich
          privat. Offline-Messwerte ersetzen keine Sichtprüfung. Weitere Optionen in{' '}
          <code>scripts/avatar/CREATOR_NEURAL_RENDERER.md</code>.
        </small>
      </section>
      <section className={s.panel} aria-label="Lokales Bewegungstraining">
        <h3>Bewegungen trainieren</h3>
        <p>
          Exportiere unter „Bewegungsquellen“ mindestens zwei Lernclips und genau einen separaten
          Prüfclip. Öffne PowerShell 7 im Projektordner und passe den Paketpfad an. Du brauchst
          Node.js mit tsx, Playwright, Chromium und FFmpeg mit ffprobe.
        </p>
        <Commands command={motionCommand} label="PowerShell-Befehle für Bewegungen" />
        <small>
          Der Lauf erzeugt aus den Bewegungsmessungen in <code>motion.json</code> das Modell{' '}
          <code>dynamics.json</code> im neuen Laufordner. Die Konsole zeigt unter{' '}
          <code>enabled</code> die akzeptierten Bewegungen. Master aktiviert das Modell nicht
          automatisch. Für die Stimme nutze „Sprachtraining“ in der Profilwerkstatt.
        </small>
      </section>
      <section className={s.panel} aria-label="Lokaler RGB-Trainer">
        <h3>Lokaler RGB-Trainer</h3>
        <p>
          Ein separater, experimenteller Trainer kann mit den Zielaufnahmen lokal einen RGB-Testlauf
          erzeugen. Das Bewegungspaket ist kein Eingabeformat für diesen RGB-Lauf.
        </p>
        <details className={s.markers}>
          <summary>Lokale Befehle (PowerShell)</summary>
          <div className={s.markerBody}>
            <p>
              Im Projektordner ausführen. Pfad zum exportierten Zielpaket gegebenenfalls anpassen.
              Benötigt Node.js, FFmpeg/ffprobe, Chromium, Python, NumPy und ein funktionsfähiges
              CUDA-PyTorch.
            </p>
            <Commands
              command={script}
              label="PowerShell-Befehle für den lokalen Zielavatar-Testlauf"
            />
            <small>
              Der Lauf schreibt lokale private Dateien und einen Prüfbericht{' '}
              <code>report.json</code>. Prüfe das Ergebnis visuell zusätzlich zu den Messwerten.
              Kein Modell wird in Master aktiviert. Voraussetzungen und Grenzen:{' '}
              <code>scripts/avatar/CREATOR_NEURAL_RENDERER.md</code>.
            </small>
          </div>
        </details>
      </section>
    </>
  );
}
