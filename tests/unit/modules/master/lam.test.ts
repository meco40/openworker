import { it, expect, vi, afterEach } from 'vitest';
import { createPerformance, type MotionPlan } from '@/modules/master/avatar/lamMotion';
import { audio16, channels, interpolateMouth } from '@/modules/master/voice/lamTimeline';
import { createLamSpeech, type LipFrame } from '@/modules/master/voice/lamSpeech';
import { articulation, decodeWindowsSpeech } from '@/modules/master/voice/windowsSpeech';

it('uses the 24 kHz voice clock for closures, rounding and labiodentals', () => {
  const buffer = new ArrayBuffer(16 + 48000);
  const words = new Uint32Array(buffer, 0, 4);
  words.set([3, 2400, 1680, 21]);
  const { pcm, marks } = decodeWindowsSpeech(buffer);
  expect(pcm.length).toBe(24000);
  const w: Record<string, number> = {
    jawOpen: 0.3,
    mouthPucker: 0.3,
    mouthUpperUpLeft: 0.2,
    mouthLowerDownLeft: 0.2,
    mouthUpperUpRight: 0.2,
    mouthLowerDownRight: 0.2,
  };
  articulation(marks, 3000, w);
  expect(w.jawOpen).toBe(0);
  // With the jaw at zero, pressing harder folds the lip texture inwards.
  expect(w.mouthClose).toBeGreaterThan(0);
  expect(w.mouthClose).toBeLessThanOrEqual(0.1);
  expect(w.mouthPressLeft).toBe(w.mouthPressRight);
  expect(w.mouthLowerDownLeft + w.mouthUpperUpRight).toBe(0);
  expect(w.mouthPucker).toBe(0);
  marks[0].id = 18;
  articulation(marks, 3000, w);
  expect(w.mouthRollLower).toBeGreaterThan(0.2);
  marks[0].id = 7;
  articulation(marks, 3000, w);
  expect(w.mouthPucker).toBeGreaterThan(0.2);
  words[3] = 22;
  expect(() => decodeWindowsSpeech(buffer)).toThrow('Ungültige Lautzeit');
  words[0] = 200000;
  expect(() => decodeWindowsSpeech(buffer)).toThrow('Ungültige lokale Sprachdaten');
});

afterEach(() => vi.unstubAllGlobals());

it('orders late SAPI events and preserves the two components of a timed diphthong', () => {
  const data = new ArrayBuffer(52 + 24000);
  new Uint32Array(data, 0, 13).set([
    12, 6000, 1200, 19, 2400, 1200, 2, 2400, 1200, 6, 4800, 1200, 21,
  ]);
  const { marks } = decodeWindowsSpeech(data);
  expect(marks.map((m) => m.id)).toEqual([2, 6, 21, 19]);
  expect(marks.map((m) => m.sample)).toEqual([2400, 3600, 4800, 6000]);
  const w: Record<string, number> = { jawOpen: 0.35, mouthSmileLeft: 0.3 };
  articulation(marks, 5300, w);
  expect(w.jawOpen).toBe(0);
  expect(w.mouthSmileLeft).toBe(0);
  expect(Object.values(w).every(Number.isFinite)).toBe(true);
});

function afterBilabial(next: number, ms: number) {
  const weights: Record<string, number> = {
    jawOpen: 0.28,
    mouthStretchLeft: 0.3,
    mouthPucker: 0.22,
    eyeBlinkLeft: 0.4,
  };
  articulation(
    [
      { id: 21, sample: 2400, length: 1440 },
      { id: next, sample: 3840, length: 1200 },
    ],
    ms * 24,
    weights,
  );
  return weights;
}

it('releases a bilabial into the following short vowel without losing contact', () => {
  expect(afterBilabial(7, 130).mouthPucker).toBe(0);
  expect(afterBilabial(7, 130).mouthStretchLeft).toBe(0);
  expect(afterBilabial(7, 175).jawOpen).toBeGreaterThan(afterBilabial(19, 175).jawOpen);
  expect(afterBilabial(7, 185).mouthPucker).toBeGreaterThan(afterBilabial(6, 185).mouthPucker);
  expect(afterBilabial(6, 185).mouthStretchLeft).toBeGreaterThan(
    afterBilabial(7, 185).mouthStretchLeft,
  );
  expect(afterBilabial(6, 185).eyeBlinkLeft).toBe(0.4);
});

