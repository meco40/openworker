import { mapCameraMotion } from './cameraMotion';
import { surfaceTracker } from './surface';
import { clipBoundaryProbe, clipGapMs } from './clipBoundaries';
const root = '/vendor/master-tracking';

export type TrackingOptions = {
  accelerated: boolean;
  compensate: boolean;
  withAudio: boolean;
  detailed?: boolean;
  wholeBody?: boolean;
  clip?: 'indexed' | 'displayed';
  strictSingleFace?: boolean;
  expectedStepMs?: number;
};

type Landmark = import('@mediapipe/tasks-vision').NormalizedLandmark;
export type Detection = {
  body: Landmark[] | undefined;
  outline: number[][];
  motion: ReturnType<typeof mapCameraMotion>;
  points: Landmark[] | undefined;
  detail:
    | {
        matrix: number[];
        surface: ReturnType<ReturnType<typeof surfaceTracker>>;
        scores: Record<string, number>;
      }
    | undefined;
  cut?: boolean;
  faceCount?: number;
};

export async function localTracker(options: TrackingOptions, signal?: AbortSignal) {
  const {
    FilesetResolver,
    FaceLandmarker,
    PoseLandmarker,
  }: typeof import('@mediapipe/tasks-vision') = await import(
    /* turbopackIgnore: true */ /* webpackIgnore: true */ /* @vite-ignore */ `${root}/vision-local.mjs`
  );

  signal?.throwIfAborted();

  const vision = await FilesetResolver.forVisionTasks(`${root}/wasm`);

  signal?.throwIfAborted();

  const faceOnly = options.clip === 'displayed';
  const faceModel = await FaceLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: `${root}/face_landmarker.task`,
      delegate: options.accelerated ? 'GPU' : 'CPU',
    },
    runningMode: 'VIDEO',
    // MediaPipe's native landmark smoothing is only available for numFaces=1.
    // Extra detection is opt-in and limited to the source preview.
    numFaces: faceOnly && options.strictSingleFace ? 2 : 1,
    outputFaceBlendshapes: !faceOnly,
    outputFacialTransformationMatrixes: !faceOnly,
    minFaceDetectionConfidence: 0.6,
    minFacePresenceConfidence: 0.6,
    minTrackingConfidence: 0.6,
  });

  let poseModel: import('@mediapipe/tasks-vision').PoseLandmarker | undefined;
  try {
    signal?.throwIfAborted();
    if (!faceOnly && (options.compensate || options.detailed || options.wholeBody))
      poseModel = await PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: `${root}/pose_landmarker_lite.task`,
          delegate: options.accelerated ? 'GPU' : 'CPU',
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        outputSegmentationMasks: Boolean(options.wholeBody),
        minPoseDetectionConfidence: 0.6,
        minPosePresenceConfidence: 0.6,
        minTrackingConfidence: 0.6,
      });

    signal?.throwIfAborted();
  } catch (error) {
    close();
    throw error;
  }

  function close() {
    try {
      faceModel.close();
    } finally {
      poseModel?.close();
    }
  }

  let track = surfaceTracker();
  let pose: import('@mediapipe/tasks-vision').PoseLandmarkerResult | undefined;
  let bodyTime = -Infinity;
  function detect(
    image: HTMLVideoElement | ImageBitmap,
    time: number,
    mediaTime = time,
  ): Detection {
    const face = faceModel.detectForVideo(image, time);
    if (faceOnly) {
      const faceCount = face.faceLandmarks.length;
      return {
        faceCount,
        points: faceCount === 1 ? face.faceLandmarks[0] : undefined,
        body: undefined,
        outline: [],
        detail: undefined,
        motion: undefined,
      };
    }
    if (options.compensate || options.wholeBody || time - bodyTime >= 90) {
      pose = poseModel?.detectForVideo(image, time);
      bodyTime = time;
    }
    const mask = pose?.segmentationMasks?.[0];
    const outline: number[][] = [];
    if (mask) {
      try {
        const { width, height } = mask;
        const values = mask.getAsFloat32Array();
        for (let y = 0; y < height; y += Math.ceil(height / 120)) {
          let left = 0,
            right = width - 1;
          while (left < width && values[y * width + left] < 0.6) left++;
          while (right > left && values[y * width + right] < 0.6) right--;
          if (left < right) outline.push([left / width, y / height, right / width]);
        }
      } finally {
        mask.close();
      }
    }
    const surface =
      options.detailed && (!options.wholeBody || mediaTime > 0)
        ? track(image, mediaTime, face.faceLandmarks[0], pose?.landmarks[0])
        : undefined;
    const matrix = face.facialTransformationMatrixes[0]?.data;
    const scores = face.faceBlendshapes[0]?.categories;
    return {
      body: options.wholeBody ? pose?.landmarks[0] : undefined,
      outline,
      motion: mapCameraMotion(face, pose, options.compensate),
      points: options.withAudio || options.detailed ? face.faceLandmarks[0] : undefined,
      detail:
        options.detailed && matrix && scores
          ? {
              matrix: Array.from(matrix),
              surface,
              scores: Object.fromEntries(
                scores.map(({ categoryName, score }) => [categoryName, score]),
              ),
            }
          : undefined,
    };
  }

  if (!options.clip) return { close, detect };
  const sceneJump = clipBoundaryProbe();
  const maxGap = clipGapMs(options.expectedStepMs);
  let lastTime: number | undefined;
  let detectorTime = -1;
  let hadFace = false;
  let lostFace = false;
  // MediaPipe's VIDEO graph retains ROI and smoothing state. Reconfigure it
  // once at the discontinuity using the already-loaded model, without a new
  // asset request. The graph timestamps stay monotonic even across source seeks.
  async function detectClip(image: HTMLVideoElement | ImageBitmap, time: number, reset: boolean) {
    const compared = time > 0;
    const cut = compared && sceneJump(image);
    const jump = lastTime !== undefined && (time <= lastTime || time - lastTime > maxGap);
    if (lastTime !== undefined && (reset || cut || jump || lostFace)) {
      await faceModel.setOptions({ runningMode: 'VIDEO' });
      await poseModel?.setOptions({ runningMode: 'VIDEO' });
      signal?.throwIfAborted();
      track = surfaceTracker();
      pose = undefined;
      bodyTime = -Infinity;
    }
    detectorTime = Math.max(detectorTime + 1, time);
    const value = detect(image, detectorTime, time);
    if (compared) lastTime = time;
    const found = (value.faceCount ?? 0) > 0 || value.points?.length === 478;
    lostFace = !found && hadFace;
    hadFace = found;
    return { ...value, ...(cut && { cut: true }) };
  }
  return { close, detect, detectClip };
}
