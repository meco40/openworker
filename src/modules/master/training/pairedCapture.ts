import { cameraDurationMs } from './cameraMotion';
import type { Calibration } from './liveMotion';
import { INPUT_SAMPLE_RATE } from '../voice/pcm/capture';

type Point = { x: number; y: number; z: number };
export type FaceDetail = {
  matrix: number[];
  scores: Record<string, number>;
  surface?: import('./surface').Surface;
};
type MeshFrame = { sample: number; xyz: number[]; detail?: FaceDetail };
export const liveDurationMs = 30000;
type CameraSize = { width: number; height: number; calibration?: Calibration };

export class PairedSamples {
  private pcm: Int16Array;
  constructor(private live?: CameraSize) {
    this.pcm = new Int16Array(
      INPUT_SAMPLE_RATE * ((live ? liveDurationMs : cameraDurationMs) / 1000 + 1),
    );
  }
  private first?: number;
  private length = 0;
  private gap = false;
  private frames: MeshFrame[] = [];

  append(start: number, samples: Int16Array) {
    this.first ??= start;
    // Chromium can emit one silent render quantum before the device starts.
    // Discard only that prefix. Never splice a gap into an active recording.
    if (
      this.length === 128 &&
      start > this.first + this.length &&
      !this.pcm.subarray(0, 128).some(Boolean)
    ) {
      this.first = start;
      this.length = 0;
    }
    if (start - this.first !== this.length || this.length + samples.length > this.pcm.length) {
      this.gap = true;
      return;
    }
    this.pcm.set(samples, this.length);
    this.length += samples.length;
  }

  frame(time: number, points?: readonly Point[], detail?: FaceDetail) {
    if (
      this.live &&
      (!detail ||
        detail.matrix.length !== 16 ||
        Object.keys(detail.scores).length !== 52 ||
        !detail.matrix.every(Number.isFinite) ||
        !Object.values(detail.scores).every(Number.isFinite))
    )
      return;
    if (points?.length !== 478 || !Number.isFinite(time)) return;
    const sample = Math.round(time * INPUT_SAMPLE_RATE);
    if (sample <= (this.frames.at(-1)?.sample ?? -1)) return;
    const xyz = points.flatMap(({ x, y, z }) => [x, y, z]);
    if (xyz.every(Number.isFinite)) this.frames.push({ sample, xyz, detail });
  }

  finish(keep: boolean) {
    try {
      if (!keep || this.gap || this.first === undefined) return;
      const base = this.first;
      const frames = this.frames
        .map(({ sample, xyz, detail }) => ({ sample: sample - base, xyz, detail }))
        .filter(({ sample }) => sample >= 0 && sample < this.length);
      if (frames.length < 2) return;
      return new Blob(
        [
          JSON.stringify({
            version: this.live ? 2 : 1,
            camera: this.live,
            topology: 'mediapipe-face-landmarker-478',
            sampleRate: INPUT_SAMPLE_RATE,
            pcm: Array.from(this.pcm.subarray(0, this.length)),
            frames,
          }),
        ],
        { type: 'application/json' },
      );
    } finally {
      this.pcm.fill(0);
      this.frames = [];
      this.length = 0;
    }
  }
}

export function pairedCapture(live?: CameraSize) {
  const audio = new AudioContext({ sampleRate: INPUT_SAMPLE_RATE });
  const samples = new PairedSamples(live);
  let worklet: AudioWorkletNode | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let closed = false;

  return {
    async start(stream: MediaStream) {
      if (audio.sampleRate !== INPUT_SAMPLE_RATE || !stream.getAudioTracks().length) {
        throw new Error('Kein kompatibles Mikrofon verfügbar.');
      }
      await audio.audioWorklet.addModule('/master/paired-audio.js');
      if (closed) return;
      await audio.resume();
      if (closed) return;
      worklet = new AudioWorkletNode(audio, 'paired-audio', {
        channelCount: 1,
        channelCountMode: 'explicit',
        numberOfOutputs: 0,
      });
      worklet.port.onmessage = ({ data }) => {
        if (!closed) samples.append(data.start, data.samples);
      };
      source = audio.createMediaStreamSource(stream);
      source.connect(worklet);
    },
    timestamp: () => audio.currentTime,
    frame: (time: number, points?: readonly Point[], detail?: FaceDetail) =>
      samples.frame(time, points, detail),
    finish(keep: boolean) {
      closed = true;
      worklet?.port.close();
      source?.disconnect();
      worklet?.disconnect();
      void audio.close().catch(() => {});
      return samples.finish(keep);
    },
  };
}