it('releases the long bilabial into I progressively even if the neural jaw is already wide', () => {
  const marks = [
    { id: 21, sample: 0, length: 115 * 24 },
    { id: 6, sample: 115 * 24, length: 95 * 24 },
    { id: 1, sample: 210 * 24, length: 125 * 24 },
  ];
  const jawAt = (ms: number) => {
    const w = { jawOpen: 0.45 };
    articulation(marks, ms * 24, w, 1);
    return w.jawOpen;
  };
  expect(jawAt(58)).toBe(0);
  expect(jawAt(124)).toBeGreaterThan(jawAt(91));
  expect(jawAt(124) - jawAt(91)).toBeLessThan(0.14);
  expect(jawAt(170)).toBeGreaterThan(jawAt(124));
  expect(jawAt(170)).toBeLessThan(jawAt(270));
});

it('keeps the short B between vowels in Über closed across 30 Hz sampling phases', () => {
  const marks = [
    { id: 4, sample: 2675 * 24, length: 95 * 24 },
    { id: 21, sample: 2770 * 24, length: 60 * 24 },
    { id: 4, sample: 2830 * 24, length: 75 * 24 },
  ];
  for (let offset = 0; offset < 800; offset += 8) {
    // Sample one frame on either side of the centre at the 24 kHz PCM clock.
    const closed = [-800, 0].some((shift) => {
      const weights = {
        jawOpen: 0.45,
        mouthSmileLeft: 0.25,
        mouthLowerDownLeft: 0.14,
        mouthPucker: 0.25,
      };
      articulation(marks, 2800 * 24 + offset + shift, weights, 1);
      return (
        weights.jawOpen === 0 &&
        weights.mouthSmileLeft === 0 &&
        weights.mouthLowerDownLeft === 0 &&
        weights.mouthPucker === 0
      );
    });
    expect(closed).toBe(true);
  }
});

it('follows vowel energy, limits extreme openings and leaves unmarked speech alone', () => {
  const marks = [{ id: 2, sample: 2400, length: 2400 }];
  const quiet = { jawOpen: 0.1 },
    loud = { jawOpen: 0.1 },
    peak = { jawOpen: 0.55 };
  articulation(marks, 3600, quiet, 0.12);
  articulation(marks, 3600, loud, 0.92);
  articulation(marks, 3600, peak, 1);
  expect(loud.jawOpen).toBeGreaterThan(quiet.jawOpen);
  expect(peak.jawOpen).toBeGreaterThan(loud.jawOpen);
  expect(peak.jawOpen).toBeLessThan(0.36);
  const raw = { jawOpen: 0.5 };
  articulation([], 3600, raw, 1);
  expect(raw).toEqual({ jawOpen: 0.5 });
});

it('does not retime coincident vowels across an unknown gap or a consonant', () => {
  const data = new ArrayBuffer(52 + 24000);
  new Uint32Array(data, 0, 13).set([12, 2400, 600, 2, 2400, 600, 6, 4800, 1200, 21, 4800, 1200, 7]);
  expect(decodeWindowsSpeech(data).marks.map((m) => m.sample)).toEqual([2400, 2400, 4800, 4800]);
});

function phoneme(id: number, ms: number) {
  const weights: Record<string, number> = { jawOpen: 0.1, eyeBlinkLeft: 0.5 };
  articulation([{ id, sample: 0, length: 4800 }], ms * 24, weights, 0.7);
  return weights;
}

it('rounds AW late, opens OY rounded and closes AY and OY with spread corners', () => {
  for (const id of [9, 10, 11]) {
    const start = phoneme(id, 35),
      end = phoneme(id, 175);
    expect(end.jawOpen).toBeLessThan(start.jawOpen);
    expect(end.eyeBlinkLeft).toBe(0.5);
    if (id === 9) expect(end.mouthPucker).toBeGreaterThan(start.mouthPucker);
    else expect(end.mouthStretchLeft).toBeGreaterThan(start.mouthStretchLeft);
    if (id === 10) expect(start.mouthFunnel).toBeGreaterThan(end.mouthFunnel);
  }
});

it('separates S and SH and keeps a gap between the lips', () => {
  const s = phoneme(15, 100),
    sh = phoneme(16, 100);
  expect(s.mouthStretchLeft).toBeGreaterThan(sh.mouthStretchLeft);
  expect(sh.mouthFunnel).toBeGreaterThan(s.mouthFunnel);
  for (const sound of [s, sh]) {
    expect(sound.jawOpen).toBeGreaterThan(0);
    expect(sound.jawOpen).toBeLessThan(phoneme(2, 100).jawOpen);
    expect(sound.mouthUpperUpRight).toBeGreaterThan(0);
  }
});

