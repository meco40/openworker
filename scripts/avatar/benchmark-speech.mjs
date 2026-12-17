#!/usr/bin/env node

import { readFile, readdir, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const SAMPLE_RATE = 16_000;
const MIN_PCM_BYTES = 3_200;
const MAX_PCM_BYTES = 960_000;
const MAX_WAV_BYTES = MAX_PCM_BYTES + 65_536;
const MAX_RESPONSE_BYTES = 65_536;
const MAX_TEXT_CHARS = 4_000;
const CHUNK_BYTES = 8_000;

const HELP = `Lokaler Vergleich der deutschen Spracherkennung

Aufruf:
  node scripts/avatar/benchmark-speech.mjs --cases ./speech-cases [Optionen]

Testfälle:
  Je eine WAV-Datei und eine gleichnamige UTF-8-Textdatei.
  Beispiel: frage-01.wav und frage-01.txt
  WAV: PCM16 Little Endian, mono, 16000 Hz, 0,1 bis 30 Sekunden.

Optionen:
  --cases <Ordner>      Verzeichnis mit deutschen Testfällen
  --whisper <URL>       http://127.0.0.1:8080/v1/audio/transcriptions
  --vosk <URL>          ws://127.0.0.1:2700
  --model <Name>        Whisper-Modell (Standard: whisper-1)
  --runs <Anzahl>       Warme Durchläufe je Testfall (Standard: 5)
  --timeout <ms>        Zeitlimit je Anfrage (Standard: 30000)
  --check               Nur Testfälle und Konfiguration prüfen
  --json                Maschinenlesbare JSON-Ausgabe
  --help                Hilfe anzeigen

Messverfahren:
  Beide Dienste erhalten dieselben Audiodaten ohne Echtzeitverzögerung.
  Die erste Anfrage je Dienst wird separat als Erstaufruf ausgewiesen.
  Danach wechseln sich die Dienste in der Reihenfolge ab.
  Messzeit: Verbindungsaufbau bis zum vollständigen Transkript.
  WER: Summe der Wortfehler geteilt durch alle Referenzwörter.
  Fehler und Zeitüberschreitungen werden separat gezählt.
  Ein echter Kaltstart erfordert zuvor neu gestartete Dienste.

Nur numerische Loopback-Adressen sind erlaubt. Keine Weiterleitungen.
Es werden keine Dienste gestartet und keine Modelle heruntergeladen.

Exitcodes:
  0  Erfolgreich
  1  Mindestens eine Messung fehlgeschlagen
  2  Ungültige Konfiguration oder Testdaten
`;

function requireValid(condition, message) {
  if (!condition) throw new Error(message);
}

function integer(value, name, maximum) {
  requireValid(
    /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value)) &&
      Number(value) >= 1 &&
      Number(value) <= maximum,
    `${name} muss zwischen 1 und ${maximum} liegen.`,
  );
  return Number(value);
}

export function endpoint(raw, protocol) {
  let url;

  try {
    url = new URL(raw);
  } catch {
    throw new Error('Ungültige Dienstadresse.');
  }

  const loopback =
    url.hostname === '[::1]' || (isIPv4(url.hostname) && url.hostname.startsWith('127.'));

  requireValid(
    url.protocol === protocol &&
      loopback &&
      !url.username &&
      !url.password &&
      !raw.includes('?') &&
      !raw.includes('#') &&
      !raw.includes('@') &&
      !raw.includes('\\') &&
      url.port !== '0',
    `Nur ${protocol}// mit numerischer Loopback-Adresse ohne Zugangsdaten, Query oder Fragment erlaubt.`,
  );

  return url;
}

function checkProxyConfiguration() {
  const options = [process.env.NODE_OPTIONS ?? '', ...process.execArgv].join(' ');

  requireValid(
    process.env.NODE_USE_ENV_PROXY !== '1' && !/(?:^|\s)--use-env-proxy(?:\s|$|=)/.test(options),
    'Für lokale Messungen muss die automatische Node-Proxyübernahme deaktiviert sein.',
  );
}

