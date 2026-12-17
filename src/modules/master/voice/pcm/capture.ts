export const INPUT_SAMPLE_RATE = 16_000;
export const MAX_RECORDING_SECONDS = 30;
export const MAX_INPUT_SAMPLES = INPUT_SAMPLE_RATE * MAX_RECORDING_SECONDS;

export function encodePcm16(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);

  for (let index = 0; index < samples.length; index++) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(index * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }

  return bytes;
}

export interface PcmCapture {
  finish: () => void;
  cancel: () => void;
}

export function startPcmCapture(
  onComplete: (pcm: Uint8Array<ArrayBuffer>) => void,
  onError: (cause: unknown) => void,
): PcmCapture {
  let closed = false;
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let silence: GainNode | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let length = 0;

  const samples = new Float32Array(MAX_INPUT_SAMPLES);

  const release = () => {
    if (closed) return;
    closed = true;

    clearTimeout(timeout);

    if (processor) processor.onaudioprocess = null;

    for (const track of stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }

    for (const node of [source, processor, silence]) {
      try {
        node?.disconnect();
      } catch {
        // Bereits getrennte AudioNodes sind unkritisch.
      }
    }

    if (context && context.state !== 'closed') {
      void context.close().catch(() => {});
    }

    source = null;
    processor = null;
    silence = null;
    stream = null;
    context = null;
  };

  const cancel = () => {
    release();
    samples.fill(0);
  };

  const finish = () => {
    if (closed) return;
    release();

    if (length < INPUT_SAMPLE_RATE / 10) {
      samples.fill(0);
      onError(new DOMException('Zu kurze Aufnahme', 'NoSpeechError'));
      return;
    }

    const pcm = encodePcm16(samples.subarray(0, length));
    samples.fill(0);
    onComplete(pcm);
  };

  const fail = (cause: unknown) => {
    if (closed) return;
    cancel();
    onError(cause);
  };

  const open = async () => {
    const audio = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
    context = audio;

    if (audio.sampleRate !== INPUT_SAMPLE_RATE) {
      throw new DOMException('Abtastrate nicht unterstützt', 'NotSupportedError');
    }

    const resume = audio.resume();

    const microphone = navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
      video: false,
    });

    void resume.catch(fail);

    const tracks = await microphone;

    if (closed) {
      tracks.getTracks().forEach((track) => track.stop());
      return;
    }

    stream = tracks;
    await resume;
    if (closed) return;

    source = audio.createMediaStreamSource(tracks);

    // ScriptProcessor benötigt keine zusätzliche statische Worklet-Datei.
    processor = audio.createScriptProcessor(2048, 1, 1);
    silence = audio.createGain();
    silence.gain.value = 0;

    processor.onaudioprocess = (event) => {
      if (closed) return;

      const input = event.inputBuffer.getChannelData(0);
      const size = Math.min(input.length, MAX_INPUT_SAMPLES - length);

      samples.set(input.subarray(0, size), length);
      length += size;

      if (length >= MAX_INPUT_SAMPLES) finish();
    };

    for (const track of tracks.getAudioTracks()) {
      track.onended = () => fail(new DOMException('Mikrofon getrennt', 'NotReadableError'));
    }

    source.connect(processor);
    processor.connect(silence);
    silence.connect(audio.destination);

    timeout = setTimeout(finish, MAX_RECORDING_SECONDS * 1000);
  };

  void open().catch(fail);

  return { finish, cancel };
}
