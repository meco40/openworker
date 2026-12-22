import { useEffect, useRef, useState } from 'react';
import {
  expressionCode,
  GnmConflictError,
  rest,
  speak,
  speechControl,
  type RestPose,
} from '../avatar/gnm';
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

function idleRole(state: FaceState, expression: Expression): number {
  if (state === 'thinking') return 1;
  if (state === 'listening') return 2;
  switch (expression) {
    case 'thoughtful':
      return 1;
    case 'smile':
      return 3;
    case 'amazed':
      return 4;
    case 'empathetic':
      return 5;
    case 'playful':
      return 6;
    default:
      return 0;
  }
}

export default function MasterGnm({ stream, state, expression, label, onReady, onFailure }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const mood = useRef(expression);
  const speakingRef = useRef(state === 'speaking');
  const role = useRef(idleRole(state, expression));
  const restart = useRef<() => void>(undefined);
  useEffect(() => {
    mood.current = expression;
    const wasSpeaking = speakingRef.current;
    speakingRef.current = state === 'speaking';
    if (state === 'speaking') return;
    const next = idleRole(state, expression);
    if (next !== role.current || wasSpeaking) {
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
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let turn: AbortSignal | undefined;
    let disposed = false;
    let resting: RestPose = { state: 0, index: 0 };
    let ready = false;
    const cache: Blob[][] = Array.from({ length: 7 }, () => []);
    const visible = () => {
      if (!ready) {
        ready = true;
        onReady?.(true);
        setPhase('ready');
      }
    };
    const resume = () => {
      clearTimeout(idleTimer);
      idleTimer = undefined;
      idle?.abort();
      if (document.hidden || turn || disposed || speakingRef.current) return;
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
      ).catch((error) => {
        if (controller.signal.aborted || disposed) return;
        // Another request or tab briefly took ownership of the single GPU worker — retry cleanly.
        if (error instanceof GnmConflictError) {
          idleTimer = setTimeout(resume, 450);
          return;
        }
        onFailure();
      });
    };
    restart.current = resume;
    const release = stream.drivePcm(async (pcm, audio, signal, marks, text) => {
      const chained = idleTimer !== undefined;
      clearTimeout(idleTimer);
      idleTimer = undefined;
      idle?.abort();
      turn = signal;
      if (!chained) setPhase('preparing');
      try {
        const control = speechControl(resting.state, expressionCode(mood.current, text ?? ''));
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
          // Wait until speaking ends (or a short grace window) so chained streaming
          // sentences never race with idle frames on the single GPU worker.
          if (!speakingRef.current) idleTimer = setTimeout(resume, 180);
        }
      }
    });
    document.addEventListener('visibilitychange', resume);
    const timer = setTimeout(resume, 50);
    return () => {
      disposed = true;
      restart.current = undefined;
      clearTimeout(timer);
      clearTimeout(idleTimer);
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
