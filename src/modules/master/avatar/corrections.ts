export const controls = {
  yaw: ['Drehen', 12, '°'],
  pitch: ['Nicken', 9, '°'],
  roll: ['Neigen', 12, '°'],
  gazeX: ['Blick horizontal', 8, 'px'],
  gazeY: ['Blick vertikal', 4, 'px'],
  lids: ['Lidschluss', 75, '%'],
  jaw: ['Kiefer', 65, '%'],
  smile: ['Lächeln', 90, '%'],
  left: ['Schulter links', 32, 'px'],
  right: ['Schulter rechts', 32, 'px'],
  chest: ['Brust', 25, 'px'],
  hair: ['Haare', 25, 'px'],
} as const;
export type Channel = keyof typeof controls;
export type Corrections = Record<Channel, number>;
export const channels = Object.keys(controls) as Channel[];
export function normalize(data: unknown): Corrections {
  const result = {} as Corrections;
  for (const key of channels) {
    const max = controls[key][1];
    const value = (data as Partial<Corrections> | null)?.[key];
    result[key] =
      typeof value === 'number' && Number.isFinite(value)
        ? Math.max(-max, Math.min(max, value))
        : 0;
  }
  return result;
}
export const neutral = normalize(null);