export function parseOptions(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      cases: { type: 'string' },
      whisper: {
        type: 'string',
        default: 'http://127.0.0.1:8080/v1/audio/transcriptions',
      },
      vosk: { type: 'string', default: 'ws://127.0.0.1:2700' },
      model: { type: 'string', default: 'whisper-1' },
      runs: { type: 'string', default: '5' },
      timeout: { type: 'string', default: '30000' },
      check: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return { help: true };

  requireValid(values.cases?.trim(), 'Bitte --cases mit einem Testordner angeben.');
  requireValid(
    values.model.trim() && Buffer.byteLength(values.model) <= 256 && !/\p{Cc}/u.test(values.model),
    'Ungültiger Whisper-Modellname.',
  );

  return {
    ...values,
    model: values.model.trim(),
    whisper: endpoint(values.whisper, 'http:'),
    vosk: endpoint(values.vosk, 'ws:'),
    runs: integer(values.runs, '--runs', 1_000),
    timeout: integer(values.timeout, '--timeout', 600_000),
  };
}

export function parseWav(wav) {
  requireValid(
    Buffer.isBuffer(wav) &&
      wav.length >= 44 &&
      wav.length <= MAX_WAV_BYTES &&
      wav.toString('latin1', 0, 4) === 'RIFF' &&
      wav.toString('latin1', 8, 12) === 'WAVE' &&
      wav.readUInt32LE(4) === wav.length - 8,
    'Ungültiger RIFF/WAVE-Header oder unzulässige Dateigröße.',
  );

  let offset = 12;
  let formatFound = false;
  let pcm;

  while (offset < wav.length) {
    requireValid(offset + 8 <= wav.length, 'Unvollständiger WAV-Chunk.');

    const id = wav.toString('latin1', offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;

    offset = end + (size % 2);
    requireValid(offset <= wav.length, 'Beschädigte WAV-Chunkgröße.');

    if (id === 'fmt ') {
      requireValid(
        !formatFound &&
          size >= 16 &&
          wav.readUInt16LE(start) === 1 &&
          wav.readUInt16LE(start + 2) === 1 &&
          wav.readUInt32LE(start + 4) === SAMPLE_RATE &&
          wav.readUInt32LE(start + 8) === SAMPLE_RATE * 2 &&
          wav.readUInt16LE(start + 12) === 2 &&
          wav.readUInt16LE(start + 14) === 16,
        'PCM16 mono mit 16000 Hz erwartet.',
      );
      formatFound = true;
    }

    if (id === 'data') {
      requireValid(!pcm, 'Mehrere WAV-Datenblöcke sind unzulässig.');
      pcm = wav.subarray(start, end);
    }
  }

  requireValid(
    formatFound &&
      pcm &&
      pcm.length >= MIN_PCM_BYTES &&
      pcm.length <= MAX_PCM_BYTES &&
      pcm.length % 2 === 0,
    'Die Aufnahme muss zwischen 0,1 und 30 Sekunden lang sein.',
  );

  return pcm;
}

export function words(text) {
  return (
    text
      .normalize('NFC')
      .toLocaleLowerCase('de-DE')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

export function wordErrors(reference, transcript) {
  const expected = words(reference);
  const actual = words(transcript);

  requireValid(expected.length > 0, 'Die Referenz enthält keine Wörter.');

  let previous = Uint32Array.from({ length: actual.length + 1 }, (_, index) => index);
  let current = new Uint32Array(actual.length + 1);

  for (let i = 1; i <= expected.length; i++) {
    current[0] = i;

    for (let j = 1; j <= actual.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + Number(expected[i - 1] !== actual[j - 1]),
      );
    }

    [previous, current] = [current, previous];
  }

  const errors = previous[actual.length];

  return {
    errors,
    referenceWords: expected.length,
    wer: errors / expected.length,
  };
}

export async function loadCases(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && /\.wav$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  requireValid(names.length > 0, 'Keine WAV-Testfälle gefunden.');

  const cases = [];

  for (const name of names) {
    const id = name.slice(0, -4);
    const audioPath = join(directory, name);
    const textPath = join(directory, `${id}.txt`);

    try {
      const audioInfo = await stat(audioPath);
      const textInfo = await stat(textPath);

      requireValid(audioInfo.size <= MAX_WAV_BYTES, 'WAV-Datei zu groß.');
      requireValid(
        textInfo.isFile() && textInfo.size <= MAX_TEXT_CHARS * 4,
        'Ungültige oder zu große Referenzdatei.',
      );

      const wav = await readFile(audioPath);
      const pcm = parseWav(wav);
      const reference = new TextDecoder('utf-8', { fatal: true })
        .decode(await readFile(textPath))
        .trim();

      requireValid(
        [...reference].length <= MAX_TEXT_CHARS && words(reference).length > 0,
        'Leere oder zu lange deutsche Referenz.',
      );

      cases.push({
        id,
        wav,
        pcm,
        reference,
        durationMs: pcm.length / 32,
      });
    } catch (error) {
      const reason = error.code === 'ENOENT' ? 'Zugehörige TXT-Datei fehlt.' : error.message;
      throw new Error(`${name}: ${reason}`, { cause: error });
    }
  }

  return cases;
}

function transcriptText(value) {
  requireValid(
    typeof value === 'string' && [...value].length <= MAX_TEXT_CHARS,
    'Ungültiges Transkript.',
  );

  // Leere Erkennung ist eine vollständige Auslassung und zählt zur WER.
  return value.trim();
}

function timeoutError() {
  const error = new Error('Zeitüberschreitung beim Sprachdienst.');
  error.code = 'ETIMEDOUT';
  return error;
}

export async function whisper(testCase, options) {
  const form = new FormData();
  form.set('model', options.model);
  form.set('language', 'de');
  form.set('response_format', 'json');
  form.set('file', new Blob([testCase.wav], { type: 'audio/wav' }), 'master.wav');

  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  const url = endpoint(String(options.whisper), 'http:');
  const started = performance.now();

  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST',
      agent: false,
      headers: {
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'Content-Type': encoded.headers.get('content-type'),
        'Content-Length': body.length,
        Connection: 'close',
      },
    });

    let settled = false;
    const timer = setTimeout(() => finish(timeoutError()), options.timeout);

    function finish(error, text) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();

      if (error) reject(error);
      else resolve({ text, latencyMs: performance.now() - started });
    }

    req.on('error', (error) => finish(error));

    req.on('response', (response) => {
      const chunks = [];
      let size = 0;

      response.on('error', (error) => finish(error));
      response.on('aborted', () => finish(new Error('HTTP-Antwort abgebrochen.')));

      if (response.statusCode < 200 || response.statusCode >= 300) {
        finish(new Error(`Whisper antwortete mit HTTP ${response.statusCode}.`));
        return;
      }

      if (Number(response.headers['content-length']) > MAX_RESPONSE_BYTES) {
        finish(new Error('Whisper-Antwort zu groß.'));
        return;
      }

      response.on('data', (chunk) => {
        size += chunk.length;

        if (size > MAX_RESPONSE_BYTES) {
          finish(new Error('Whisper-Antwort zu groß.'));
          return;
        }

        chunks.push(chunk);
      });

      response.on('end', () => {
        if (settled) return;

        try {
          const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          const result = JSON.parse(raw);
          finish(null, transcriptText(result?.text));
        } catch {
          finish(new Error('Ungültige Whisper-Antwort.'));
        }
      });
    });

    req.end(body);
  });
}

