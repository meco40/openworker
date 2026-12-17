// Shared by the offline video comparison and the local smile sample.
export function retargetFace(
  w: Record<string, number>,
  gap: number,
  width: number,
  pitch = 0,
  yaw = 0,
  scan = false,
) {
  const a: Record<string, number> = {};
  const opening = Math.max(0, gap - 1);
  const lift = (w.mouthUpperUpLeft + w.mouthUpperUpRight) * 0.5;
  // A broad smile exposes teeth by lifting the lip, even with a nearly closed jaw.
  const grin = Math.min(w.mouthSmileLeft, w.mouthSmileRight) * lift;
  const jaw = opening * (0.018 - 0.013 * lift) + w.jawOpen * 0.22;
  // Keep small speech openings visible. Release the smile correction
  // as the lips separate further during an open laugh.
  const speech = Math.max(0, 1 - Math.abs(opening - 6) / 6) * (1 - lift);
  const laugh = Math.min(1, Math.max(0, (opening - 14) / 10));
  // Compensate for compression at the centre of the fitted lip field.
  const release = scan ? 0.034 * grin * Math.min(1, opening / 10) : 0;
  a.jawOpen = Math.min(
    0.45,
    Math.max(0, jaw + 0.06 * speech + (0.12 * laugh - 0.04) * grin + release),
  );
  const lid = (w.eyeBlinkLeft + w.eyeBlinkRight) * 0.5;
  // Squinting during a laugh is distinct from a full blink.
  const blink = Math.min(1, Math.max(0, lid - 0.05) * 1.48 + Math.max(0, lid - 0.4) * 0.55);
  const spread = Math.max(0, Math.min(1, (width - 0.75) / 0.31));
  // Head rotation also drives the look scores. Only add a side glance
  // when both eyes agree and the lids are open.
  const glance =
    Math.max(0, Math.min(w.eyeLookInLeft, w.eyeLookOutRight) - 0.6) -
    Math.max(0, Math.min(w.eyeLookInRight, w.eyeLookOutLeft) - 0.6);
  const look = (yaw * 180) / Math.PI + 35 * glance * (1 - blink);
  a.mouthPucker = w.mouthPucker;
  a.mouthFunnel = w.mouthFunnel;
  a.browInnerUp = 0.55 * w.browInnerUp;
  for (const side of ['Left', 'Right']) {
    const smile = w['mouthSmile' + side];
    a['mouthSmile' + side] = Math.min(1.38, smile * (1.14 + 0.4 * spread));
    a['mouthStretch' + side] = Math.min(1.2, 0.2 * smile + 1.07 * spread);
    a['mouthDimple' + side] = smile * 0.23;
    a['cheekSquint' + side] = smile;
    a['eyeSquint' + side] = Math.max(0, w['eyeSquint' + side] - 0.27) * (1 + 0.3 * smile);
    a['eyeBlink' + side] = blink;
    const inward = (side === 'Left' ? look : -look) + 0.17;
    a['eyeLookIn' + side] = Math.min(1, Math.max(0, inward) / 9.6);
    a['eyeLookOut' + side] = Math.min(1, Math.max(0, -inward) / 21.4);
    a['eyeLookUp' + side] = (Math.max(0, pitch) * 180) / Math.PI / 14.2;
    a['eyeLookDown' + side] = (Math.max(0, -pitch) * 180) / Math.PI / 11.9;
    a['eyeWide' + side] = w['eyeWide' + side] * (1 - blink) * 0.45;
    a['browDown' + side] = Math.min(0.65, w['browDown' + side] * 1.3);
    a['noseSneer' + side] = w['noseSneer' + side] * 0.45;
    a['browOuterUp' + side] = w['browOuterUp' + side] * 0.55;
    a['mouthUpperUp' + side] = w['mouthUpperUp' + side] * (1 - 0.18 * grin);
    a['mouthLowerDown' + side] = w['mouthLowerDown' + side] * (0.39 - 0.23 * grin);
  }
  return a;
}
