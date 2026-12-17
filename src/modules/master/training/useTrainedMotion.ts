import { useEffect, useRef, useState } from 'react';
import { trainingRequest } from './api';
import { interpolate, selectMotion, type Motion, type TrainingState } from './model';
import type { FaceState } from '../components/master-face-three/types';

export function useTrainedMotion(personaId: string | undefined, active: boolean, state: FaceState) {
  const [data, setData] = useState<{ persona: string; profile: TrainingState }>();
  const [motion, setMotion] = useState<Motion>();
  const previous = useRef(state);
  useEffect(() => {
    if (!active || !personaId) return;
    const controller = new AbortController();
    void trainingRequest(personaId, controller.signal)
      .then((profile) => {
        if (!controller.signal.aborted) setData({ persona: personaId, profile });
      })
      .catch(() => {
        if (!controller.signal.aborted) setData(undefined);
      });
    return () => controller.abort();
  }, [active, personaId]);
  useEffect(() => {
    if (!active || !data || data.persona !== personaId) return;
    const scene =
      state === 'listening'
        ? 'listen'
        : state === 'speaking'
          ? 'speak'
          : previous.current === 'speaking'
            ? 'interrupt'
            : 'pause';
    previous.current = state;
    const frames = selectMotion(data.profile, scene);
    if (!frames?.length) return;
    const start = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const pose = interpolate(frames, Math.max(0, now - start));
      setMotion(pose);
      if (pose) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      setMotion(undefined);
    };
  }, [active, data, personaId, state]);
  return motion;
}
