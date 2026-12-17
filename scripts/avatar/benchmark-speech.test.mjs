import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  benchmark,
  endpoint,
  loadCases,
  parseOptions,
  parseWav,
  summarize,
  vosk,
  whisper,
  wordErrors,
  words,
} from './benchmark-speech.mjs';

function wavFixture(size = 16_000) {
  const wav = Buffer.alloc(44 + size);

  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + size, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(size, 40);

  for (let index = 44; index < wav.length; index++) {
    wav[index] = index % 251;
  }

  return wav;
}

function speechCase(id = 'frage-01') {
  const wav = wavFixture();

  return {
    id,
    wav,
    pcm: parseWav(wav),
    reference: 'Guten Morgen',
    durationMs: 500,
  };
}

function options(overrides = {}) {
  return {
    ...parseOptions(['--cases', 'lokal', '--runs', '2', '--timeout', '2000']),
    ...overrides,
  };
}

async function localServer(t, handler) {
  const server = createServer(handler);
  const sockets = new Set();

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });

  return {
    server,
    address: `127.0.0.1:${server.address().port}`,
  };
}

// Minimaler lokaler RFC-6455-Testserver für maskierte Client-Nachrichten.
function installWebSocketFixture(server, onFrame) {
  server.on('upgrade', (request, socket, head) => {
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );

    let pending = Buffer.alloc(0);

    function reply(value) {
      const payload = Buffer.from(JSON.stringify(value));
      assert.ok(payload.length < 126);
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    }

    function receive(chunk) {
      pending = Buffer.concat([pending, chunk]);

      while (pending.length >= 2) {
        const opcode = pending[0] & 0x0f;
        const masked = (pending[1] & 0x80) !== 0;
        let length = pending[1] & 0x7f;
        let offset = 2;

        assert.ok(masked, 'Client-Nachrichten müssen maskiert sein.');

        if (length === 126) {
          if (pending.length < 4) return;
          length = pending.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (pending.length < 10) return;
          length = Number(pending.readBigUInt64BE(2));
          offset = 10;
        }

        if (pending.length < offset + 4 + length) return;

        const mask = pending.subarray(offset, offset + 4);
        const payload = Buffer.from(pending.subarray(offset + 4, offset + 4 + length));
        pending = pending.subarray(offset + 4 + length);

        for (let index = 0; index < payload.length; index++) {
          payload[index] ^= mask[index % 4];
        }

        if (opcode === 8) {
          socket.end(Buffer.from([0x88, 0]));
          return;
        }

        onFrame({ opcode, payload, reply, socket });
      }
    }

    socket.on('data', receive);
    if (head.length) receive(head);
  });
}

test('erlaubt ausschließlich numerische Loopback-Ziele mit passendem Protokoll', () => {
  for (const url of [
    'http://127.0.0.1:8080/v1/audio/transcriptions',
    'http://127.0.0.2:8080/inference',
    'http://[::1]:8080/inference',
  ]) {
    assert.equal(endpoint(url, 'http:').protocol, 'http:');
  }

  assert.equal(endpoint('ws://[::1]:2700', 'ws:').hostname, '[::1]');

  for (const url of [
    'https://api.openai.com/v1/audio/transcriptions',
    'http://localhost:8080',
    'http://192.168.1.20:8080',
    'http://10.0.0.1',
    'http://169.254.169.254',
    'http://0.0.0.0',
    'http://[::]',
    'http://[::ffff:127.0.0.1]',
    'http://127.0.0.1@evil.example',
    'http://user:secret@127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1/?token=secret',
    'http://127.0.0.1/#fragment',
    'file:///tmp/test.wav',
    'ws://127.0.0.1:2700',
  ]) {
    assert.throws(() => endpoint(url, 'http:'));
  }

  assert.throws(() => endpoint('ws://example.org:2700', 'ws:'));
  assert.throws(() => endpoint('http://127.0.0.1:2700', 'ws:'));
});

