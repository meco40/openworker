import { useEffect, useRef, useState } from 'react';
import { batch, speak, type Expression } from '../avatar/flashHead';
import { createRestPortrait } from '../avatar/flashHeadMotion';
import type { MotionPlan } from '../avatar/lamMotion';
import type { MasterAvatarAudioStream } from '../types';
import type { FaceState } from './MasterFaceCanvasThree';
import styles from './Master.module.css';

interface Props {
  stream: MasterAvatarAudioStream;
  label: string;
  state: FaceState;
  expression: Expression;
  onReady?: (ready: boolean) => void;
  onFailure: () => void;
}

export default function MasterFlashHead({
  stream,
  label,
  state,
  expression,
  onReady,
  onFailure,
}: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const mode = useRef(expression);
  const attention = useRef(state);
  useEffect(() => {
    mode.current = expression;
    attention.current = state;
  }, [expression, state]);
  const [phase, setPhase] = useState<'loading' | 'idle' | 'preparing' | 'speaking'>('loading');
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d', { alpha: false });
    if (!ctx || !stream.drivePcm) {
      onFailure();
      return;
    }
    let disposed = false;
    let turn: AbortSignal | undefined;
    let loading: AbortController | undefined;
    let portrait: ReturnType<typeof createRestPortrait> | undefined;
    let raf = 0;
    let previous = 0;
    let playback: 'waiting' | 'buffering' | 'speaking' = 'waiting';
    const animate = (now: number) => {
      if (!portrait || disposed || document.hidden || playback === 'speaking') return;
      if (!previous || now - previous >= 1000 / 30 - 1) {
        const dt = previous ? Math.min((now - previous) / 1000, 0.08) : 0;
        portrait.render(attention.current, dt, playback === 'buffering');
        previous = now;
      }
      raf = requestAnimationFrame(animate);
    };
    const rest = async () => {
      cancelAnimationFrame(raf);
      if (disposed || document.hidden || loading || playback === 'speaking') return;
      if (!portrait) {
        if (turn) return;
        const controller = new AbortController();
        const { signal } = controller;
        loading = controller;
        try {
          const response = await fetch('/__rust/master-preview/motion.json', { signal });
          if (!response.ok) throw Error('Bewegungsplan fehlt');
          const plan: MotionPlan = await response.json();
          const token = crypto.getRandomValues(new Uint8Array(16));
          const frames = await batch(token, true, new Int16Array(0), signal);
          portrait = createRestPortrait(ctx, frames, plan);
          setPhase('idle');
          onReady?.(true);
        } catch {
          if (!signal.aborted && !disposed) onFailure();
          return;
        } finally {
          if (loading === controller) loading = undefined;
        }
      }
      previous = 0;
      animate(performance.now());
    };
    const release = stream.drivePcm(async (pcm, audio, signal, text) => {
      turn = signal;
      loading?.abort();
      loading = undefined;
      setPhase('preparing');
      try {
        await speak(
          ctx,
          pcm,
          audio,
          signal,
          () => {
            // Keep breathing through a cold worker start. Only settle once
            // the first audio buffer is actually scheduled.
            playback = 'buffering';
            setPhase('speaking');
            onReady?.(true);
          },
          mode.current,
          text,
          () => {
            playback = 'speaking';
            cancelAnimationFrame(raf);
          },
        );
      } catch (cause) {
        if (!signal.aborted && !disposed) onFailure();
        throw cause;
      } finally {
        if (!disposed && turn === signal) {
          turn = undefined;
          playback = 'waiting';
          setPhase('idle');
          void rest();
        }
      }
    });
    const visibility = () => {
      if (document.hidden) cancelAnimationFrame(raf);
      else void rest();
    };
    document.addEventListener('visibilitychange', visibility);
    const timer = setTimeout(() => void rest(), 50);
    return () => {
      disposed = true;
      clearTimeout(timer);
      loading?.abort();
      cancelAnimationFrame(raf);
      portrait?.dispose();
      release();
      document.removeEventListener('visibilitychange', visibility);
      onReady?.(false);
    };
  }, [stream, onReady, onFailure]);

  return (
    <figure
      className={styles.preview}
      data-loading={phase === 'loading'}
      aria-label="FlashHead · Live-Avatar"
    >
      <canvas className={styles.liveFace} width={512} height={512} ref={canvas} />
      <output className={styles.state}>
        {phase === 'loading'
          ? 'Avatar lädt …'
          : phase === 'preparing'
            ? 'Antwort wird vorbereitet …'
            : label}
      </output>
    </figure>
  );
}
