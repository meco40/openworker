import {
  FramebufferTexture,
  LinearFilter,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
} from 'three';
import type { LamViewer } from './lamBust';
import { detailWeights } from './lamDetailWeights.ts';

// Export order is PyTorch Linear, row-major weights followed by biases.
// Bake the small constant matrices once, avoiding GPU uploads on each frame.
function inference(weights: number[]) {
  let cursor = 0;
  const glsl: string[] = [];
  function vector(at: number) {
    return (
      'vec4(' +
      weights
        .slice(at, at + 4)
        .map((n) => n.toFixed(6))
        .join(',') +
      ')'
    );
  }
  function layer(input: string, width: number, output: string, count: number) {
    const biases = cursor + count * width;
    for (let i = 0; i < count; i++) {
      const terms = [weights[biases + i].toFixed(6)];
      for (let j = 0; j < width; j += 4) {
        terms.push(`dot(${input}${j / 4},${vector(cursor)})`);
        cursor += 4;
      }
      const value = terms.join('+');
      glsl.push(`float ${output}n${i} = ${count === 3 ? value : 'max(0.0,' + value + ')'};`);
      if (i % 4 === 3) {
        const components = [3, 2, 1, 0].map((k) => output + 'n' + (i - k));
        glsl.push(`vec4 ${output}${(i - 3) / 4} = vec4(${components.join(',')});`);
      }
    }
    cursor += count;
  }
  layer('features', 32, 'a', 24);
  layer('a', 24, 'b', 16);
  layer('b', 16, 'c', 3);
  if (cursor !== weights.length) throw new Error('Invalid Master detail weights');
  return glsl.join('\n');
}

const fragmentShader = `
  uniform sampler2D face;
  uniform vec2 extent;
  uniform float scale;
  varying vec2 coord;
  void main() {
    // Coordinates in the calibrated frontal crop, with a soft boundary well
    // beyond the lid and lip excursions. No inference on hair or torso.
    vec2 p = (coord - 0.5) * extent / scale;
    float eyes = length((vec2(abs(p.x),p.y) - vec2(38.,36.)) / vec2(47.,35.));
    float mouth = length((p - vec2(0.,-41.)) / vec2(55.,38.));
    float mask = 1.0 - smoothstep(0.66,1.0,min(eyes,mouth));
    if (mask <= 0.0) discard;
    vec4 centre = texture2D(face,coord);
    vec3 mean = vec3(0.);
    float contrast = 0.0;
    float luma[25];
    vec2 stride = clamp(scale,1.0,2.0) / extent;
    for (int i=0; i<25; i++) {
      // Training tensors start at the top, GL starts at the bottom.
      vec2 offset = vec2(float(i%5-2),float(2-i/5));
      vec3 rgb = texture2D(face,coord+offset*stride).rgb;
      if (max(abs(offset.x),abs(offset.y)) < 1.5) mean += rgb;
      luma[i] = dot(rgb-centre.rgb,vec3(1.,2.5,0.5));
      contrast += luma[i]*luma[i];
    }
    ${Array.from(
      { length: 6 },
      (_, i) =>
        `vec4 features${i} = vec4(${[0, 1, 2, 3].map((j) => 'luma[' + (4 * i + j) + ']').join(',')});`,
    ).join('\n')}
    vec4 features6 = vec4(luma[24],centre.rgb);
    vec4 features7 = vec4(12.0*(centre.rgb-mean/9.0),float(mouth<eyes));
    ${inference(detailWeights)}
    vec3 correction = clamp(vec3(cn0,cn1,cn2)/8.0,-0.11,0.11);
    // Keep skin grain and low-contrast splat noise from acquiring sharp edges.
    float gain = mix(0.17,0.82,smoothstep(0.15,1.55,contrast));
    gl_FragColor = vec4(centre.rgb + gain*mask*correction,centre.a);
  }`;

export function mountDetail(viewer: LamViewer) {
  const { renderer, render } = viewer;
  const origin = new Vector2(),
    extent = new Vector2(),
    viewport = new Vector2();
  const uniforms = {
    face: { value: null as FramebufferTexture | null },
    extent: { value: extent },
    viewport: { value: viewport },
    origin: { value: origin },
    scale: { value: 1 },
  };
  const material = new ShaderMaterial({
    uniforms,
    depthTest: false,
    depthWrite: false,
    fragmentShader,
    vertexShader: `
      uniform vec2 extent, viewport, origin;
      varying vec2 coord;
      void main(){
        coord = uv;
        gl_Position = vec4((origin + uv*extent)/viewport*2.0-1.0,0.,1.);
      }`,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  // AvatarZ draws torso and head separately. Copy only the final face region
  // on the GPU, before the canvas is presented. Never feed back a prior frame.
  viewer.render = function () {
    render.call(viewer);
    const { width, height } = renderer.domElement;
    if (width < 32 || height < 128 || renderer.getRenderTarget()) return;
    const scale = height / 713;
    const w = Math.min(width, Math.ceil(188 * scale)),
      h = Math.ceil(180 * scale);
    if (!uniforms.face.value || extent.x !== w || extent.y !== h) {
      uniforms.face.value?.dispose();
      const texture = new FramebufferTexture(w, h);
      texture.minFilter = texture.magFilter = LinearFilter;
      uniforms.face.value = texture;
      extent.set(w, h);
    }
    viewport.set(width, height);
    origin.set(Math.floor((width - w) / 2), Math.round(height - 245 * scale - h / 2));
    uniforms.scale.value = scale;
    renderer.copyFramebufferToTexture(uniforms.face.value, origin);
    const clear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.render(quad, viewer.camera);
    } finally {
      renderer.autoClear = clear;
    }
  };
  return () => {
    viewer.render = render;
    uniforms.face.value?.dispose();
    material.dispose();
    quad.geometry.dispose();
  };
}