test('weist ungültige CLI-Parameter vor dem Netzwerkzugriff zurück', () => {
  assert.throws(() => parseOptions([]));
  assert.throws(() => parseOptions(['--cases', 'x', '--runs', '0']));
  assert.throws(() => parseOptions(['--cases', 'x', '--runs', '1.5']));
  assert.throws(() => parseOptions(['--cases', 'x', '--timeout', '-1']));
  assert.throws(() => parseOptions(['--cases', 'x', '--timeout', '600001']));
  assert.throws(() => parseOptions(['--cases', 'x', '--model', 'test\r\nx']));
  assert.throws(() => parseOptions(['--cases', 'x', '--unknown']));
  assert.equal(parseOptions(['--help']).help, true);
});

test('prüft PCM16, Abtastrate, Kanäle und Aufnahmegrenzen', () => {
  for (const size of [3_200, 16_000, 960_000]) {
    const wav = wavFixture(size);
    assert.deepEqual(parseWav(wav), wav.subarray(44));
  }

  for (const size of [0, 3_198, 3_201, 960_002]) {
    assert.throws(() => parseWav(wavFixture(size)));
  }

  for (const [offset, value] of [
    [20, 3],
    [22, 2],
    [24, 44_100],
    [28, 16_000],
    [32, 4],
    [34, 8],
  ]) {
    const wav = wavFixture();
    wav.writeUInt16LE(value, offset);
    assert.throws(() => parseWav(wav));
  }

  const truncated = wavFixture().subarray(0, 100);
  assert.throws(() => parseWav(truncated));

  const damaged = wavFixture();
  damaged.writeUInt32LE(0xffffffff, 40);
  assert.throws(() => parseWav(damaged));
});

test('liest WAV-Metadaten mit ungerader Chunkgröße und Padding', () => {
  const original = wavFixture();
  const metadata = Buffer.alloc(12);
  metadata.write('JUNK', 0);
  metadata.writeUInt32LE(3, 4);
  metadata.write('abc', 8);

  const wav = Buffer.concat([original.subarray(0, 36), metadata, original.subarray(36)]);
  wav.writeUInt32LE(wav.length - 8, 4);

  assert.deepEqual(parseWav(wav), original.subarray(44));
});

test('lädt deutsche WAV/TXT-Paare deterministisch ohne Sprachdienste', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'speech-benchmark-'));

  t.after(() => rm(directory, { recursive: true, force: true }));

  await writeFile(join(directory, 'b.wav'), wavFixture());
  await writeFile(join(directory, 'b.txt'), 'Wie spät ist es?');
  await writeFile(join(directory, 'a.wav'), wavFixture(3_200));
  await writeFile(join(directory, 'a.txt'), '\uFEFFÖffne meine Aufträge.\r\n');

  const cases = await loadCases(directory);

  assert.deepEqual(
    cases.map(({ id }) => id),
    ['a', 'b'],
  );
  assert.equal(cases[0].durationMs, 100);
  assert.equal(cases[0].reference, 'Öffne meine Aufträge.');

  await writeFile(join(directory, 'c.wav'), wavFixture());
  await assert.rejects(loadCases(directory), /TXT-Datei fehlt/);

  await writeFile(join(directory, 'c.txt'), ' ... ');
  await assert.rejects(loadCases(directory), /Referenz/);
});

test('normalisiert deutsche Wörter und berechnet Einfügungen, Löschungen und Ersetzungen', () => {
  assert.deepEqual(words('ÖFFNE, bitte! Straße 42.'), ['öffne', 'bitte', 'straße', '42']);

  assert.equal(wordErrors('Guten Morgen!', 'guten morgen').wer, 0);
  assert.equal(wordErrors('Öffne die Tür', 'O\u0308ffne die Tür').wer, 0);
  assert.equal(wordErrors('Guten Morgen', 'Guten Abend').wer, 0.5);
  assert.equal(wordErrors('Guten Morgen', 'Morgen').wer, 0.5);
  assert.equal(wordErrors('Guten Morgen', 'Guten schönen Morgen').wer, 0.5);
  assert.equal(wordErrors('Guten Morgen', '').wer, 1);
  assert.equal(wordErrors('Hallo', 'Hallo guten Morgen').wer, 2);
  assert.throws(() => wordErrors('...', 'Hallo'));
});

