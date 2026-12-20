import { useEffect, useRef, useState } from 'react';
import { expressionCode, rest, speak, type RestPose } from '../avatar/gnm';
import type { Expression } from '../avatar/speechArticulation';
import type { FaceState, MasterAvatarAudioStream } from '../types';
import styles from './Master.module.css';

interface Props {
  stream: MasterAvatarAudioStream;
  state: FaceState;
  expression: Expression;
  label: string;
  onReady?: (ready: boolean) => void;
  onFailure: () => void;
}

export default function MasterGnm({ stream, state, expression, label, onReady, onFailure }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const mood = useRef(expression);
  const role = useRef(0);
  const restart = useRef<() => void>(undefined);
  useEffect(() => {
    mood.current = expression;
    if (state === 'speaking') return;
    const next = state === 'thinking' ? 1 : state === 'listening' ? 2 : 0;
    if (next !== role.current) {
      role.current = next;
      restart.current?.();
    }
  }, [state, expression]);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'preparing'>('loading');
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d', { alpha: false });
    if (!ctx || !stream.drivePcm) {
      onFailure();
      return;
    }
    let idle: AbortController | undefined;
    let turn: AbortSignal | undefined;
    let disposed = false;
    let resting: RestPose = { state: 0, index: 0 };
    let ready = false;
    const cache: Blob[][] = [[], [], []];
    const visible = () => {
      if (!ready) {
        ready = true;
        onReady?.(true);
        setPhase('ready');
      }
    };
    const resume = () => {
      idle?.abort();
      if (document.hidden || turn || disposed) return;
      const controller = new AbortController();
      idle = controller;
      const target = role.current;
      void rest(
        ctx,
        cache[target],
        controller.signal,
        (index) => {
          resting = { state: target, index };
          visible();
        },
        resting,
        target,
      ).catch(() => {
        if (!controller.signal.aborted && !disposed) onFailure();
      });
    };
    restart.current = resume;
    const release = stream.drivePcm(async (pcm, audio, signal, marks, text) => {
      idle?.abort();
      turn = signal;
      setPhase('preparing');
      try {
        const control = resting.state + 3 * expressionCode(mood.current, text ?? '');
        await speak(
          ctx,
          pcm,
          marks ?? [],
          audio,
          signal,
          resting.index,
          () => {
            visible();
            setPhase('ready');
          },
          control,
        );
      } catch (error) {
        if (!signal.aborted && !disposed) onFailure();
        throw error;
      } finally {
        if (!disposed && turn === signal) {
          turn = undefined;
          resting = { state: 0, index: 0 };
          setPhase('ready');
          resume();
        }
      }
    });
    document.addEventListener('visibilitychange', resume);
    const timer = setTimeout(resume, 50);
    return () => {
      disposed = true;
      restart.current = undefined;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
      idle?.abort();
      release();
      cache.length = 0;
      onReady?.(false);
    };
  }, [stream, onReady, onFailure]);

  return (
    <figure className={styles.preview} data-loading={phase === 'loading'} aria-label="Nicole · GNM">
      <canvas
        className={styles.liveFace}
        data-framing="gnm"
        width={720}
        height={1280}
        ref={canvas}
      />
      <output className={styles.state}>
        {phase === 'loading'
          ? 'Nicole lädt …'
          : phase === 'preparing'
            ? 'Antwort wird vorbereitet …'
            : label}
      </output>
    </figure>
  );
}
