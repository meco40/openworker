import { describe, expect, it } from 'vitest';
import { getAvatarFraming } from '@/modules/master/components/master-face-three/constants';

describe('Master camera framing', () => {
  it('places the portrait closer than the bust and compensates for a narrow stage', () => {
    const bust = getAvatarFraming('bust', 1, 1.7, 1.7);
    const portrait = getAvatarFraming('portrait', 1, 1.7, 1.7);
    expect(portrait.distance).toBeLessThan(bust.distance);
    expect(portrait.targetY).toBeGreaterThan(bust.targetY);
    expect(getAvatarFraming('bust', 0.4, 1.7, 1.7).distance).toBeGreaterThan(bust.distance);
    expect(getAvatarFraming('bust', 1, 1.7, 1.7, 0.068)).toEqual(bust);
    expect(getAvatarFraming('bust', 1, 1.7, 1.7, 0.132).distance).toBeGreaterThan(bust.distance);
  });
});
