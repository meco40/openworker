import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { observeVideoMesh, type VideoMesh } from './videoTracking';

const idle: VideoMesh = { status: 'idle' };

export function useVideoMesh(
  video: RefObject<HTMLVideoElement | null>,
  enabled: boolean,
  source: string,
  strictSingleFace = false,
): VideoMesh & { reacquire: () => void } {
  // New identity for each source and each re-enable, before render. An old
  // result cannot leak into a new overlay even before its observer starts.
  const session = useMemo(
    () => (enabled ? { source, strictSingleFace } : null),
    [enabled, source, strictSingleFace],
  );
  const controls = useRef<ReturnType<typeof observeVideoMesh>>(undefined);
  const reacquire = useCallback(() => controls.current?.reacquire(), []);
  const [result, setResult] = useState<{
    session: NonNullable<typeof session>;
    value: VideoMesh;
  }>();
  useLayoutEffect(() => {
    if (!session || !video.current) return;
    const observer = observeVideoMesh(
      video.current,
      (value) => setResult({ session, value }),
      undefined,
      session.strictSingleFace,
    );
    controls.current = observer;
    return () => {
      controls.current = undefined;
      observer?.close();
    };
  }, [video, session]);
  return { ...(session && result?.session === session ? result.value : idle), reacquire };
}
