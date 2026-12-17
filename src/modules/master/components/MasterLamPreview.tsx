import { useEffect, useRef, useState } from 'react';
import type { MasterAvatarAudioStream, PcmPlayback } from '../types';
import type { FaceState } from './MasterFaceCanvasThree';
import { bustCrop, mountBust, type LamViewer } from '../avatar/lamBust';
import { createPerformance, type MotionPlan } from '../avatar/lamMotion';
import { sampleSmile } from '../avatar/lamSmile';
import { createLamSpeech, type LipFrame } from '../voice/lamSpeech';
import { createPcmOutput } from '../voice/pcm/output';
import { windowsSpeech } from '../voice/windowsSpeech';
import styles from './Master.module.css';

interface AvatarZ {
  createFrame(): LipFrame;
  VISEME_INDEX: Record<string, number>;
  SplatRenderer: new (options: {
    finish: boolean;
    backgroundColor: string;
    bust: { height: number; centerY: number };
  }) => {
    renderer?: {
      _canvas: HTMLCanvasElement | null;
      viewer?: LamViewer;
    };
    mount(canvas: HTMLCanvasElement): void;
    setAvatar(url: string): Promise<void>;
    setState(state: FaceState): void;
    weights: Record<string, number>;
    life: { level: number; neckPose: ReturnType<typeof createPerformance>['neckPose'] };
    frame(frame: LipFrame, dt: number): void;
    dispose(): void;
  };
}

const root = '/__rust/master-preview';
async function loadBody() {
  const [atlas, motion] = await Promise.all([
    fetch(`${root}/bust.rgba`),
    fetch(`${root}/motion.json`),
  ]);
  if (!atlas.ok || !motion.ok) throw new Error('Missing local body or motion plan');
  return Promise.all([atlas.arrayBuffer(), motion.json() as Promise<MotionPlan>]);
}
// AvatarZ owns a singleton. Finish any pending load and its cleanup before remounting.
let loading = Promise.resolve();