it('lets the lower lip meet the teeth and relaxes the jaw in a long pause', () => {
  const marks = [
    { id: 18, sample: 0, length: 2400 },
    { id: 0, sample: 2400, length: 18000 },
  ];
  const teeth: Record<string, number> = { jawOpen: 0.5, mouthPucker: 0.3 };
  articulation(marks, 1200, teeth);
  expect(teeth.jawOpen).toBeLessThan(0.15);
  expect(teeth.mouthRollLower).toBeGreaterThan(0.2);
  expect(teeth.mouthPucker).toBeLessThan(0.1);
  const rest: Record<string, number> = { jawOpen: 0.31, mouthFunnel: 0.18, mouthSmileLeft: 0.115 };
  articulation(marks, 9000, rest);
  expect(rest.jawOpen).toBeLessThanOrEqual(0.02);
  expect(rest.mouthFunnel).toBe(0);
  expect(rest.mouthSmileLeft).toBe(0.115);
});

const plan: MotionPlan = {
  breaths: [{ inhale: 1.6, exhale: 2.3, rest: 0.45, depth: 0.95 }],
  blinks: [{ wait: 2.7, close: 0.09, open: 0.16 }],
  targets: [
    { hold: 1.36, x: 0.6, y: -0.2, pitch: 1, yaw: -1, roll: 0.5 },
    { hold: 1.2, x: -1.6, y: 0.3, pitch: -1, yaw: 1.7, roll: 0.3 },
  ],
};
it.each([30, 60, 120])('shows both closed lids for every sampling phase at %i Hz', (hz) => {
  let minimum = 1,
    longest = 0;
  for (let i = 0; i < 1000; i++) {
    const motion = createPerformance({
      ...plan,
      blinks: [{ wait: 2.5 + i / (1000 * hz), close: 0.09, open: 0.15 }],
    });
    const w: Record<string, number> = {};
    let peak = 0,
      closed = 0;
    for (let frame = 0; frame < 3 * hz; frame++) {
      motion.step('idle', 0, 1 / hz, true, w);
      peak = Math.max(peak, Math.min(w.eyeBlinkLeft, w.eyeBlinkRight));
      if (w.eyeBlinkLeft === 1 || w.eyeBlinkRight === 1) closed++;
    }
    minimum = Math.min(minimum, peak);
    longest = Math.max(longest, closed);
    expect(w.eyeBlinkLeft + w.eyeBlinkRight).toBe(0);
  }
  expect(minimum).toBe(1);
  expect(longest / hz).toBeLessThanOrEqual(0.034);
});

it('shows contact once if a long frame skips the entire lid hold during speech', () => {
  const motion = createPerformance({
    ...plan,
    blinks: [{ wait: 0.06, close: 0.09, open: 0.15 }],
  });
  const w: Record<string, number> = { jawOpen: 0.4 };
  for (let i = 0; i < 4; i++) motion.step('speaking', 0.6, 1 / 30, false, w);
  expect(w.eyeBlinkLeft).toBeLessThan(1);
  motion.step('speaking', 0.6, 0.08, false, w);
  for (const side of ['Left', 'Right']) {
    expect(w['eyeBlink' + side]).toBe(1);
    expect(w['eyeWide' + side] + w['eyeSquint' + side]).toBe(0);
  }
  motion.step('speaking', 0.6, 1 / 30, false, w);
  expect(w.eyeBlinkLeft).toBeLessThan(1);
  expect(w.eyeBlinkRight).toBeGreaterThan(0.1);
  expect(w.jawOpen).toBe(0.4);
});

