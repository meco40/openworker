import {
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  Scene,
  SRGBColorSpace,
  TextureLoader,
  Vector2,
} from 'three';
import { clamp } from './constants';
import response from './portrait-response.json';
import type { FaceState } from './types';

export function portraitStrength(channel: keyof typeof response, value: number) {
  const curve = response[channel];
  const x = clamp(value, 0, 1);
  for (let i = 1; i < curve.length; i++) {
    if (x <= curve[i])
      return (i - 1 + (x - curve[i - 1]) / (curve[i] - curve[i - 1])) / (curve.length - 1);
  }
  return 1;
}

// Each atlas has nine strengths and nine expression variants. Interpolate
// neighbouring samples on the GPU, independently for eyelids and speech.
const sampler = `
uniform sampler2D portraitEyes;
uniform sampler2D portraitLips;
uniform vec2 eyePose;
uniform vec2 lipPose;
vec3 portraitSample(sampler2D atlas, vec2 pixel, vec2 pose) {
  vec2 tile = clamp(pixel,vec2(1.),vec2(319.,191.)) / vec2(320.,192.);
  vec2 base = min(floor(pose),vec2(7.));
  vec2 f = pose - base;
  vec2 uv = (base + tile) / 9.;
  vec2 dx = vec2(1./9.,0.);
  return mix(
    mix(texture2D(atlas,uv).rgb,texture2D(atlas,uv+dx).rgb,f.x),
    mix(texture2D(atlas,uv+dx.yx).rgb,texture2D(atlas,uv+dx.xx).rgb,f.x),f.y
  );
}
`;

const surface = `
#include <map_fragment>
if(vMapUv.y<0.) {
 diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.225,.235,.245),smoothstep(0.,.025,-vMapUv.y));
}
vec2 px = (vMapUv * vec2(3712.,4608.) - vec2(520.,0.)) * (512./2624.);
vec2 distanceFromFace = (px-vec2(256.,257.))/vec2(152.,169.);
float maskWeight = 1. - smoothstep(.71,1.,length(distanceFromFace));
if(maskWeight>0.){
  vec3 upper = portraitSample(portraitEyes,px-vec2(96.,76.),eyePose);
  vec3 lower = portraitSample(portraitLips,px-vec2(96.,240.),lipPose);
  diffuseColor.rgb=mix(diffuseColor.rgb,mix(upper,lower,smoothstep(241.,267.,px.y)),maskWeight);
}
`;

export async function bindPortrait(scene: Scene) {
  const face = scene.getObjectByName('Face');
  if (
    !(face instanceof Mesh) ||
    !face.morphTargetDictionary ||
    !face.morphTargetInfluences ||
    !face.material.map
  )
    throw new Error('Das Porträt-Rig ist unvollständig.');
  const dictionary = face.morphTargetDictionary;
  const weights = face.morphTargetInfluences;
  let speaking = false;
  const read = (key: string) =>
    !speaking && key.startsWith('viseme_') ? 0 : clamp(weights[dictionary[key]] ?? 0, 0, 1);
  const loader = new TextureLoader();
  const result = await Promise.allSettled(
    ['eyes', 'lips'].map((part) => loader.loadAsync('/models/master-' + part + '.webp')),
  );
  const textures = result.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : []));
  if (textures.length !== 2) {
    for (const t of textures) t.dispose();
    throw new Error('Die Mimik des Porträts konnte nicht geladen werden.');
  }
  for (const t of textures) {
    t.flipY = false;
    t.colorSpace = SRGBColorSpace;
    t.minFilter = LinearFilter;
    t.generateMipmaps = false;
  }
  const eyePose = new Vector2(0, 4),
    lipPose = new Vector2(0, 3);
  const material = new MeshBasicMaterial({ map: face.material.map });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      portraitEyes: { value: textures[0] },
      portraitLips: { value: textures[1] },
      eyePose: { value: eyePose },
      lipPose: { value: lipPose },
    });
    shader.fragmentShader =
      sampler + shader.fragmentShader.replace('#include <map_fragment>', surface);
  };
  material.addEventListener('dispose', () => textures.forEach((t) => t.dispose()));
  face.material.dispose();
  face.material = material;
  let attention = 0;
  let warmth = 0;
  return (dt: number, state: FaceState, strength: number, level?: number) => {
    speaking = state === 'speaking' || level !== undefined;
    attention +=
      ((state === 'listening' ? 0.21 : state === 'thinking' ? -0.18 : 0) * strength - attention) *
      (1 - Math.exp(-dt * 5));
    warmth +=
      ((state === 'listening' ? 0.11 : state === 'speaking' ? 0.045 : 0) * strength - warmth) *
      (1 - Math.exp(-dt * 4));
    // The source already has relaxed lids. Preserve eye contact between blinks.
    const blink = clamp(
      (Math.max(read('eyeBlinkLeft'), read('eyeBlinkRight')) - 0.18) / 0.82,
      0,
      1,
    );
    const brow =
      read('browInnerUp') +
      0.45 * (read('browOuterUpLeft') + read('browOuterUpRight')) -
      0.5 * (read('browDownLeft') + read('browDownRight'));
    const smile = Math.max(warmth, (read('mouthSmileLeft') + read('mouthSmileRight')) * 0.5);
    // Both HeadAudio and the browser driver peak at 0.65 for vowels.
    const round = Math.min(
      1,
      Math.max(
        read('mouthPucker'),
        read('mouthFunnel'),
        read('viseme_O') / 0.65,
        read('viseme_U') / 0.65,
        read('viseme_CH') * 0.85,
      ),
    );
    const open = Math.max(
      Math.max(0, (read('jawOpen') - 0.025) / 0.975),
      read('viseme_aa'),
      read('viseme_O') * 0.67,
      read('viseme_U') * 0.28,
      read('viseme_E') * 0.5,
      read('viseme_I') * 0.26,
      read('viseme_SS') * 0.16,
      read('viseme_DD') * 0.25,
      read('viseme_FF') * 0.18,
      read('viseme_RR') * 0.34,
      read('viseme_kk') * 0.47,
      read('viseme_TH') * 0.33,
      read('viseme_nn') * 0.19,
      read('viseme_CH') * 0.3,
    );
    // Close both lips for /p/, /b/ and /m/, even when the previous vowel
    // is still fading out. Do not let a smile override a rounded vowel.
    const closure = clamp(read('viseme_PP') * 1.9, 0, 1);
    const jaw = portraitStrength('jaw', open);
    const voiced =
      level === undefined
        ? jaw
        : Math.max(0.91 * level ** 1.5 * (1 - 0.24 * round), jaw * (0.25 + 0.75 * level)) *
          Math.min(1, level * 5);
    const rate = 1 - Math.exp(-dt * 26);
    eyePose.x = 8 * portraitStrength('blink', blink);
    eyePose.y += (4 + 4 * clamp(brow + attention, -1, 1) - eyePose.y) * rate;
    lipPose.x +=
      (8 * voiced * (1 - closure) - lipPose.x) * (1 - Math.exp(-dt * (44 + closure * 50)));
    lipPose.y +=
      (clamp(
        3 + 5 * portraitStrength('smile', smile) * (1 - round) * (1 - closure) - 3 * round,
        0,
        8,
      ) -
        lipPose.y) *
      rate;
  };
}
