import type { FaceState } from '../components/MasterFaceCanvasThree';

export interface MotionPlan {
  breaths: { inhale: number; exhale: number; rest: number; depth: number }[];
  blinks: { wait: number; close: number; open: number }[];
  targets: { hold: number; x: number; y: number; yaw: number; pitch: number; roll: number }[];
}
const ease = (u: number) => {
  const x = Math.max(0, Math.min(1, u));
  return x * x * (3 - 2 * x);
};
const rad = Math.PI / 180;
const lidContactSeconds = 0.024;
const restingSmile = 0.085;
// Degrees per unit weight in the pinned FLAME renderer. Inward and outward
// rotations have different travel, so equal weights make the eyes diverge.
const travel = { inward: 9.6, outward: 21.4, up: 14.2, down: 11.9 };
const approach = (x: number, y: number, rate: number, dt: number) =>
  x + (y - x) * (1 - Math.exp(-rate * dt));

export function createPerformance(plan: MotionPlan) {
  let breathIndex = 0,
    blinkIndex = 0,
    targetIndex = 0;
  let lung = 0,
    lid = 0,
    fixation = 0,
    shoulders = 0,
    neck = 0;
  let yaw = 0,
    pitch = 0,
    roll = 0,
    fromX = 0,
    fromY = 0;
  let listeningTime = 0,
    thinkingTime = 0,
    glanceSide = 1,
    returnAt = 0,
    glance = 0,
    interest = 0,
    focus = 0,
    attention = 0,
    expression = 0,
    stress = 0,
    brow = 0,
    emphasis = 0,
    tension = 0,
    lidFollow = 0,
    cheek = restingSmile,
    lowerLid = restingSmile,
    accentArmed = true,
    accentDelay = 0;
  let silence = 0,
    phrase = 0;
  const pose = { breath: 0, shoulders: 0, yaw: 0, pitch: 0, roll: 0 };
  return {
    pose,
    step(state: FaceState, level: number, dt: number, reduced: boolean, w: Record<string, number>) {
      const speak = state === 'speaking';
      const quiet = level < 0.045;
      silence = quiet ? silence + dt : 0;
      phrase = speak ? phrase + dt : 0;
      const listening = state === 'listening';
      const thinking = state === 'thinking';
      listeningTime = listening ? listeningTime + dt : 0;
      attention = approach(attention, listening ? 1 : 0, 5, dt);
      // One receptive lift at the start of a turn, settling into quiet attention.
      // Input volume carries no information about agreement or emotion.
      const liftBrow = listening && !reduced ? 1 - ease((listeningTime - 0.22) / 0.8) : 0;
      interest = approach(interest, liftBrow, liftBrow > interest ? 9 : 6, dt);
      expression = approach(expression, speak && !quiet ? 1 : 0, 6, dt);
      // A phrase break can shorten end-expiration. Never reset mid-inhalation.
      const breath = plan.breaths[breathIndex];
      const end = breath.inhale + breath.exhale;
      lung += dt * (speak && !quiet && lung < breath.inhale ? 0.72 : 1);
      if (lung >= end + breath.rest || (lung >= end && phrase > 0.5 && silence > 0.16)) {
        breathIndex = (breathIndex + 1) % plan.breaths.length;
        lung = 0;
      }
      const lift =
        breath.depth *
        (lung < breath.inhale
          ? ease(lung / breath.inhale)
          : 1 - ease((lung - breath.inhale) / breath.exhale));
      shoulders = approach(shoulders, lift, 7, dt);
      neck = approach(neck, shoulders, 6, dt);
      pose.breath = reduced ? 0 : lift;
      pose.shoulders = reduced ? 0 : shoulders;

      let target = plan.targets[targetIndex];
      fixation += dt;
      if (fixation >= target.hold) {
        fromX = target.x;
        fromY = target.y;
        fixation -= target.hold;
        targetIndex = (targetIndex + 1) % plan.targets.length;
        target = plan.targets[targetIndex];
      }
      // Latch the plan's direction and duration once. A new fixation must
      // never reverse a glance mid-flight. Short waits keep eye contact.
      if (thinking && !thinkingTime) {
        glanceSide = target.x < 0 ? -1 : 1;
        returnAt = 0.72 + Math.min(0.55, target.hold * 0.2);
      }
      thinkingTime = thinking ? thinkingTime + dt : 0;
      const lookAway =
        ease((thinkingTime - 0.32) / 0.11) * (1 - ease((thinkingTime - returnAt) / 0.14));
      glance = reduced ? 0 : approach(glance, glanceSide * lookAway, 26, dt);
      focus = approach(focus, ease((thinkingTime - 0.1) / 0.3), thinking ? 7 : 9, dt);
      const away = Math.abs(glance);

      // Schmitt trigger on the audio envelope. Consume even a peak inside
      // the cooldown, so a held vowel cannot trigger a late second gesture.
      if (!speak || reduced) {
        accentArmed = true;
        accentDelay = stress = 0;
      } else {
        accentDelay -= dt;
        stress *= Math.exp(-5 * dt);
        if (level < 0.28) accentArmed = true;
        if (accentArmed && level >= 0.58) {
          accentArmed = false;
          if (accentDelay <= 0) {
            stress = 1;
            accentDelay = 0.82;
          }
        }
      }
      brow = reduced ? 0 : approach(brow, stress, 15, dt);
      // Muscle tension builds over a syllable and releases across the pause.
      // Keep short volume peaks out of the lower eyelids.
      emphasis = reduced ? 0 : approach(emphasis, speak ? ease((level - 0.12) / 0.7) : 0, 9, dt);
      tension = reduced ? 0 : approach(tension, emphasis, emphasis > tension ? 8 : 4, dt);
      const posture = 1 - 0.6 * attention - 0.4 * focus;
      yaw = approach(yaw, target.yaw * posture + 2.3 * glance, 1.9, dt);
      pitch = approach(
        pitch,
        target.pitch * posture + 0.4 * attention - 1.15 * away + 1.7 * stress,
        3,
        dt,
      );
      roll = approach(
        roll,
        target.roll * posture + 0.45 * attention + 0.65 * interest - 0.55 * glance,
        1.8,
        dt,
      );
      pose.yaw = reduced ? 0 : yaw * rad;
      pose.pitch = reduced ? 0 : (pitch - 0.52 * neck) * rad;
      pose.roll = reduced ? 0 : roll * rad;

      const blink = plan.blinks[blinkIndex];
      const closedAt = blink.wait + blink.close;
      const opensAt = closedAt + lidContactSeconds;
      const wasClosing = lid < closedAt;
      lid += dt;
      // One visible contact even if a slow frame crossed the entire hold.
      // Resume at the start of reopening rather than snapping halfway open.
      if (wasClosing && lid > opensAt) lid = opensAt;
      const shut =
        lid < closedAt
          ? ease((lid - blink.wait) / blink.close)
          : 1 - ease((lid - opensAt) / blink.open);
      if (lid >= opensAt + blink.open) {
        lid -= opensAt + blink.open;
        blinkIndex = (blinkIndex + 1) % plan.blinks.length;
      }
      // Land on a fixed point. Longer shifts need more time, while the neck
      // continues to settle independently. Look back first when answering.
      const distance = Math.hypot(target.x - fromX, target.y - fromY);
      const shift = ease(fixation / (0.04 + Math.min(0.06, 0.006 * distance)));
      const contact = (1 - 0.75 * Math.max(attention, focus) - 0.18 * expression) * (1 - away);
      // Brief binocular refixation within long conversational holds. Use the
      // plan for direction and timing, leaving stationary targets undisturbed.
      const next = plan.targets[(targetIndex + 1) % plan.targets.length];
      const micro =
        ease((target.hold - 1.1) / 0.6) *
        ease((fixation - target.hold * 0.42) / 0.045) *
        (1 - ease((fixation - target.hold * 0.7) / 0.075)) *
        (1 - away);
      const gazeX =
        (fromX + (target.x - fromX) * shift) * contact +
        4.8 * glance +
        micro * 0.36 * Math.tanh(next.x - target.x);
      const gazeY =
        (fromY + (target.y - fromY) * shift) * contact +
        1.65 * away +
        micro * 0.21 * Math.tanh(next.y - target.y);
      // Positive X is screen right (the avatar's anatomical left). Transform
      // the shared target into the tilted head's local eye axes.
      const dx = reduced ? 0 : gazeX - yaw;
      const dy = reduced ? 0 : gazeY + pose.pitch / rad;
      const cos = Math.cos(pose.roll),
        sin = Math.sin(pose.roll);
      const x = dx * cos + dy * sin;
      const y = dy * cos - dx * sin;
      const up = Math.min(1, Math.max(0, y) / travel.up);
      const down = Math.min(1, Math.max(0, -y) / travel.down);
      lidFollow = reduced ? 0 : approach(lidFollow, down, 24, dt);
      const smile = restingSmile + 0.085 * attention + 0.125 * interest - 0.055 * focus;
      // Let the cheek and lower lid follow the smile instead of snapping
      // together with the mouth. The blink always owns the upper lid.
      cheek = approach(cheek, smile + 0.15 * brow + 0.19 * tension, 12, dt);
      lowerLid = approach(lowerLid, cheek, 16, dt);
      const lead = Math.tanh(yaw + roll * 0.5);
      const relax = reduced ? 0 : 0.072 * (1 - interest) + 0.075 * focus + 0.055 * tension;
      for (const side of ['Left', 'Right']) {
        const inward = (side === 'Left' ? -x : x) + 0.17;
        w['eyeLookIn' + side] = Math.min(1, Math.max(0, inward) / travel.inward);
        w['eyeLookOut' + side] = Math.min(1, Math.max(0, -inward) / travel.outward);
        w['eyeLookUp' + side] = up;
        w['eyeLookDown' + side] = down;
        w['eyeBlink' + side] = shut + (1 - shut) * (lidFollow * 0.36 + relax);
        const sign = side === 'Left' ? 1 : -1;
        w['eyeWide' + side] =
          (1 - shut) * (0.02 * attention + 0.09 * interest + up * 0.21 + 0.085 * brow);
        w['eyeSquint' + side] =
          (1 - shut) * (0.035 + lowerLid * 0.17 + 0.085 * tension + 0.06 * focus);
        w['browOuterUp' + side] =
          0.045 +
          attention * 0.04 +
          interest * (0.14 + sign * 0.02) +
          brow * (0.22 + sign * lead * 0.07) +
          Math.max(0, sign * glance) * 0.05;
        w['browDown' + side] = focus * 0.14 + away * 0.04 + tension * 0.055;
        w['cheekSquint' + side] = cheek * 0.32 + sign * lead * tension * 0.025;
        const key = 'mouthSmile' + side;
        w[key] =
          (smile + sign * 0.025 * interest) * (1 - expression) +
          expression * ((w[key] ?? 0) * 0.52 + brow * (0.085 + sign * lead * 0.035));
      }
      w.browInnerUp = 0.06 + 0.04 * attention + 0.13 * interest + 0.035 * focus + brow * 0.17;
    },
    neckPose(bones: string[]) {
      const rotations: Record<string, [number, number, number]> = {};
      const total = (bones.length * (bones.length + 1)) / 2;
      bones.forEach((name, i) => {
        const fraction = (i + 1) / total;
        rotations[name] = [pose.pitch * fraction, pose.yaw * fraction, pose.roll * fraction];
      });
      return rotations;
    },
  };
}