it('interpolates ten complete state sequences without snapping or shifting the jaw', () => {
  for (let i = 0; i < 10; i++) {
    const pose = createPerformance({
      ...plan,
      targets: plan.targets.map((t) => ({
        ...t,
        yaw: t.yaw + i / 20,
        x: i % 2 ? -t.x : t.x,
        hold: t.hold + i / 15,
      })),
    });
    const w: Record<string, number> = { jawOpen: 0.38 };
    let peakBlink = 0,
      amplitude = 0;
    for (const state of [
      'idle',
      'listening',
      'thinking',
      'speaking',
      'listening',
      'idle',
    ] as const) {
      for (let j = 0; j < 90; j++) {
        const { yaw, pitch, roll } = pose.pose;
        pose.step(state, state === 'speaking' && j % 30 < 12 ? 0.8 : 0, 1 / 60, false, w);
        expect(Math.abs(yaw - pose.pose.yaw)).toBeLessThan(0.004);
        expect(Math.abs(pitch - pose.pose.pitch)).toBeLessThan(0.004);
        expect(Math.abs(roll - pose.pose.roll)).toBeLessThan(0.004);
        expect(w.eyeBlinkLeft).toBe(w.eyeBlinkRight);
        expect(w.jawOpen).toBe(0.38);
        peakBlink = Math.max(peakBlink, w.eyeBlinkLeft);
        amplitude = Math.max(amplitude, pose.pose.breath);
      }
    }
    expect(peakBlink).toBeGreaterThan(0.96);
    expect(amplitude).toBeGreaterThan(0.9);
    const bones = pose.neckPose(['neckLower', 'neckUpper', 'head']);
    expect(bones.head[1] + bones.neckLower[1] + bones.neckUpper[1]).toBeCloseTo(pose.pose.yaw);
    pose.step('idle', 0, 1 / 60, true, w);
    expect(Object.values(pose.pose).every((x) => x === 0)).toBe(true);
  }
});
// Decode anatomical eye channels independently of the movement controller.
function eyeAngles(w: Record<string, number>) {
  const left = w.eyeLookOutLeft * 21.4 - w.eyeLookInLeft * 9.6;
  const right = w.eyeLookInRight * 9.6 - w.eyeLookOutRight * 21.4;
  return {
    x: (left + right) / 2,
    convergence: right - left,
    y: w.eyeLookUpLeft * 14.2 - w.eyeLookDownLeft * 11.9,
  };
}

function reactionRig(x = 0, hz = 60) {
  const movement = createPerformance({
    ...plan,
    breaths: [{ ...plan.breaths[0], depth: 0 }],
    targets: [{ hold: 5, x, y: 0, yaw: 0, pitch: 0, roll: 0 }],
  });
  return (
    state: Parameters<typeof movement.step>[0],
    frames: number,
    level = 0,
    reduced = false,
  ): Record<string, number> => {
    const w: Record<string, number> = {};
    for (let i = 0; i < frames; i++) movement.step(state, level, 1 / hz, reduced, w);
    const eyes = eyeAngles(w);
    const { yaw, pitch, roll } = movement.pose;
    const screenX = eyes.x * Math.cos(roll) - eyes.y * Math.sin(roll) + (yaw / Math.PI) * 180;
    return { ...w, screenX, yaw, pitch, roll };
  };
}

it('settles into attentive listening without nodding to sound', () => {
  const run = reactionRig();
  const lift = run('listening', 15, 1);
  const settled = run('listening', 120, 1);
  expect(lift).toEqual(reactionRig()('listening', 15, 0));
  for (const key of ['browInnerUp', 'mouthSmileLeft', 'eyeWideLeft', 'cheekSquintLeft'] as const) {
    expect(lift[key]).toBeGreaterThan(settled[key]);
  }
  expect(lift.mouthSmileLeft).toBeGreaterThan(lift.mouthSmileRight);
  expect(settled.mouthSmileLeft).toBeCloseTo(settled.mouthSmileRight);
});

it.each([-1, 1])(
  'looks aside briefly in the planned direction (%i) and returns before a long wait ends',
  (sign) => {
    const run = reactionRig(sign * 0.3);
    expect(Math.abs(run('thinking', 16).screenX)).toBeLessThan(0.31);
    const glance = run('thinking', 17);
    expect(glance.screenX * sign).toBeGreaterThan(4);
    const follow = run('thinking', 22);
    expect(follow.yaw * sign).toBeGreaterThan(glance.yaw * sign);
    expect(Math.abs(run('thinking', 46).screenX)).toBeLessThan(0.1);
    expect(Math.abs(run('thinking', 90).screenX)).toBeLessThan(0.1);
  },
);

it('cancels the glance even before the first audio frame, with no replay on a short retry', () => {
  const run = reactionRig();
  const away = run('thinking', 42);
  const returning = run('speaking', 1);
  expect(returning.screenX).toBeGreaterThan(0);
  expect(returning.screenX).toBeLessThan(away.screenX);
  expect(Math.abs(run('speaking', 9).screenX)).toBeLessThan(0.1);
  expect(Math.abs(run('thinking', 14).screenX)).toBeLessThan(0.1);
  expect(run('thinking', 30, 0, true).screenX).toBe(0);
});

