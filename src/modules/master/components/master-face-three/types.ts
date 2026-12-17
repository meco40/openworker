import type { MasterAvatarAudioStream } from '../../types';

export type FaceState = 'idle' | 'listening' | 'thinking' | 'speaking';

export type AvatarFraming = 'portrait' | 'bust';

export interface MasterFaceCanvasThreeProps {
  personaId?: string;
  motion?: { yaw: number; pitch: number; jaw: number; blink: number; smile: number };
  state: FaceState;
  amplitude?: number;
  width?: number;
  height?: number;
  outputAudioStream?: MasterAvatarAudioStream | null;
  framing?: AvatarFraming;
  active?: boolean;
}