export function vosk(testCase, options) {
  checkProxyConfiguration();
  const url = endpoint(String(options.vosk), 'ws:');
  const started = performance.now();

  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const segments = [];
    let offset = 0;
    let eofSent = false;
    let settled = false;
    let receivedBytes = 0;

    const timer = setTimeout(() => finish(timeoutError()), options.timeout);

    function finish(error, text) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const latencyMs = performance.now() - started;

      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close();
      }

      if (error) reject(error);
      else resolve({ text, latencyMs });
    }

    function sendNext() {
      if (offset < testCase.pcm.length) {
        const end = Math.min(offset + CHUNK_BYTES, testCase.pcm.length);
        socket.send(testCase.pcm.subarray(offset, end));
        offset = end;
        return;
      }

      eofSent = true;
      socket.send('{"eof" : 1}');
    }

    socket.addEventListener('open', () => {
      if (settled) return;

      try {
        socket.send(JSON.stringify({ config: { sample_rate: SAMPLE_RATE } }));
        sendNext();
      } catch {
        finish(new Error('Vosk-Audiodaten konnten nicht gesendet werden.'));
      }
    });

    socket.addEventListener('message', (event) => {
      if (settled) return;

      try {
        requireValid(typeof event.data === 'string', 'Vosk-Textantwort erwartet.');

        receivedBytes += Buffer.byteLength(event.data);
        requireValid(receivedBytes <= MAX_RESPONSE_BYTES, 'Vosk-Antwort zu groß.');

        const result = JSON.parse(event.data);

        requireValid(
          result &&
            typeof result === 'object' &&
            !Array.isArray(result) &&
            !Object.hasOwn(result, 'error'),
          'Vosk meldete einen Fehler.',
        );

        if (typeof result.text === 'string') {
          const text = transcriptText(result.text);
          if (text) segments.push(text);
        } else {
          requireValid(!eofSent && typeof result.partial === 'string', 'Ungültige Vosk-Antwort.');
        }

        if (eofSent) {
          finish(null, transcriptText(segments.join(' ')));
          return;
        }

        // Der Vosk-Referenzserver antwortet einmal je PCM-Block.
        // Ein früher text-Wert ist ein Segment, noch kein Aufnahmeende.
        sendNext();
      } catch {
        finish(new Error('Ungültige oder zu große Vosk-Antwort.'));
      }
    });

    socket.addEventListener('error', () => {
      finish(new Error('Vosk-WebSocket nicht erreichbar oder Verbindung fehlgeschlagen.'));
    });

    socket.addEventListener('close', () => {
      finish(new Error('Vosk-Verbindung vor dem Endergebnis geschlossen.'));
    });
  });
}