it.each([30, 60, 120])(
  'detects a gradual speech accent once at %i Hz and drops it on interruption',
  (hz) => {
    const run = reactionRig(0, hz);
    const peaks = [];
    for (let i = 1; i <= hz; i++) {
      const frame = run('speaking', 1, Math.min(1, (2 * i) / hz));
      peaks.push(frame.browInnerUp);
    }
    expect(Math.max(...peaks)).toBeGreaterThan(0.15);
    expect(run('speaking', hz, 1).browInnerUp).toBeCloseTo(0.06);
    run('speaking', hz / 10, 0.1);
    const peak = run('speaking', hz / 10, 0.9);
    expect(peak.browInnerUp).toBeGreaterThan(0.15);
    const interrupted = run('idle', 1);
    expect(interrupted.browInnerUp).toBeLessThan(peak.browInnerUp);
    expect(interrupted.pitch).toBeLessThan(peak.pitch);
    expect(run('speaking', hz / 10, 0.9).browInnerUp).toBeGreaterThan(0.15);
    expect(run('speaking', hz, 1, true).browInnerUp).toBeCloseTo(0.06);
  },
);

it('holds nine screen targets through head motion and speech accents', () => {
  for (const x of [-5, 0, 5])
    for (const y of [-3, 0, 3]) {
      const motion = createPerformance({
        ...plan,
        targets: [{ x, y, hold: 3, yaw: 2, pitch: 1, roll: -1.5 }],
      });
      const w: Record<string, number> = {};
      for (let i = 0; i < 90; i++) {
        // Speaking with a transient accent, then a short pause. The contact
        // envelope returns to unity before the next fixation.
        motion.step('speaking', i === 4 ? 0.8 : 0, 1 / 30, false, w);
        if (i < 5) continue;
        const { x: horizontal, y: vertical, convergence } = eyeAngles(w);
        const { yaw, pitch, roll } = motion.pose;
        const screenX =
          horizontal * Math.cos(roll) - vertical * Math.sin(roll) + (yaw * 180) / Math.PI;
        const screenY =
          horizontal * Math.sin(roll) + vertical * Math.cos(roll) - (pitch * 180) / Math.PI;
        const contact = 1 - 0.18 * (1 - Math.exp(-6 / 30)) * Math.exp((-6 * (i - 4)) / 30);
        expect(screenX).toBeCloseTo(x * contact, 5);
        expect(screenY).toBeCloseTo(y * contact, 5);
        expect(convergence).toBeCloseTo(0.34, 5);
      }
    }
});

function horizontal(x: number) {
  const move = createPerformance({
    ...plan,
    targets: [{ ...plan.targets[0], x, y: 0, yaw: 0, roll: 0 }],
  });
  const w: Record<string, number> = {};
  return (dt: number) => {
    move.step('idle', 0, dt, false, w);
    return eyeAngles(w).x;
  };
}
it('settles small shifts earlier and keeps the gaze steady until the next target', () => {
  const near = horizontal(0.5),
    far = horizontal(5);
  expect(near(0.05)).toBeCloseTo(0.5);
  expect(far(0.05)).toBeLessThan(5);
  expect(far(0.04)).toBeCloseTo(5);
  expect(far(0.05)).toBeCloseTo(5);
});

it.each([30, 60, 120])('makes one small conjugate correction during a long hold at %i Hz', (hz) => {
  const movement = createPerformance({
    ...plan,
    breaths: [{ ...plan.breaths[0], depth: 0 }],
    targets: [{ hold: 2, x: 0, y: 0, yaw: 0, pitch: 0, roll: 0 }, plan.targets[1]],
  });
  const w: Record<string, number> = {};
  for (let frame = 1; frame < 2 * hz; frame++) {
    movement.step('idle', 0, 1 / hz, false, w);
    const eyes = eyeAngles(w);
    expect(eyes.convergence).toBeCloseTo(0.34);
    expect(Math.abs(eyes.x)).toBeLessThanOrEqual(0.36);
    if (frame === hz) expect(eyes.x).toBeLessThan(-0.2);
    if (frame < 0.8 * hz || frame > 1.5 * hz) expect(eyes.x).toBeCloseTo(0);
  }
});

