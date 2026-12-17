import { useEffect, useRef, useState, type RefObject } from 'react';
import { neutral, type Corrections } from '../avatar/corrections';
import {
  useCreatorPortrait,
  useCreatorScope,
  useCreatorVisible,
} from '../../creator/creatorContext';
import { createPersonalRenderer } from '../avatar/portraitRenderer';
import type { LivePose } from '../training/liveMotion';
import type { createRestPortrait } from '../avatar/flashHeadMotion';
import { watchMouth, type MouthSetup } from '../avatar/mouthModel';
import type { Expression } from '../avatar/flashHead';
import { createArticulationTrack } from '../avatar/speechArticulation';
import { readSpeechModel, speechStorageKey, type SpeechModel } from '../avatar/speechModel';
import type { MotionPlan } from '../avatar/lamMotion';
import type { MasterAvatarAudioStream } from '../types';
import type { FaceState } from './MasterFaceCanvasThree';
import styles from './Master.module.css';

export type DrawSample = { start: number; end: number; width: number; height: number };
export type DrawProbe = RefObject<((sample: DrawSample | null) => void) | null>;

interface Props {
  developmentPreview?: boolean;
  drawProbe?: DrawProbe;
  stream?: MasterAvatarAudioStream;
  live?: RefObject<LivePose | undefined>;
  showMesh?: boolean;
  corrections?: Corrections;
  speechProfile?: SpeechModel;
  mouthOverride?: MouthSetup | null;
  waitForPair?: boolean;
  label: string;
  state: FaceState;
  expression: Expression;
  onReady?: (ready: boolean) => void;
  onFailure: () => void;
}

