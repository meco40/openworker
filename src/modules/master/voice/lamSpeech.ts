import type { HeadAudio } from '@met4citizen/headaudio';
import type { PcmPlayback } from '../types';
import { channels, frameSamples, interpolateMouth } from './lamTimeline';
import { OUTPUT_SAMPLE_RATE } from './pcm/output';
import { articulation } from './windowsSpeech';

export interface LipFrame {
  t: number;
  visemes: Float32Array;
  energy: number;
  jawOpen: number;
  speaking: boolean;
  arkit?: Float32Array;
}

export function createLamSpeech(
  root: string,
  indices: Record<string, number>,
  status: (s: string) => void,
) {
  let worker: Worker | undefined;
  let id = 0;
  let playback: PcmPlayback | null = null;
  let track = new Float32Array(0);
  const mouth = new Float32Array(channels);
  let analyzer: HeadAudio | undefined;
  let silentSource: AudioBufferSourceNode | undefined;
  const visemes = new Float32Array(15);
  let energy = 0;
  let ready = false;
  let failed = false;
  let disposed = false;

  function fallback() {
    worker?.terminate();
    worker = undefined;
    failed = true;
    ready = false;
    if (!disposed) status('HeadAudio');
  }
  function warm() {
    if (worker || disposed || failed) return;
    try {
      worker = new Worker(new URL('./lamSpeech.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => {
        if (disposed) return;
        if (data.ready) {
          ready = true;
          status(data.gpu ? 'Wav2ARKit · WebGPU' : 'Wav2ARKit · CPU');
          return;
        }
        if (data.error) {
          fallback();
          return;
        }
        if (data.id !== id || !playback) return;
        const offset = data.start * channels;
        track.set(data.values.subarray(0, track.length - offset), offset);
      };
      worker.onerror = fallback;
      worker.postMessage({ root });
    } catch {
      fallback();
    }
  }

  // This worklet has zero outputs. Only the PCM player owns audible sound.
  async function classify({ pcm, audio, origin }: PcmPlayback, turn: number) {
    if (!audio.audioWorklet || typeof AudioWorkletNode === 'undefined') return;
    try {
      const [{ HeadAudio: Analyzer }] = await Promise.all([
        import('@met4citizen/headaudio/modules/headaudio.mjs'),
        audio.audioWorklet.addModule('/vendor/headaudio/headworklet.mjs'),
      ]);
      if (turn !== id) return;
      const node: HeadAudio = new Analyzer(audio);
      analyzer = node;
      await node.loadModel('/vendor/headaudio/model-en-mixed.bin');
      if (turn !== id) return;
      node.onvalue = (key, value) => {
        const i = indices[key.replace(/^viseme_/, '')];
        if (turn === id && i !== undefined) visemes[i] = value;
      };
      const source = audio.createBufferSource();
      silentSource = source;
      const buffer = audio.createBuffer(1, pcm.length, OUTPUT_SAMPLE_RATE);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768;
      source.buffer = buffer;
      source.connect(node);
      const offset = Math.max(0, audio.currentTime - origin + 0.11);
      if (offset < buffer.duration)
        source.start(Math.max(audio.currentTime, origin - 0.11), offset);
    } catch {
      if (turn === id) analyzer = undefined;
    }
  }
  function setPlayback(value: PcmPlayback | null) {
    if (value === playback) return;
    id++;
    silentSource?.disconnect();
    analyzer?.disconnect();
    silentSource = undefined;
    analyzer = undefined;
    visemes.fill(0);
    energy = 0;
    playback = value;
    track = new Float32Array(
      value ? Math.ceil(value.pcm.length / frameSamples) * channels : 0,
    ).fill(NaN);
    if (value) {
      warm();
      void classify(value, id);
    }
    worker?.postMessage({ id, pcm: value?.pcm ?? null });
  }
  function apply(frame: LipFrame, dt: number) {
    frame.arkit = undefined;
    if (!playback) return;
    energy = frame.energy;
    const { audio, origin } = playback;
    analyzer?.update(dt * 1000);
    const time = audio.currentTime - origin - (audio.outputLatency || 0);
    // Look ahead through the mouth filter and the next render tick.
    if (ready && interpolateMouth(track, Math.max(0, (time + 0.085) * 30), mouth)) {
      frame.arkit = mouth;
    } else if (analyzer && visemes.some((v) => v > 0.01)) {
      frame.visemes.set(visemes);
    }
  }
  return {
    warm,
    setPlayback,
    apply,
    contact(weights: Record<string, number>) {
      if (!playback?.marks) return;
      const { audio, origin, marks } = playback;
      articulation(
        marks,
        (audio.currentTime - origin - (audio.outputLatency || 0)) * OUTPUT_SAMPLE_RATE,
        weights,
        energy,
      );
    },
    dispose() {
      disposed = true;
      setPlayback(null);
      worker?.terminate();
    },
  };
}