function rounded(value) {
  return Math.round(value * 1_000) / 1_000;
}

export function summarize(rows) {
  const successful = rows.filter((row) => row.ok);
  const times = successful.map((row) => row.latencyMs).sort((a, b) => a - b);
  const count = times.length;
  const middle = Math.floor(count / 2);
  const errors = successful.reduce((sum, row) => sum + row.errors, 0);
  const referenceWords = successful.reduce((sum, row) => sum + row.referenceWords, 0);

  return {
    attempted: rows.length,
    successful: count,
    failed: rows.length - count,
    timeouts: rows.filter((row) => row.timeout).length,
    medianMs: count ? rounded((times[middle] + times[Math.floor((count - 1) / 2)]) / 2) : null,
    p95Ms: count ? rounded(times[Math.ceil(count * 0.95) - 1]) : null,
    errors,
    referenceWords,
    werPercent: referenceWords ? rounded((errors / referenceWords) * 100) : null,
  };
}

async function measure(provider, adapter, testCase, options, phase, run) {
  const base = { provider, phase, run, caseId: testCase.id };

  try {
    const { text, latencyMs } = await adapter(testCase, options);
    const { errors, referenceWords } = wordErrors(testCase.reference, text);

    return {
      ...base,
      ok: true,
      latencyMs: rounded(latencyMs),
      errors,
      referenceWords,
    };
  } catch (error) {
    return {
      ...base,
      ok: false,
      timeout: error.code === 'ETIMEDOUT',
      error: error.code === 'ECONNREFUSED' ? 'Lokaler Dienst nicht erreichbar.' : error.message,
    };
  }
}

