import type { AvatarFraming, FaceState } from './types';

export const ROTATION_SENSITIVITY = 0.0045;
export const ZOOM_SENSITIVITY = 0.0008;
export const MIN_PITCH = -0.18;
export const MAX_PITCH = 0.18;
export const MIN_ZOOM = 0.82;
export const MAX_ZOOM = 1.25;

export const AVATAR_MODEL_URL = '/models/master-portrait.glb';
export const AVATAR_BASE_Y = 0;
export const CAMERA_FOV = 32;

export const FRAMING_PRESETS = {
  portrait: {
    visibleHeight: 0.41,
    minimumWidth: 0.29,
    headroom: 0.065,
  },
  bust: {
    visibleHeight: 0.53,
    minimumWidth: 0.35,
    headroom: 0.075,
  },
} as const satisfies Record<
  AvatarFraming,
  {
    visibleHeight: number;
    minimumWidth: number;
    headroom: number;
  }
>;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const MOODS: Record<FaceState, string> = {
  idle: 'neutral',
  listening: 'neutral',
  thinking: 'neutral',
  speaking: 'neutral',
};

export function getMoodByState(state: FaceState): string {
  return MOODS[state];
}

export function getAvatarFraming(
  framing: AvatarFraming,
  aspect: number,
  topY: number,
  modelHeight: number,
  eyeSpacing = 0,
) {
  const preset = FRAMING_PRESETS[framing];
  const bodyScale = modelHeight / 1.7;
  // Wide stylized heads need extra space for the cheeks during a head turn.
  const scale = clamp(eyeSpacing / 0.079, bodyScale, bodyScale * 1.55);
  const visibleHeight =
    Math.max(preset.visibleHeight, preset.minimumWidth / Math.max(aspect, 0.01)) * scale;

  return {
    targetY: topY + visibleHeight * (preset.headroom - 0.5),
    distance: visibleHeight / (2 * Math.tan((CAMERA_FOV * Math.PI) / 360)),
  };
}