test('berechnet Median, p95 und nach Referenzwörtern gewichtete WER', () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    ok: true,
    latencyMs: index + 1,
    referenceWords: index === 0 ? 11 : 1,
    errors: index === 0 ? 3 : 0,
  }));

  rows.push({ ok: false, timeout: true });
  rows.push({ ok: false, timeout: false });

  const result = summarize(rows);

  assert.equal(result.attempted, 22);
  assert.equal(result.successful, 20);
  assert.equal(result.failed, 2);
  assert.equal(result.timeouts, 1);
  assert.equal(result.medianMs, 10.5);
  assert.equal(result.p95Ms, 19);
  assert.equal(result.werPercent, 10);
  assert.equal(summarize(rows.slice(0, 3)).medianMs, 2);
  assert.equal(summarize([]).medianMs, null);
  assert.equal(summarize([]).p95Ms, null);
  assert.equal(summarize([]).werPercent, null);
});

test('sendet das unveränderte WAV im OpenAI-kompatiblen Whisper-Multipartformular', async (t) => {
  const sample = speechCase();
  let received;

  const { address } = await localServer(t, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);

    const form = await new Response(Buffer.concat(chunks), {
      headers: { 'content-type': request.headers['content-type'] },
    }).formData();

    received = {
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      model: form.get('model'),
      language: form.get('language'),
      format: form.get('response_format'),
      filename: form.get('file').name,
      audio: Buffer.from(await form.get('file').arrayBuffer()),
    };

    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ text: ' Guten Morgen ' }));
  });

  const result = await whisper(
    sample,
    options({ whisper: new URL(`http://${address}/v1/audio/transcriptions`) }),
  );

  assert.equal(result.text, 'Guten Morgen');
  assert.ok(result.latencyMs >= 0);
  assert.equal(received.method, 'POST');
  assert.equal(received.path, '/v1/audio/transcriptions');
  assert.equal(received.authorization, undefined);
  assert.equal(received.model, 'whisper-1');
  assert.equal(received.language, 'de');
  assert.equal(received.format, 'json');
  assert.equal(received.filename, 'master.wav');
  assert.deepEqual(received.audio, sample.wav);
});

test('folgt keinen HTTP-Weiterleitungen und begrenzt Antworten', async (t) => {
  let redirected = false;

  const { address } = await localServer(t, (request, response) => {
    request.resume();

    if (request.url === '/redirect') {
      response.writeHead(307, { Location: '/target' });
      response.end();
    } else if (request.url === '/large') {
      response.end('x'.repeat(65_537));
    } else if (request.url === '/invalid') {
      response.end('{"text":42}');
    } else {
      redirected = true;
      response.end('{"text":"unerwartet"}');
    }
  });

  for (const path of ['redirect', 'large', 'invalid']) {
    await assert.rejects(
      whisper(speechCase(), options({ whisper: new URL(`http://${address}/${path}`) })),
    );
  }

  assert.equal(redirected, false);
});

test('begrenzt auch eine unvollständige HTTP-Antwort zeitlich', async (t) => {
  const { address } = await localServer(t, (request, response) => {
    request.resume();
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"text":');
  });

  await assert.rejects(
    whisper(speechCase(), options({ whisper: new URL(`http://${address}/slow`), timeout: 100 })),
    { code: 'ETIMEDOUT' },
  );
});

test('überträgt identisches PCM an Vosk und berücksichtigt alle finalen Segmente', async (t) => {
  const sample = speechCase();
  const { server, address } = await localServer(t);
  const chunks = [];
  const commands = [];

  installWebSocketFixture(server, ({ opcode, payload, reply }) => {
    if (opcode === 1) {
      const command = JSON.parse(payload.toString());
      commands.push(command);

      if (command.eof === 1) reply({ text: 'Morgen' });
      return;
    }

    assert.equal(opcode, 2);
    chunks.push(payload);

    if (chunks.length === 1) reply({ text: 'Guten' });
    else reply({ partial: 'mor' });
  });

  const result = await vosk(sample, options({ vosk: new URL(`ws://${address}`) }));

  assert.deepEqual(commands, [{ config: { sample_rate: 16_000 } }, { eof: 1 }]);
  assert.equal(chunks.length, 2);
  assert.deepEqual(Buffer.concat(chunks), sample.pcm);
  assert.equal(result.text, 'Guten Morgen');
  assert.ok(result.latencyMs >= 0);
});