export async function benchmark(cases, options, adapters = { whisper, vosk }) {
  requireValid(cases.length > 0, 'Keine Testfälle vorhanden.');

  const rows = [];
  const providers = ['whisper', 'vosk'];

  for (const provider of providers) {
    rows.push(await measure(provider, adapters[provider], cases[0], options, 'first', 0));
  }

  for (let run = 1; run <= options.runs; run++) {
    for (const [index, testCase] of cases.entries()) {
      const order = (run + index) % 2 === 1 ? providers : [...providers].reverse();

      for (const provider of order) {
        rows.push(await measure(provider, adapters[provider], testCase, options, 'warm', run));
      }
    }
  }

  const summary = {};

  for (const provider of providers) {
    const own = rows.filter((row) => row.provider === provider);

    summary[provider] = {
      first: summarize(own.filter((row) => row.phase === 'first')),
      warm: summarize(own.filter((row) => row.phase === 'warm')),
    };
  }

  // Bei Ausfällen nur identische erfolgreiche Paare direkt vergleichen.
  const paired = { whisper: [], vosk: [] };

  for (let index = 2; index < rows.length; index += 2) {
    const left = rows[index];
    const right = rows[index + 1];

    if (left.ok && right.ok) {
      paired[left.provider].push(left);
      paired[right.provider].push(right);
    }
  }

  return {
    ok: rows.every((row) => row.ok),
    config: {
      language: 'de',
      model: options.model,
      sampleRate: SAMPLE_RATE,
      runs: options.runs,
      timeoutMs: options.timeout,
      chunkBytes: CHUNK_BYTES,
      timing: 'connection-to-final-transcript',
      streaming: 'unpaced',
      percentile: 'nearest-rank',
    },
    cases: cases.map(({ id, durationMs, reference }) => ({
      id,
      durationMs,
      referenceWords: words(reference).length,
    })),
    summary,
    pairedWarm: {
      whisper: summarize(paired.whisper),
      vosk: summarize(paired.vosk),
    },
    rows,
  };
}

function printReport(report) {
  const format = (value) => (value === null ? '–' : value);

  console.log(
    `${report.cases.length} Testfälle, ${report.config.runs} warme Durchläufe je Testfall`,
  );
  console.log('Messzeit vom Verbindungsaufbau bis zum vollständigen Transkript.');

  const table = [];

  for (const provider of ['whisper', 'vosk']) {
    for (const [phase, result] of [
      ['Erstaufruf', report.summary[provider].first],
      ['Warm', report.summary[provider].warm],
      ['Warm, gepaart', report.pairedWarm[provider]],
    ]) {
      table.push({
        Dienst: provider === 'whisper' ? 'Whisper' : 'Vosk',
        Phase: phase,
        Erfolg: `${result.successful}/${result.attempted}`,
        Fehler: result.failed,
        Zeitlimits: result.timeouts,
        'Median (ms)': format(result.medianMs),
        'p95 (ms)': format(result.p95Ms),
        'WER (%)': format(result.werPercent),
      });
    }
  }

  console.table(table);
  console.log('Der Erstaufruf belegt keinen Kaltstart des Modells.');
  console.log('Der gepaarte Vergleich berücksichtigt nur beidseitig erfolgreiche Messungen.');

  for (const row of report.rows) {
    if (!row.ok) {
      console.error(
        `${row.provider} / ${JSON.stringify(row.caseId)} / Durchlauf ${row.run}: ${row.error}`,
      );
    }
  }
}

export async function main(args) {
  const options = parseOptions(args);

  if (options.help) {
    console.log(HELP);
    return 0;
  }

  const cases = await loadCases(options.cases);

  if (options.check) {
    const result = {
      ok: true,
      count: cases.length,
      cases: cases.map(({ id, durationMs, reference }) => ({
        id,
        durationMs,
        referenceWords: words(reference).length,
      })),
    };

    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`${result.count} gültige Testfälle. Keine Dienste aufgerufen.`);
      console.table(result.cases);
    }

    return 0;
  }

  checkProxyConfiguration();

  const report = await benchmark(cases, options);

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);

  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (process.argv.slice(2).includes('--json')) {
      console.log(JSON.stringify({ ok: false, error: error.message }));
    } else {
      console.error(`Fehler: ${error.message}`);
    }

    process.exitCode = 2;
  }
}
