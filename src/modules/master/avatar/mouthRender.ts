import { DataTexture, LinearFilter } from 'three';
import type { MouthModel, MouthSetup } from './mouthModel';

// The mouth's local coordinate system uses one corner-to-corner span as its unit.
export const lipUnits = 114;
// Training measures the vertical displacement from the chord between corners.
export function mouthSelection(
  { model, tuning }: MouthSetup,
  lips: number[],
  articulation: number[],
) {
  const [jaw, round, dental, smile] = lips;
  const [spread = 0, upper = 0] = articulation;
  const release = Math.max(0, Math.min(1, (jaw - 0.015) / 0.16));
  const teeth = dental * tuning.teeth * release;
  const lift = smile * (1 - round);
  const gap = Math.min(
    0.35,
    (0.25 * jaw + 0.048 * teeth + 0.02 * upper * release) * tuning.opening,
  );
  const width = (lipUnits - 12 * jaw - 20 * round + 8 * lift + 6 * spread) * tuning.width;
  const top = 0.031 + 0.045 * lift + 0.021 * round - 0.055 * teeth - 0.02 * upper;
  const aspect = 0.59 + 0.09 * spread + 0.12 * lift - 0.105 * round + 0.04 * jaw;
  const target = [top, top + gap, top - 0.11 - 0.04 * round, top + gap + 0.18, aspect];
  let first = 0,
    second = 0,
    best = Infinity,
    next = Infinity;
  for (let i = 0; i < model.anchors.length; i++) {
    const row = model.anchors[i];
    let distance = ((gap - (row[1] - row[0])) / 0.04) ** 2;
    for (let j = 0; j < target.length; j++)
      distance += ((target[j] - row[j]) / model.scale[j]) ** 2;
    if (distance < best) {
      next = best;
      second = first;
      best = distance;
      first = i;
    } else if (distance < next) {
      next = distance;
      second = i;
    }
  }
  const anchor = (i: number) => [i, model.anchors[i][0] - top, model.anchors[i][1] - top - gap];
  return {
    shape: [width, tuning.offsetY, top, gap],
    one: anchor(first),
    two: anchor(second),
    mix: [1 / (1 + Math.exp(next - best)), model.anchors.length, tuning.blend * release],
  };
}

export function mouthUniforms() {
  let model: MouthModel | undefined;
  const uniforms = {
    learnedAtlas: { value: null as DataTexture | null },
    lipShape: { value: [0, 0, 0, 0] },
    lipOne: { value: [0, 0, 0] },
    lipTwo: { value: [0, 0, 0] },
    lipMix: { value: [0, 0, 0] },
  };
  return {
    uniforms,
    update(setup: MouthSetup | null, lips: number[], articulation: number[]) {
      if (model !== setup?.model) {
        uniforms.learnedAtlas.value?.dispose();
        model = setup?.model;
        uniforms.learnedAtlas.value = null;
        if (model) {
          const map = new DataTexture(model.rgba, 96, 64 * model.anchors.length);
          map.minFilter = map.magFilter = LinearFilter;
          map.needsUpdate = true;
          uniforms.learnedAtlas.value = map;
        }
      }
      if (!setup || !setup.tuning.blend || lips[0] <= 0.015) {
        uniforms.lipMix.value[2] = 0;
        return;
      }
      const result = mouthSelection(setup, lips, articulation);
      uniforms.lipShape.value = result.shape;
      uniforms.lipOne.value = result.one;
      uniforms.lipTwo.value = result.two;
      uniforms.lipMix.value = result.mix;
    },
    dispose() {
      uniforms.learnedAtlas.value?.dispose();
    },
  };
}

export const learnedShader = `
  uniform sampler2D learnedAtlas;
  uniform vec4 lipShape;
  uniform vec3 lipOne, lipTwo, lipMix;

  vec3 registeredLips(vec3 tile, vec2 q, float curve, float progress) {
    float shift = curve * mix(tile.y, tile.z, progress);
    vec2 samplePt = vec2(48.5,32.5) + 60. * (q + vec2(0., shift));
    samplePt = clamp(samplePt, vec2(.5), vec2(95.5,63.5));
    samplePt.y += tile.x * 64.;
    return texture2D(learnedAtlas, samplePt / vec2(96.,64.*lipMix.y)).rgb;
  }
  vec3 adaptiveMouth(vec2 pixel, vec3 base, float seam) {
    float x = pixel.x / lipShape.x;
    float curve = 1.-smoothstep(.08,.50,abs(x));
    float top = lipShape.z * curve;
    float span = lipShape.w * curve;
    // The lip edge in the live rig is already tilted, raised and animated.
    // Register the learned inner lip to that same edge, including during speech.
    float y = top + (pixel.y - seam - lipShape.y) / lipShape.x;
    float radius = length(vec2(x/.69, (y-top-.5*span)/(.30+.5*span)));
    if (radius >= 1.) return base;
    float progress = clamp((y-top)/max(.008,span),0.,1.);
    vec3 a = registeredLips(lipOne,vec2(x,y),curve,progress);
    vec3 b = registeredLips(lipTwo,vec2(x,y),curve,progress);
    // Fade back into the portrait over the lip borders, before the skin above
    // the upper lip or the chin can pick up the training video's lighting.
    float rim = max((top-y)/.175,(y-top-span)/.225);
    float mask = (1.-smoothstep(.69,1.,radius)) * (1.-smoothstep(.42,1.,rim));
    return mix(base,mix(a,b,lipMix.x),lipMix.z*mask);
  }
`;