export default function MasterHybrid({
  developmentPreview = false,
  drawProbe,
  stream,
  live,
  showMesh = false,
  corrections,
  speechProfile,
  mouthOverride,
  waitForPair = false,
  state,
  expression,
  label,
  onReady,
  onFailure,
}: Props) {
  const portraitSource = useCreatorPortrait();
  const personal = developmentPreview ? undefined : portraitSource;
  const scope = useCreatorScope();
  const visible = useCreatorVisible();
  const canvas = useRef<HTMLCanvasElement>(null);
  const attention = useRef({ state, expression, showMesh, waitForPair, visible });
  const mouth = useRef<MouthSetup | null>(null);
  useEffect(() => {
    mouth.current = null;
    if (mouthOverride === undefined && personal)
      return watchMouth(
        (setup) => {
          mouth.current = setup;
        },
        scope,
        personal.sha256,
      );
    if (mouthOverride && mouthOverride.model.reference === personal?.sha256)
      mouth.current = mouthOverride;
  }, [mouthOverride, scope, personal]);
  const profile = useRef(neutral);
  const speech = useRef<SpeechModel | undefined>(undefined);
  useEffect(() => {
    if (corrections) {
      profile.current = corrections;
      speech.current = speechProfile;
      return;
    }
    profile.current = personal?.profile ?? neutral;
    const speechKey = speechStorageKey(scope);
    function sync() {
      speech.current = readSpeechModel(scope);
    }
    sync();
    window.addEventListener('storage', sync);
    window.addEventListener(speechKey, sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(speechKey, sync);
    };
  }, [corrections, speechProfile, scope, personal]);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    attention.current = { state, expression, showMesh, waitForPair, visible };
  }, [state, expression, showMesh, waitForPair, visible]);

  useEffect(() => {
    const surface = canvas.current;
    if (!surface || (!personal && (!developmentPreview || (!live && !stream?.observePcm)))) {
      onFailure();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    surface.addEventListener('webglcontextlost', onFailure, { signal });
    let track: ReturnType<typeof createArticulationTrack> | null = null;
    const release = stream?.observePcm?.((value) => {
      track = value && createArticulationTrack(value);
    });
    let portrait: ReturnType<typeof createRestPortrait> | undefined;
    let raf = 0;
    let lastPose: LivePose | undefined;
    let lastSettings: Corrections | undefined;
    let lastWire = false;
    let lastMouth: MouthSetup | null = null;
    let previous = 0;
    let next = 0;
    const rest = [0, 0, 0, 0, 0, 0];
    const pose = [...rest];
    const animate = (now: number) => {
      if (signal.aborted || !portrait) return;
      if (
        attention.current.visible &&
        !attention.current.waitForPair &&
        !document.hidden &&
        now >= next - 1
      ) {
        const dt = Math.min((now - previous) / 1000, 0.08);
        const level = stream?.speechLevel?.() ?? 0;
        const { state, expression } = attention.current;
        const sampled = track?.(expression, speech.current);
        const target =
          sampled ??
          (state === 'speaking' && stream?.currentViseme
            ? browserPose(stream.currentViseme())
            : rest);
        for (let i = 0; i < pose.length; i++) {
          // Keep the lip seal on short M/B/P. Let the cheeks relax more slowly.
          const gain = i === 3 ? 6 : target[0] === 0 ? 65 : 26;
          const value = personal && i === 3 && !sampled && expression === 'smile' ? 0.6 : target[i];
          pose[i] += (value - pose[i]) * (1 - Math.exp(-dt * gain));
        }
        const face = live?.current;
        const driver = face && now - face.time < 300 ? face : undefined;
        // A paused Creator comparison is static. Do not keep drawing identical
        // frames or vary the jaw by the time spent seeking through the clip.
        const frozen = driver?.time === Infinity;
        if (
          !frozen ||
          driver !== lastPose ||
          mouth.current !== lastMouth ||
          profile.current !== lastSettings ||
          attention.current.showMesh !== lastWire
        ) {
          // No clocks, allocations or GPU synchronization when the probe is off.
          const report = drawProbe?.current;
          const start = report ? performance.now() : 0;
          const submitted = portrait.render(
            state,
            dt,
            false,
            driver?.lips ?? pose,
            level,
            driver,
            attention.current.showMesh,
            profile.current,
            mouth.current,
          );
          if (report) {
            report(
              submitted
                ? { start, end: performance.now(), width: surface.width, height: surface.height }
                : null,
            );
          }
          lastMouth = mouth.current;
          lastPose = driver;
          lastSettings = profile.current;
          lastWire = attention.current.showMesh;
        }
        previous = now;
        // Preserve the cadence on 75/90/144 Hz displays, skipping missed frames.
        const interval = 1000 / (live ? 60 : 30);
        next = (next && now - next < interval ? next : now) + interval;
      }
      raf = requestAnimationFrame(animate);
    };
    async function start(target: HTMLCanvasElement) {
      if (personal) {
        const bitmap = await createImageBitmap(personal.file, { imageOrientation: 'from-image' });
        try {
          signal.throwIfAborted();
          if (bitmap.width !== personal.width || bitmap.height !== personal.height)
            throw Error('Porträt und Messung stimmen nicht überein.');
          portrait = createPersonalRenderer(target, personal, bitmap);
        } catch (error) {
          bitmap.close();
          throw error;
        }
      } else if (process.env.NODE_ENV === 'development' && developmentPreview) {
        const [{ createRestPortrait }, { loadHybrid }] = await Promise.all([
          import('../avatar/flashHeadMotion'),
          import('../avatar/hybrid'),
        ]);
        signal.throwIfAborted();
        const response = await fetch('/__rust/master-preview/motion.json', { signal });
        if (!response.ok) throw Error('Bewegungsplan fehlt');
        const plan: MotionPlan = await response.json();
        const model = await loadHybrid(signal);
        try {
          signal.throwIfAborted();
          portrait = createRestPortrait(target, model.frames, plan, model);
        } catch (error) {
          model.frames.forEach((frame) => frame.close());
          model.atlas.close();
          model.fullPhoto?.close();
          throw error;
        }
      } else throw Error('Porträt fehlt');
      animate(performance.now());
      setReady(true);
      onReady?.(true);
    }
    void start(surface).catch(() => {
      if (!signal.aborted) onFailure();
    });
    return () => {
      controller.abort();
      cancelAnimationFrame(raf);
      release?.();
      portrait?.dispose();
      onReady?.(false);
    };
  }, [stream, onReady, onFailure, live, drawProbe, personal, developmentPreview]);

  return (
    <figure
      className={styles.preview}
      data-loading={!ready}
      aria-label={personal ? 'Eigenes Porträt · Live-Avatar' : 'Hybrid · Live-Avatar'}
    >
      <canvas className={styles.liveFace} width={1024} height={1024} ref={canvas} />
      <output className={styles.state}>{ready ? label : 'Avatar lädt …'}</output>
    </figure>
  );
}

// Browser speech synthesis exposes word boundaries and estimated visemes, no PCM.
function browserPose(key: string) {
  switch (key.replace(/^viseme_/, '').toLowerCase()) {
    case 'sil':
    case 'pp':
      return [0, 0, 0, 0, 0, 0];
    case 'aa':
      return [0.75, 0.03, 0.24, 0, 0.2, 0.1];
    case 'o':
    case 'u':
      return [0.45, 0.85, 0, 0, 0, 0];
    case 'i':
    case 'e':
      return [0.34, 0, 0.62, 0, 0.58, 0.35];
    case 'ff':
      return [0.12, 0, 0.52, 0, 0.34, 0.52];
    default:
      return [0.23, 0.08, 0.2, 0, 0.15, 0.1];
  }
}