export default function MasterLamPreview({
  state,
  label,
  stream,
  onReady,
  onFailure,
}: {
  state: FaceState;
  label: string;
  stream?: MasterAvatarAudioStream | null;
  onReady?: (ready: boolean) => void;
  onFailure: (failed: boolean) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const inputs = useRef({ state, stream });
  const [player] = useState(createPcmOutput);
  const [sample, setSample] = useState<'de' | 'en' | null>(null);
  const [visible, setVisible] = useState(false);
  const [scan, setScan] = useState(false);
  const smileStart = useRef<number | null>(null);
  useEffect(() => {
    if (!visible) return;
    onReady?.(true);
    return () => onReady?.(false);
  }, [visible, onReady]);
  const [driver, setDriver] = useState('');
  const [error, setError] = useState(false);
  const turn = useRef<{ controller?: AbortController }>({});
  const lips = useRef<ReturnType<typeof createLamSpeech> | null>(null);
  if (state !== 'idle' && sample) setSample(null);
  const demo = sample && state === 'idle';
  const source = demo ? player.stream : stream;
  function stop() {
    turn.current.controller?.abort();
    player.cancel();
    setSample(null);
  }
  async function play(lang: 'de' | 'en') {
    smileStart.current = null;
    stop();
    setError(false);
    const controller = new AbortController();
    turn.current.controller = controller;
    const text =
      lang === 'de'
        ? 'Bitte bring mir morgen Brot. Über sieben Brücken. Fünf flinke Füchse. Schöne Grüße aus München. Heute um neun Uhr.'
        : 'Please bring my blue bag. Five fresh flowers. Would you open the window? She chose the green shoes. Meet me at nine.';
    setSample(lang);
    const fail = () => {
      if (!controller.signal.aborted) {
        stop();
        setError(true);
      }
    };
    try {
      const [, { pcm, marks }] = await Promise.all([
        player.prepare(lang),
        windowsSpeech(lang, text, controller.signal),
      ]);
      if (controller.signal.aborted) return;
      player.play(lang, pcm, stop, fail, marks);
    } catch {
      fail();
    }
  }
  useEffect(() => {
    const pending = turn.current;
    return () => {
      pending.controller?.abort();
      player.cancel();
    };
  }, [state, player]);
  useEffect(() => {
    inputs.current = { state: demo ? 'speaking' : state, stream: source };
  }, [state, source, demo]);
  useEffect(() => {
    const observe = (value: PcmPlayback | null) => lips.current?.setPlayback(value);
    const releaseDemo = player.stream.observePcm?.(observe);
    const releaseStream = stream?.observePcm?.(observe);
    return () => {
      releaseDemo?.();
      releaseStream?.();
      lips.current?.setPlayback(null);
    };
  }, [player, stream]);

  useEffect(() => {
    let stopped = false;
    let animation = 0;
    let renderer: InstanceType<AvatarZ['SplatRenderer']> | undefined;
    let bust: ReturnType<typeof mountBust> | undefined;
    const release = () => {
      cancelAnimationFrame(animation);
      lips.current?.dispose();
      lips.current = null;
      bust?.dispose();
      bust = undefined;
      // In the pinned AvatarZ build both wrappers remove the same canvas.
      // Leave removal to the inner viewer, which also owns the WebGL context.
      const splat = renderer?.renderer;
      const request = splat?.viewer?.requestFrameId;
      if (request !== undefined) cancelAnimationFrame(request);
      if (splat && splat._canvas === splat.viewer?.renderer?.domElement) {
        splat._canvas = null;
      }
      renderer?.dispose();
      renderer = undefined;
    };
    const fail = () => {
      release();
      if (!stopped) onFailure(true);
    };
    loading = loading
      .then(async () => {
        if (stopped) return;
        const api: AvatarZ = await import(
          /* turbopackIgnore: true */ /* webpackIgnore: true */ /* @vite-ignore */ `${root}/avatarz.js`
        );
        if (stopped || !canvas.current) return;
        const avatar = new api.SplatRenderer({
          finish: false,
          backgroundColor: '0x858789',
          bust: bustCrop,
        });
        renderer = avatar;
        avatar.mount(canvas.current);
        const [material, plan] = await loadBody();
        if (stopped) return release();
        await avatar.setAvatar(`${root}/Master.zip`);
        if (stopped) return release();
        if (!avatar.renderer?.viewer) throw new Error('Missing LAM viewer');
        const useScan = new URLSearchParams(window.location.search).get('scan') === '1';
        bust = mountBust(avatar.renderer.viewer, material, useScan);
        setScan(useScan);
        let restoreSmile: (() => void) | undefined;
        const movement = createPerformance(plan);
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
        // Keep AvatarZ's calibrated mouth only. One owner per joint and expression.
        avatar.life.level = 0;
        avatar.life.neckPose = movement.neckPose;
        const speech = createLamSpeech(root, api.VISEME_INDEX, setDriver);
        lips.current = speech;
        speech.warm();
        const frame = api.createFrame();
        // AvatarZ fades in the head separately from the torso. Reveal both together.
        const faceReady = avatar.renderer.viewer.splatMesh.material.uniforms.fadeInComplete;
        if (!faceReady) throw new Error('Missing LAM face readiness signal');
        let revealed = false;
        let previous = performance.now();
        let lastState: FaceState | undefined;
        function draw(t: number) {
          if (stopped) return;
          try {
            const current = inputs.current;
            restoreSmile?.();
            restoreSmile = undefined;
            if (current.state !== 'idle') smileStart.current = null;
            if (!revealed && faceReady.value === 1) {
              revealed = true;
              setVisible(true);
            }
            const dt = Math.max(0, Math.min(0.08, (t - previous) / 1000));
            if (current.state !== lastState) {
              lastState = current.state;
              avatar.setState(lastState);
            }
            frame.t = t;
            frame.speaking = current.state === 'speaking';
            const audio = frame.speaking ? current.stream : null;
            const cue = audio?.currentViseme?.().replace(/^viseme_/, '');
            frame.energy = audio?.speechLevel?.() ?? (cue && cue !== 'sil' ? 0.5 : 0);
            const key = cue ?? (frame.energy > 0.02 ? 'aa' : 'sil');
            frame.visemes.fill(0);
            frame.visemes[api.VISEME_INDEX[key] ?? 0] = 1;
            frame.jawOpen = key === 'sil' || key === 'PP' ? 0 : frame.energy;
            speech.apply(frame, dt);
            // Integrate the 40 rad/s lip spring at a stable step even at 30 Hz.
            const steps = Math.max(1, Math.ceil(dt * 90));
            for (let i = 0; i < steps; i++) avatar.frame(frame, dt / steps);
            movement.step(current.state, frame.energy, dt, reduced.matches, avatar.weights);
            speech.contact(avatar.weights);
            const smile =
              smileStart.current === null
                ? null
                : sampleSmile(Math.max(0, t - smileStart.current), avatar.weights);
            if (!smile) smileStart.current = null;
            restoreSmile = smile?.restore;
            bust?.move(
              movement.pose.breath,
              movement.pose.shoulders,
              smile?.drive ?? avatar.weights,
            );
            previous = t;
            animation = requestAnimationFrame(draw);
          } catch {
            fail();
          }
        }
        animation = requestAnimationFrame(draw);
      })
      .catch(fail);
    return () => {
      stopped = true;
      if (animation) release();
    };
  }, [onFailure]);

  return (
    <figure aria-label="LAM 3D Vorschau" className={styles.preview} data-loading={!visible}>
      <div className={styles.portrait}>
        <canvas ref={canvas} />
      </div>
      <output className={styles.state}>
        {!visible ? 'Avatar lädt …' : demo ? 'Sprachprobe' : label}
      </output>
      {state === 'idle' && (
        <div className={styles.samples}>
          {scan && !sample && (
            <button
              type="button"
              disabled={!visible}
              onClick={() => {
                smileStart.current = performance.now();
              }}
            >
              Lächeln
            </button>
          )}
          {sample ? (
            <button type="button" onClick={stop}>
              Stopp · {sample.toUpperCase()}
            </button>
          ) : (
            (['de', 'en'] as const).map((lang) => (
              <button
                type="button"
                key={lang}
                aria-label={lang === 'de' ? 'Deutsche Sprachprobe' : 'Englische Sprachprobe'}
                title={driver || 'Sprachmodell lädt'}
                disabled={!driver}
                onClick={() => void play(lang)}
              >
                <svg
                  width="10"
                  height="10"
                  viewBox="0 0 10 10"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M1 0L10 5 1 10Z" />
                </svg>
                {lang.toUpperCase()}
              </button>
            ))
          )}
          {error && <span role="alert">Ton fehlt</span>}
        </div>
      )}
    </figure>
  );
}