it('relaxes the lower lids and cheeks after an accented syllable', () => {
  const play = reactionRig();
  const onset = play('speaking', 1, 0.9);
  const stressed = play('speaking', 18, 0.9);
  const pause = play('speaking', 85, 0);
  for (const key of ['eyeSquintLeft', 'cheekSquintRight', 'browDownLeft']) {
    expect(stressed[key]).toBeGreaterThan(onset[key]);
    expect(stressed[key]).toBeGreaterThan(pause[key]);
  }
});

it('eases the cheeks, lower lids and brows without displacing a closed mouth', () => {
  const move = createPerformance(plan),
    w: Record<string, number> = { jawOpen: 0, mouthClose: 1 };
  move.step('listening', 0, 1 / 60, false, w);
  expect(w.cheekSquintLeft / 0.32).toBeLessThan(w.mouthSmileLeft);
  expect((w.eyeSquintLeft - 0.035) / 0.17).toBeLessThan(w.cheekSquintLeft / 0.32);
  move.step('speaking', 0.85, 1 / 60, false, w);
  const first = w.browInnerUp;
  move.step('speaking', 0.85, 1 / 60, false, w);
  expect(w.browInnerUp).toBeGreaterThan(first);
  expect(w.jawOpen).toBe(0);
  expect(w.mouthClose).toBe(1);
});

it('delays the shoulder lift, keeps the chest still at rest, and preserves eye contact while listening', () => {
  const move = createPerformance(plan),
    w: Record<string, number> = {};
  for (let i = 0; i < 60; i++) move.step('listening', 0, 1 / 60, false, w);
  expect(move.pose.shoulders).toBeLessThan(move.pose.breath);
  expect(move.pose.shoulders).toBeGreaterThan(0);
  expect(eyeAngles(w).convergence).toBeCloseTo(0.34);
  expect(eyeAngles(w).x + (move.pose.yaw * 180) / Math.PI).toBeCloseTo(0.15, 1);
  for (let i = 0; i < 185; i++) move.step('thinking', 0, 1 / 60, false, w);
  expect(move.pose.breath).toBe(0);
  expect(w.browDownLeft).toBeGreaterThan(0.1);
});
it('preserves the PCM duration, rejects aliased high frequencies and pads the edges', () => {
  const pcm = new Int16Array(24000).fill(16384);
  const low = audio16(pcm, -24, 16032);
  expect(low[0]).toBe(0);
  expect(low[500]).toBeCloseTo(0.5);
  expect(low[16031]).toBe(0);
  const high = audio16(
    pcm.map((x, i) => (i % 2 ? x : -x)),
    0,
    16000,
  );
  expect(high.slice(30, -30).every((v) => Math.abs(v) < 0.005)).toBe(true);
});
it('interpolates jaw and rounding only and rejects missing frames', () => {
  const dst = new Float32Array(channels),
    track = new Float32Array(2 * channels).fill(0.25);
  track.fill(0.75, channels);
  expect(interpolateMouth(track, 0.5, dst)).toBe(true);
  expect(dst[24]).toBe(0.5);
  expect(dst[37]).toBe(0.5);
  expect(dst[8]).toBe(0);
  expect(interpolateMouth(track, 2, dst)).toBe(false);
  expect(interpolateMouth(track.fill(NaN), 0, dst)).toBe(false);
});
const playback = () => ({
  pcm: new Int16Array(24000),
  audio: { currentTime: 0 } as AudioContext,
  origin: 0.13,
});
it('discards late worker data across abort and immediate restart', () => {
  let send!: (data: unknown) => void;
  class Stub {
    onmessage?: (event: { data: unknown }) => void;
    postMessage() {}
    terminate() {}
    constructor() {
      send = (data) => this.onmessage?.({ data });
    }
  }
  vi.stubGlobal('Worker', Stub);
  const lips = createLamSpeech('/test', {}, () => {});
  const frame: LipFrame = {
    t: 0,
    visemes: new Float32Array(15),
    jawOpen: 0,
    energy: 0.5,
    speaking: true,
  };
  lips.setPlayback(playback());
  send({ ready: true, gpu: true });
  lips.setPlayback(null);
  lips.setPlayback(playback());
  send({ id: 1, start: 0, values: new Float32Array(channels).fill(0.7) });
  lips.apply(frame, 0.016);
  expect(frame.arkit).toBeUndefined();
  send({ id: 3, start: 0, values: new Float32Array(channels).fill(0.25) });
  lips.apply(frame, 0.016);
  expect(frame.arkit?.[24]).toBe(0.25);
  lips.setPlayback(null);
  lips.apply(frame, 0.016);
  expect(frame.arkit).toBeUndefined();
  lips.dispose();
});
