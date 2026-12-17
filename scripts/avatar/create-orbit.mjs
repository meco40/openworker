// SPDX-License-Identifier: MIT
// Original procedural character. All dimensions in metres. No third-party meshes.
import * as T from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { writeFile } from 'node:fs/promises';
const root = new T.Group();
root.name = 'Armature';
const joints = [];
function bone(name, parent, x, y, z = 0) {
  const b = new T.Bone();
  b.name = name;
  b.position.set(x, y, z);
  parent.add(b);
  joints.push(b);
  return b;
}
const hips = bone('Hips', root, 0, 1.02);
const spine = bone('Spine', hips, 0, 0.112);
const upper = bone('Spine2', bone('Spine1', spine, 0, 0.113), 0, 0.115);
const neck = bone('Neck', upper, 0, 0.158);
const head = bone('Head', neck, 0, 0.085);
bone('HeadTop_End', head, 0, 0.245);
const pearl = 0xdce9f0,
  ink = 0x102037,
  glass = 0x163046,
  aqua = 0x58ffdc,
  copper = 0xff9958;
const parts = [],
  face = [];
function shell(joint, tint, x, y, z, w, h, d, kind = '', segments = 24) {
  const g = new T.SphereGeometry(1, segments, Math.max(8, segments / 2))
    .scale(w, h, d)
    .translate(x, y, z);
  const positions = g.attributes.position;
  const colors = [],
    indices = [],
    weights = [];
  const color = new T.Color(tint);
  for (let i = 0; i < positions.count; i++) {
    colors.push(...color.toArray());
    indices.push(joints.indexOf(joint), 0, 0, 0);
    weights.push(1, 0, 0, 0);
    if (kind) face.push({ kind, x, y, z });
  }
  g.setAttribute('color', new T.Float32BufferAttribute(colors, 3));
  g.setAttribute('skinIndex', new T.Uint16BufferAttribute(indices, 4));
  g.setAttribute('skinWeight', new T.Float32BufferAttribute(weights, 4));
  (kind ? features : parts).push(g);
}
const features = [];
shell(hips, ink, 0, 1.075, 0, 0.13, 0.115, 0.095);
shell(spine, glass, 0, 1.2, 0, 0.132, 0.18, 0.094);
shell(upper, pearl, 0, 1.335, 0, 0.196, 0.167, 0.112);
shell(upper, ink, 0, 1.371, 0.095, 0.075, 0.05, 0.022);
shell(upper, aqua, 0, 1.372, 0.112, 0.037, 0.012, 0.008);
shell(neck, ink, 0, 1.535, 0, 0.066, 0.094, 0.067);
shell(neck, aqua, 0, 1.501, 0, 0.074, 0.009, 0.071);
shell(upper, glass, 0, 1.475, 0, 0.107, 0.026, 0.097);
shell(head, pearl, 0, 1.703, 0, 0.179, 0.172, 0.158, '', 48);
shell(head, ink, 0, 1.696, 0.068, 0.168, 0.143, 0.122, '', 48);
shell(head, glass, 0, 1.695, 0.079, 0.154, 0.126, 0.108, '', 48);
for (const sign of [-1, 1]) {
  const side = sign === 1 ? 'Left' : 'Right';
  const eye = bone(side + 'Eye', head, sign * 0.066, 0.104, 0.159);
  const shoulder = bone(side + 'Shoulder', upper, 0.044 * sign, 0.072);
  // TalkingHead's poses extend each limb along its local positive Y axis.
  shoulder.rotation.z = (-sign * Math.PI) / 2;
  const arm = bone(side + 'Arm', shoulder, 0, 0.146);
  arm.rotation.z = (-sign * Math.PI) / 2;
  const fore = bone(side + 'ForeArm', arm, 0, 0.224);
  const hand = bone(side + 'Hand', fore, 0, 0.22);
  for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) {
    let parent = hand;
    for (let i = 1; i <= 4; i++) parent = bone(side + 'Hand' + finger + i, parent, 0, 0.019);
  }
  const leg = bone(side + 'UpLeg', hips, 0.081 * sign, -0.064);
  leg.rotation.z = -sign * Math.PI;
  const shin = bone(side + 'Leg', leg, 0, 0.43);
  const foot = bone(side + 'Foot', shin, 0, 0.444);
  bone(side + 'ToeBase', foot, 0, 0.04, 0.103);
  shell(foot, ink, 0.081 * sign, 0.054, 0.03, 0.067, 0.053, 0.105);
  shell(shoulder, glass, 0.187 * sign, 1.399, 0, 0.071, 0.074, 0.081);
  shell(arm, pearl, 0.222 * sign, 1.368, 0, 0.056, 0.084, 0.073);
  shell(head, ink, 0.17 * sign, 1.697, -0.01, 0.035, 0.071, 0.065);
  shell(head, copper, 0.187 * sign, 1.697, -0.01, 0.024, 0.054, 0.053);
  shell(head, aqua, 0.198 * sign, 1.697, -0.01, 0.016, 0.034, 0.033);
  shell(eye, ink, 0.066 * sign, 1.706, 0.172, 0.036, 0.048, 0.019, side + 'Lid');
  shell(eye, aqua, 0.066 * sign, 1.706, 0.184, 0.023, 0.034, 0.011, side + 'Eye');
  shell(eye, 0xffffff, 0.061 * sign, 1.719, 0.194, 0.007, 0.009, 0.004, side + 'Eye', 12);
  shell(head, aqua, 0.066 * sign, 1.758, 0.167, 0.034, 0.006, 0.008, side + 'Brow', 16);
  for (let i = 0; i < 3; i++)
    shell(
      head,
      copper,
      sign * (0.09 + i * 0.009),
      1.661 + i * 0.002,
      0.161 - i * 0.005,
      0.003,
      0.006,
      0.005,
      '',
      10,
    );
}
shell(head, ink, 0, 1.637, 0.179, 0.051, 0.011, 0.008, 'Mouth');
shell(head, aqua, 0, 1.636, 0.187, 0.043, 0.005, 0.004, 'Lip');
const shapes = {
  aa: [1, 0.8],
  E: [0.54, 1.12],
  I: [0.28, 1.19],
  O: [0.78, 0.52],
  U: [0.44, 0.44],
  PP: [-0.12, 0.78],
  SS: [0.13, 1.1],
  TH: [0.29, 0.94],
  DD: [0.33, 1.04],
  FF: [0.14, 0.91],
  kk: [0.55, 0.97],
  nn: [0.24, 0.99],
  RR: [0.34, 0.82],
  CH: [0.3, 0.68],
  sil: [0, 1],
};
const names = [
  ...Object.keys(shapes).map((key) => 'viseme_' + key),
  'jawOpen',
  'mouthPucker',
  'mouthFunnel',
  'browInnerUp',
];
for (const side of ['Left', 'Right'])
  for (const action of [
    'eyeBlink',
    'eyeLookUp',
    'eyeLookDown',
    'eyeLookIn',
    'eyeLookOut',
    'mouthSmile',
    'mouthFrown',
    'browDown',
    'browOuterUp',
  ])
    names.push(action + side);