test('wertet ein leeres Vosk-Endergebnis als vollständige Auslassung', async (t) => {
  const { server, address } = await localServer(t);

  installWebSocketFixture(server, ({ opcode, payload, reply }) => {
    if (opcode === 2) reply({ partial: '' });
    else if (JSON.parse(payload.toString()).eof === 1) reply({ text: '' });
  });

  const sample = speechCase();
  const result = await vosk(sample, options({ vosk: new URL(`ws://${address}`) }));

  assert.equal(result.text, '');
  assert.equal(wordErrors(sample.reference, result.text).wer, 1);
});

test('weist Vosk-Protokollfehler und vorzeitigen Verbindungsabbruch zurück', async (t) => {
  for (const mode of ['error', 'close']) {
    const { server, address } = await localServer(t);

    installWebSocketFixture(server, ({ opcode, reply, socket }) => {
      if (opcode !== 2) return;

      if (mode === 'error') reply({ error: 'Fehler' });
      else socket.destroy();
    });

    await assert.rejects(vosk(speechCase(), options({ vosk: new URL(`ws://${address}`) })));
  }
});

test('beendet einen schweigenden Vosk-Dienst mit Timeout', async (t) => {
  const { server, address } = await localServer(t);

  installWebSocketFixture(server, () => {});

  await assert.rejects(
    vosk(speechCase(), options({ vosk: new URL(`ws://${address}`), timeout: 100 })),
    { code: 'ETIMEDOUT' },
  );
});

test('trennt Erstaufrufe und warme Messungen und wechselt die Reihenfolge', async () => {
  const calls = [];
  const cases = [speechCase('a'), speechCase('b')];

  function adapter(name) {
    return async (sample) => {
      calls.push(`${name}:${sample.id}`);
      return { text: sample.reference, latencyMs: name === 'whisper' ? 100 : 80 };
    };
  }

  const result = await benchmark(cases, options(), {
    whisper: adapter('whisper'),
    vosk: adapter('vosk'),
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    'whisper:a',
    'vosk:a',
    'whisper:a',
    'vosk:a',
    'vosk:b',
    'whisper:b',
    'vosk:a',
    'whisper:a',
    'whisper:b',
    'vosk:b',
  ]);

  assert.equal(result.summary.whisper.first.successful, 1);
  assert.equal(result.summary.vosk.first.successful, 1);
  assert.equal(result.summary.whisper.warm.successful, 4);
  assert.equal(result.summary.vosk.warm.successful, 4);
  assert.equal(result.pairedWarm.whisper.successful, 4);
  assert.equal(result.summary.whisper.warm.medianMs, 100);
  assert.equal(result.summary.vosk.warm.p95Ms, 80);
  assert.equal(result.summary.whisper.warm.werPercent, 0);

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('Guten Morgen'), false);
  assert.equal(serialized.includes('"pcm"'), false);
  assert.equal(serialized.includes('"wav"'), false);
});

test('vergleicht bei Ausfällen nur erfolgreiche Paare und wiederholt keine Anfrage', async () => {
  let whisperCalls = 0;
  let voskCalls = 0;

  const result = await benchmark([speechCase()], options(), {
    whisper: async () => {
      whisperCalls++;

      return {
        text: 'Guten Morgen',
        latencyMs: whisperCalls === 2 ? 1_000 : 100,
      };
    },
    vosk: async () => {
      voskCalls++;

      if (voskCalls === 2) {
        throw Object.assign(new Error('Zeitüberschreitung'), { code: 'ETIMEDOUT' });
      }

      return { text: 'Guten Abend', latencyMs: 80 };
    },
  });

  assert.equal(result.ok, false);
  assert.equal(whisperCalls, 3);
  assert.equal(voskCalls, 3);
  assert.equal(result.summary.vosk.warm.failed, 1);
  assert.equal(result.summary.vosk.warm.timeouts, 1);
  assert.equal(result.summary.vosk.warm.werPercent, 50);
  assert.equal(result.summary.whisper.warm.medianMs, 550);
  assert.equal(result.pairedWarm.whisper.successful, 1);
  assert.equal(result.pairedWarm.whisper.medianMs, 100);
  assert.equal(result.pairedWarm.vosk.successful, 1);
});
