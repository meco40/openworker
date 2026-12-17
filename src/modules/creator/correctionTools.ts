import { controls, type Channel, type Corrections } from '../master/avatar/corrections';

export type Coupling = 'independent' | 'parallel' | 'opposite';

export function stepFor(key: Channel, coarse: boolean) {
  if (controls[key][2] === '%') return coarse ? 5 : 1;
  return coarse ? 1 : 0.1;
}

function partner(key: Channel, mode: Coupling) {
  if (mode === 'independent') return;
  if (key === 'left') return 'right';
  if (key === 'right') return 'left';
}

function round(key: Channel, value: number) {
  // Fractional differences at a stop can round to -0. Keep one neutral value.
  return Number(value.toFixed(controls[key][2] === '%' ? 0 : 1)) || 0;
}

// Both shoulders use vertical pixel offsets. Intersect their travel before
// moving either side: independently clamping the other side would drift on
// every reversal at a stop.
export function limits(profile: Corrections, key: Channel, mode: Coupling) {
  const max = controls[key][1];
  const other = partner(key, mode);
  if (!other) return { min: -max, max };
  const centre = profile[key] + (mode === 'parallel' ? -profile[other] : profile[other]);
  const travel = controls[other][1];
  return {
    min: Math.max(-max, round(key, centre - travel)),
    max: Math.min(max, round(key, centre + travel)),
  };
}

export function move(profile: Corrections, key: Channel, target: number, mode: Coupling) {
  if (!Number.isFinite(target)) return profile;
  const { min, max } = limits(profile, key, mode);
  const next = Math.min(max, Math.max(min, round(key, target)));
  if (next === profile[key]) return profile;
  const updated = { ...profile, [key]: next };
  const other = partner(key, mode);
  if (other) {
    const delta = next - profile[key];
    const value = profile[other] + (mode === 'parallel' ? delta : -delta);
    const bound = controls[other][1];
    updated[other] = Math.min(bound, Math.max(-bound, round(other, value)));
  }
  return updated;
}