const geometry = mergeGeometries(features);
geometry.morphTargetsRelative = true;
geometry.morphAttributes.position = names.map((name) => {
  const values = [];
  for (const [i, { kind, x, y }] of face.entries()) {
    const dx = geometry.attributes.position.getX(i) - x,
      dy = geometry.attributes.position.getY(i) - y;
    let u = 0,
      v = 0,
      w = 0;
    if (kind === 'Mouth' || kind === 'Lip') {
      const [opening, width] =
        shapes[name.slice(7)] ??
        (name === 'jawOpen'
          ? [0.72, 1]
          : name === 'mouthPucker'
            ? [0.28, 0.45]
            : name === 'mouthFunnel'
              ? [0.54, 0.56]
              : [0, 1]);
      u = dx * (width - 1);
      v = opening * (dy * 1.35 - 0.014);
      const side = dx > 0 ? 'Left' : 'Right';
      const smile = name === 'mouthSmile' + side ? 1 : name === 'mouthFrown' + side ? -1 : 0;
      v += smile * 0.013 * Math.pow(dx / 0.051, 2);
      w = opening * 0.002;
    } else {
      const side = kind.startsWith('Left') ? 'Left' : 'Right';
      if (kind.endsWith('Brow')) {
        if (name === 'browInnerUp') v = 0.006 - dx * Math.sign(x) * 0.2;
        if (name === 'browDown' + side) v = -0.009;
        if (name === 'browOuterUp' + side) v = 0.007 + dx * Math.sign(x) * 0.19;
      } else {
        if (name === 'eyeBlink' + side) v = (1.706 - y - dy) * 0.95;
        if (name === 'eyeLookUp' + side) v = 0.007;
        if (name === 'eyeLookDown' + side) v = -0.007;
        if (name === 'eyeLookIn' + side) u = -Math.sign(x) * 0.011;
        if (name === 'eyeLookOut' + side) u = Math.sign(x) * 0.011;
      }
    }
    values.push(u, v, w);
  }
  return new T.Float32BufferAttribute(values, 3);
});
const skeleton = new T.Skeleton(joints);
root.updateMatrixWorld(true);
for (const [name, geo] of [
  ['Shell', mergeGeometries(parts)],
  ['Face', geometry],
]) {
  const mesh = new T.SkinnedMesh(
    geo,
    new T.MeshStandardMaterial({ vertexColors: true, metalness: 0.14, roughness: 0.36 }),
  );
  mesh.name = name;
  root.add(mesh);
  mesh.bind(skeleton);
  if (geo === geometry)
    mesh.morphTargetDictionary = Object.fromEntries(names.map((n, i) => [n, i]));
}
// The Three exporter uses FileReader even for texture-free GLB buffers.
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onloadend?.();
  }
};
const bytes = await new GLTFExporter().parseAsync(root, { binary: true, onlyVisible: false });
await writeFile('public/models/master-orbit.glb', new Uint8Array(bytes));
