import {
  Camera,
  DataTexture,
  LinearFilter,
  Mesh,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Texture,
  WebGLRenderer,
} from 'three';
import { mouthUniforms, learnedShader } from './mouthRender';
import type { MouthSetup } from './mouthModel';
import { neutral, type Corrections } from './corrections';
import type { FaceState } from '../components/MasterFaceCanvasThree';
import type { LivePose } from '../training/liveMotion';
import { bindSurface, speechSurface } from './surfaceRig';
import { texturePose, type HybridModel } from './hybrid';
import { createPerformance, type MotionPlan } from './lamMotion';

// The wire vertices and lip texture use the same moving contact line.
const mouthProfile = `
      float opening = lips.x;
      float roundness = lips.y;
      float teeth = lips.z;
      float grin = lips.w * (1.-roundness) * (.48 + .45*teeth);
      float width = 58. - 13.*opening - 16.*roundness + 4.*grin + 6.*teeth;
      #ifdef WIDE
        width = 57. - 6.*opening - 10.*roundness + 4.*grin + 3.*articulation.x;
      #endif
      #ifdef WIRE
        float x = (pixel.x - 87.) / 57.;
      #else
        float x = (pixel.x - 87.) / width;
      #endif
      float edge = min(1., x*x);
      float curve = 1. - smoothstep(.16, 1., abs(x));
      float center = 84.5 + 14.*opening + 2.5*roundness - 3.6*x
        - edge * (1. + 6.*grin + 2.*teeth);
      float gap = (11.5*opening + 2.5*teeth + 1.5*roundness) * curve;
      #ifdef WIDE
        // A smile lifts the top lip only after the bilabial seal releases.
        float reveal = grin*smoothstep(.04,.45,opening);
        float raise = 2.*articulation.y + 2.6*reveal;
        center -= raise + 3.*grin*edge + asymmetry.y*x*edge;
        if (tracking > .5) {
          center += (3.*grin-1.6*lips.w*(1.-smoothstep(.0,.45,opening)))*edge;
          gap = (13.5*opening + 1.4*teeth + .7*raise + roundness*smoothstep(.02,.22,opening))*curve;
        } else gap = (11.7*opening + 1.6*teeth + raise + roundness) * curve;
      #endif
`;

// One continuous surface in portrait coordinates. The hinge is at the neck.
// The scalp turns with the face, the hair tips settle onto the shoulders.
const vertexShader = `
  varying vec2 tex;
  uniform vec3 angles;
  uniform vec4 torso;
  uniform float lift;
  uniform float jaw;
  uniform float smile;
  #ifdef MOUTH
    attribute vec2 micro;
    #ifdef WIRE
      attribute vec2 feature;
      uniform vec4 lips, gaze;
      uniform vec2 articulation, blink;
    #endif
    uniform vec4 expression;
    uniform vec2 asymmetry;
    uniform vec3 headOffset;
    uniform vec4 mouthMotion;
    uniform float tracking;
  #endif
  void main() {
    // ImageBitmap pixels start at the top and ignore WebGL's flipY.
    tex = vec2(uv.x, 1.0 - uv.y);
    #ifdef WIDE
      // Reframe the camera, keeping every facial anchor in the old square.
      tex.y = (54. + tex.y * 1344.) / 1024.;
    #endif
    #ifdef WIRE
      vec2 pixel = tex*1024.-vec2(420.,490.);
      if(abs(pixel.x-87.)<80. && abs(pixel.y-84.5)<60.) {
        ${mouthProfile}
        float rest = 84.5-3.6*x-edge;
        float side = feature.x == 0. ? sign(pixel.y-rest) : feature.x;
        float influence = (1.-smoothstep(.88,1.36,abs(x))) * (1.-smoothstep(8.,58.,abs(pixel.y-rest)));
        tex += vec2(x*(width-57.),center-rest+side*gap)*influence/1024.;
      }
      bool first=tex.x<.49;
      vec2 socket=tex*1024.-(first?vec2(430.,428.):vec2(575.,422.));
      if (abs(socket.x)<36. && abs(socket.y)<32.) {
        float close=smoothstep(.015,.94,first?blink.x:blink.y);
        vec2 look=first?gaze.xy:gaze.zw;
        float x=socket.x/34.;
        float arc=max(0.,1.-x*x);
        float top=7.+(first?4.:-4.)*x-16.*arc;
        if(feature.y>0.) tex+=(look*(1.-close)+vec2(0.,close*(7.-socket.y)))/1024.;
        else tex.y+=arc*(22.*close+look.y*.36*(1.-close))*(1.-smoothstep(1.,20.,abs(socket.y-top)))/1024.;
      }
    #endif
    vec2 p = vec2(tex.x - .5, .5 - tex.y) * 1024.;
    vec2 skull = (p - vec2(0., 94.)) / vec2(215., 278.);
    vec2 nose = p / vec2(45., 68.);
    float z = 55. + 119. * exp(-dot(skull, skull)) + 30. * exp(-dot(nose, nose));
    vec3 q = vec3(p.x, p.y + 95., z);
    vec3 c = cos(angles), s = sin(angles);
    q.xz = mat2(c.x, -s.x, s.x, c.x) * q.xz;
    q.yz = mat2(c.y, s.y, -s.y, c.y) * q.yz;
    q.xy = mat2(c.z, s.z, -s.z, c.z) * q.xy;

    float edge = 1. - smoothstep(.377, .498, max(abs(uv.x-.5), abs(uv.y-.5)));
    float head = smoothstep(-330., -103., p.y);
    float chest = 1. - smoothstep(-252., -59., p.y);
    vec2 breath = vec2(p.x * 0.007 * chest, 1.6 + 5.2 * chest) * lift;
    vec2 delta = head * (q.xy - vec2(0., 95.) - p) + breath;
    #ifdef WIDE
      float shoulder = exp(-pow(abs(abs(p.x)-275.)/149.,2.)-pow(abs(p.y+280.)/165.,2.));
      delta.y += shoulder * mix(torso.x,torso.y,smoothstep(-85.,85.,p.x));
      delta += vec2(p.x*.001,1.)*chest*torso.z*exp(-dot(p+vec2(0.,430.),p+vec2(0.,430.))/98000.);
      vec2 lock = (vec2(abs(p.x),p.y)-vec2(230.,-105.))/vec2(112.,250.);
      delta.x += torso.w*exp(-dot(lock,lock))*smoothstep(122.,200.,abs(p.x));
    #endif
    // The lip field already includes the lower lip. Only move the chin
    // and lower jaw below it, tapering into the neck.
    vec2 chin = (p - vec2(-4., -140.)) / vec2(87., 45.);
    delta.y -= 9. * jaw * exp(-dot(chin, chin));
    #ifdef MOUTH
      // Orbital anchors of portrait 6, in the unrotated portrait plane.
      bool left = p.x < -9.;
      vec2 eye = p - (left ? vec2(-82.,84.) : vec2(63.,90.));
      float browHeight = left ? expression.x : expression.y;
      vec2 arch = (eye - vec2(0., 40.)) / vec2(59., 25.);
      delta.y += browHeight * exp(-dot(arch, arch));
      delta.x += sign(eye.x) * .08 * browHeight * exp(-dot(arch,arch));
      vec2 rim = eye / vec2(29., 15.);
      delta.y += rim.y * expression.z * exp(-dot(rim, rim));
      vec2 cheek = (vec2(abs(p.x), p.y) - vec2(99., 13.)) / vec2(58., 51.);
      float liftCheek = exp(-dot(cheek, cheek)) * (6. * smile + expression.w + sign(p.x)*asymmetry.x);
      delta.xy += vec2(sign(p.x) * .32, 1.) * liftCheek;
      delta += vec2(micro.x,-micro.y);
      if (tracking > .5) {
        // Move the entire hairline and carry part of the displacement into
        // the neck. The shoulders stay anchored near the bottom of the frame.
        delta += mix(.16,1.,head)*(headOffset.xy+headOffset.z*(p-vec2(0.,70.)));
        vec2 mouthLocal = p - vec2(-5.,-64.);
        vec2 corner = (vec2(sqrt(mouthLocal.x*mouthLocal.x+100.),mouthLocal.y)-vec2(66.,0.))/vec2(34.,42.);
        float pull = exp(-dot(corner,corner));
        float press = mouthMotion.y;
        delta.x += sign(mouthLocal.x)*pull*mouthMotion.x + mouthMotion.w*exp(-dot(mouthLocal,mouthLocal)/5400.);
        delta.y += pull*((10.-4.*smoothstep(.0,.44,jaw))*smile-7.*mouthMotion.z) - press*mouthLocal.y*.34*exp(-dot(mouthLocal/vec2(60.,20.),mouthLocal/vec2(60.,20.)));
        delta.y -= 5.*jaw*exp(-dot(chin,chin));
      }
    #endif
    #ifdef WIDE
      gl_Position = vec4(uv*2.-1. + edge*delta*2./vec2(1024.,1344.), 0., 1.);
    #else
      gl_Position = vec4((p + edge * delta) / 512., 0., 1.);
    #endif
  }`;

const fragmentShader = `
  varying vec2 tex;
  uniform sampler2D portrait;
  #ifdef WIDE
    uniform sampler2D fullPhoto;
    uniform vec2 articulation;
  #endif
  #ifdef MOUTH
    uniform sampler2D atlas, bases;
    ${learnedShader}
    uniform vec4 flow[REF_COUNT];
    uniform float weight[REF_COUNT], activity;
    uniform vec4 lips;
    uniform vec4 gaze;
    uniform vec2 asymmetry;
    uniform sampler2D closedEyes;
    uniform vec2 blink;
    uniform float customLids;
    uniform float tracking;

    // Measure both eyelid margins in the original portrait. Reproject the
    // lash line across the iris, keeping the canthi and lower lid anchored.
    vec3 liveEye(vec2 eye, bool first, vec3 base) {
      float close = smoothstep(.015,.94,first ? blink.x : blink.y);
      vec2 look = first ? gaze.xy : gaze.zw;
      float x = eye.x/34.;
      float arc = max(0.,1.-x*x);
      float slope = (first ? 4. : -4.)*x;
      float top = 7.+slope - 16.*arc;
      float bottom = 7.+slope + 6.*arc;
      float squeeze = 6.2*lips.w*arc*smoothstep(.02,.46,close)*(1.-smoothstep(.55,.95,close));
      float lash = mix(top,bottom,close) + look.y*.36*arc*(1.-close) - squeeze;
      float lift = lash-top;
      vec2 uv = tex;
      float y = eye.y;
      float lid = 1.-smoothstep(lash-.5,lash+2.5,y);
      float inner = 1.-smoothstep(.59,1.,abs(x));
      vec2 offset = look * inner * (1.-smoothstep(bottom-4.,bottom+1.,y));
      offset.y = clamp(offset.y,min(0.,y-bottom),max(0.,y-top+1.));
      offset.y -= squeeze*smoothstep(bottom-squeeze-4.,bottom-squeeze+2.,y)*(1.-smoothstep(bottom,bottom+15.,y));
      offset = mix(offset,vec2(0.,lift*smoothstep(-36.,0.,y-lash)),lid);
      vec3 color = texture2D(portrait,uv-offset/1024.).rgb;
      float seam = (first ? 11. : 10.) + slope - 3.*x*x;
      vec3 shut = texture2D(closedEyes,uv+vec2(0.,(seam-lash)*exp(-abs(y-lash)*.055))/1024.).rgb;
      color = mix(color,shut,smoothstep(.68,.92,close));
      return mix(base,color,1.-smoothstep(.84,1.,length(eye/vec2(45.,30.))));
    }

    // Measured on registered textures, in 176px crop space.
    // Each entry describes half width, contact line, half gap, corner lift.
    const vec4 rim[REF_COUNT] = vec4[REF_COUNT](
      vec4(58.,84.5,0.,1.), vec4(51.,99.,8.7,1.), vec4(45.,92.5,5.,.5),
      vec4(56.,90.,8.,5.), vec4(61.,89.,8.5,10.), vec4(57.,84.,0.,2.)
      #ifdef WIDE
        ,vec4(51.,96.4,10.6,-.9), vec4(50.6,91.5,4.4,2.3), vec4(52.3,92.2,6.9,1.7),
        vec4(53.8,93.,6.3,6.5), vec4(59.,89.6,10.9,13.), vec4(59.6,101.,16.3,9.2)
      #endif
    );

    vec3 mouth(vec2 uv) {
      vec3 rgb = vec3(0.);
      float sum = 0.;
      vec2 pixel = uv * 176.;
      ${mouthProfile}
      float y = pixel.y - center;
      float cavity = smoothstep(-1., 1., gap - abs(y)) * smoothstep(0.,2.,gap);
      float registration = (1.-smoothstep(1.,1.4,abs(x))) *
        (1.-smoothstep(18.,43.,abs(y)));
      // Displacements use grid_sample's [-1,1] coordinates. Clamp each
      // tile independently so a bilinear sample never crosses references.
      for (int i = 0; i < REF_COUNT; i++) {
        float rows = 2. * float(REF_COUNT);
        vec2 st = vec2(uv.x, (uv.y + 2. * float(i)) / rows);
        vec4 dx = texture2D(bases, st) - .5;
        vec4 dy = texture2D(bases, st + vec2(0., 1./rows)) - .5;
        vec2 d = .2 * vec2(dot(dx, flow[i]), dot(dy, flow[i]));
        // Register each vermilion border independently. The interior only
        // samples open mouths, so closed lips cannot bleed through teeth.
        vec4 r = rim[i];
        float inner = r.z * curve;
        float inside = clamp(y / max(gap, .5), -1., 1.);
        float localY = inside*inner + sign(y)*max(0.,abs(y)-gap);
        if (i == 3 || i == 4 || i >= 6) {
          // Incisors are fixed to the upper jaw. The rising lower lip
          // occludes them instead of shrinking the row with the aperture.
          float upper = min(inner, y + gap - inner);
          localY = mix(localY, upper, smoothstep(.5,2.,gap-y)*smoothstep(0.,2.,inner-gap));
        }
        float v = r.y - 3.6*x - r.w*edge + localY;
        vec2 aligned = vec2(87. + r.x*x, v) / 176.;
        vec2 p = clamp(mix(uv + d, aligned, registration), .5/176., 1.-.5/176.);
        float w = weight[i] * (r.z == 0. ? 1.-cavity : 1.);
        if (i == 2) w *= .05 + .95 * smoothstep(.0,.45,roundness);
        if (i == 3 || i == 4) w *= smoothstep(.04,.44,teeth);
        rgb += w * texture2D(atlas, vec2(p.x, (p.y + float(i)) / float(REF_COUNT))).rgb;
        sum += w;
      }
      vec3 result = rgb / max(sum, .0001);
      #ifdef WIDE
        if (tracking > .5 && cavity > 0.) {
          // Sample one registered dental arch. The upper teeth stay fixed
          // as the jaw drops. Shade the lower row inside the mouth.
          float depth = y + gap;
          float u = 87.+59.6*x;
          float roof = 84.7-3.6*x-9.2*edge;
          float height = 32.6*curve;
          float v = roof + depth + max(0.,10.-gap)*.38;
          float floorY = roof+height-(gap-y);
          v = mix(v,floorY,smoothstep(.32,.68,depth/(2.*gap)));
          vec3 enamel = texture2D(atlas,vec2(u/176.,(11.+v/176.)/12.)).rgb;
          float show = smoothstep(.16,.68,teeth) * smoothstep(1.,5.,gap);
          result = mix(result,enamel,show*cavity*(1.-smoothstep(.60,.9,abs(x))));
          float shade = smoothstep(.0,.68,y/max(gap,1.));
          result *= 1.-.29*shade*cavity;
        }
      #endif
      if (lipMix.z > 0.) result = adaptiveMouth(pixel - vec2(87.,0.), result, center-gap);
      return result;
    }
  #endif
  void main() {
    vec2 source = tex;
    #ifdef MOUTH
      vec2 eye = tex * 1024. - (tex.x < .49 ? vec2(430.,428.) : vec2(575.,422.));
      float iris = 1. - smoothstep(.53, 1., length(eye / vec2(25., 13.)));
      if (tracking + customLids < .5) source -= iris * (tex.x < .49 ? gaze.xy : gaze.zw) / 1024.;
    #endif
    gl_FragColor = texture2D(portrait, source);
    #ifdef MOUTH
      if (tracking + customLids > .5 && abs(eye.x)<45. && abs(eye.y)<30.) {
        gl_FragColor.rgb = liveEye(eye,tex.x<.49,gl_FragColor.rgb);
      }
    #endif
    #ifdef WIDE
      // Inverse of the square crop used to prepare the four lid poses.
      vec2 original = (source*3628. + vec2(42.,-438.)) / vec2(3712.,4608.);
      gl_FragColor = mix(gl_FragColor, texture2D(fullPhoto, original), smoothstep(.73,.92,tex.y));
    #endif
    #ifdef MOUTH
      vec2 uv = (tex * 1024. - vec2(420., 490.)) / 176.;
      vec2 p = (uv - vec2(.5, .52)) / vec2(.485, .305);
      float mask = activity * (1. - smoothstep(.66, 1., length(p)));
      if (mask > 0.) gl_FragColor.rgb = mix(gl_FragColor.rgb, mouth(uv), mask);
      if (tracking > .5 && lips.w > .01) {
        vec2 cheek = tex*1024.-vec2(507.,548.);
        float side = sign(cheek.x);
        float fold = abs(cheek.x)-62.-.56*cheek.y+.006*cheek.y*cheek.y;
        float falloff = exp(-cheek.y*cheek.y/1180.);
        float contour = .034*exp(-pow(abs(fold-13.)/15.,2.))-.061*exp(-fold*fold/43.);
        gl_FragColor.rgb *= 1.+contour*falloff*clamp(lips.w+side*asymmetry.y*.1,0.,1.);
      }
    #endif
  }`;

export function createRestMotion(plan: MotionPlan) {
  const performance = createPerformance(plan);
  const weights: Record<string, number> = {};
  let amount = 0;
  let reaction = 0;
  let sinceBlink = 0;
  let quiet = 0;
  let speaking = 0;
  let pauseBlink = 1;
  return (state: FaceState, dt: number, reduced: boolean, preparing: boolean, level = 0) => {
    performance.step(state, level, dt, reduced, weights);
    // Settle into the speaking pose during audio prebuffering.
    amount = Math.max(0, Math.min(1, amount + dt * (preparing ? -3.4 : 1.8)));
    const gain = amount * amount * (3 - 2 * amount);
    const { yaw, pitch, roll, shoulders } = performance.pose;
    reaction += (Number(state !== 'idle' && !reduced) - reaction) * (1 - Math.exp(-7 * dt));
    const active = reaction * gain;
    // At a phrase break the eyes can release before the next fixation.
    // Avoid a double blink if the independent blink clock just fired.
    sinceBlink += dt;
    speaking = state === 'speaking' ? speaking + dt : 0;
    const wasQuiet = quiet;
    quiet = level < 0.08 ? quiet + dt : 0;
    if (!reduced && speaking > 0.6 && sinceBlink > 1.4 && wasQuiet < 0.13 && quiet >= 0.13)
      pauseBlink = 0;
    const close = Math.max(0, Math.min(pauseBlink / 0.09, (0.29 - pauseBlink) / 0.17, 1));
    pauseBlink += dt;
    if (weights.eyeBlinkLeft > 0.35 || close > 0.35) sinceBlink = 0;
    const blink = weights.eyeBlinkLeft * gain;
    const left = weights.eyeLookOutLeft * 21.4 - weights.eyeLookInLeft * 9.6;
    const right = weights.eyeLookInRight * 9.6 - weights.eyeLookOutRight * 21.4;
    const visible = active * (1 - Math.max(close, blink));
    const brow = (side: string) =>
      active *
      (68 * (weights['browOuterUp' + side] - 0.045) +
        40 * (weights.browInnerUp - 0.06) -
        34 * weights['browDown' + side]);
    return {
      angles: [yaw * gain, pitch * gain, roll * gain],
      lift: shoulders * gain,
      lid: blink < 0.16 ? 0 : blink < 0.43 ? 1 : blink < 0.81 ? 2 : 3,
      pauseLid: close < 0.16 ? 0 : close < 0.43 ? 1 : close < 0.81 ? 2 : 3,
      gaze: [
        visible * 2.4 * Math.tanh((left + right) / 8),
        visible * 1.3 * Math.tanh((weights.eyeLookDownLeft * 17 - weights.eyeLookUpLeft * 14) / 3),
      ],
      expression: [
        brow('Right'),
        brow('Left'),
        visible * (76 * weights.eyeWideLeft - 34 * (weights.eyeSquintLeft - 0.05)),
        active * 28 * (weights.cheekSquintLeft - 0.027),
      ],
    };
  };
}

export function createRestPortrait(
  target: CanvasRenderingContext2D | HTMLCanvasElement,
  frames: ImageBitmap[],
  plan: MotionPlan,
  hybrid?: HybridModel,
) {
  const size = frames[0].width;
  // Registered poses from a single silent model call, not a timed sequence.
  const indices = hybrid ? [0, 1, 2, 3] : size === 1024 ? [20, 21, 22, 23] : [17, 19, 20, 21];
  const poses = indices.map((i) => frames[i]);
  frames.forEach((frame, i) => {
    if (!indices.includes(i)) frame.close();
  });
  // FlashHead shares a 2D canvas with its speech frames. Hybrid owns its
  // WebGL canvas throughout, avoiding a GPU readback on every frame.
  const ctx = target instanceof HTMLCanvasElement ? null : target;
  if (ctx) ctx.canvas.width = ctx.canvas.height = size;
  const motion = createRestMotion(plan);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const canvas = target instanceof HTMLCanvasElement ? target : document.createElement('canvas');
  const context = canvas.getContext('webgl2', { alpha: false, depth: false });
  if (!ctx && !context) throw Error('WebGL 2 fehlt');
  const renderer = context && new WebGLRenderer({ canvas, context });
  const wide = !!hybrid?.fullPhoto;
  const height = wide ? 1344 : size;
  const resize = (width: number) => renderer?.setSize(width, (height * width) / size, false);
  resize(size);
  if (hybrid) canvas.dataset.framing = wide ? 'wide' : 'square';
  const textures = [...poses];
  if (hybrid) textures.push(hybrid.atlas);
  if (hybrid?.fullPhoto) textures.push(hybrid.fullPhoto);
  const maps = textures.map((pose) => {
    const map = new Texture(pose);
    map.generateMipmaps = false;
    map.minFilter = LinearFilter;
    map.needsUpdate = true;
    return map;
  });
  const bases = hybrid && new DataTexture(hybrid.bases, 44, 44 * 2 * hybrid.mixer.weight.length);
  if (bases) {
    bases.magFilter = bases.minFilter = LinearFilter;
    bases.needsUpdate = true;
  }
  const mouth = mouthUniforms();
  const uniforms = {
    ...mouth.uniforms,
    portrait: { value: maps[0] },
    closedEyes: { value: maps[3] },
    tracking: { value: 0 },
    customLids: { value: 0 },
    blink: { value: [0, 0] },
    headOffset: { value: [0, 0, 0] },
    mouthMotion: { value: [0, 0, 0, 0] },
    asymmetry: { value: [0, 0] },
    atlas: { value: maps[4] },
    fullPhoto: { value: maps[5] },
    articulation: { value: [0, 0] },
    bases: { value: bases },
    flow: { value: hybrid?.mixer.flow },
    weight: { value: hybrid?.mixer.weight },
    activity: { value: 0 },
    jaw: { value: 0 },
    smile: { value: 0 },
    lips: { value: [0, 0, 0, 0] },
    expression: { value: [0, 0, 0, 0] },
    gaze: { value: [0, 0, 0, 0] },
    torso: { value: [0, 0, 0, 0] },
    angles: { value: [0, 0, 0] },
    lift: { value: 0 },
  };
  const segments = hybrid ? 160 : 80;
  const geometry = new PlaneGeometry(2, 2, segments, segments);
  const material = new ShaderMaterial({
    uniforms,
    vertexShader,
    defines: hybrid ? { MOUTH: 1, REF_COUNT: hybrid.mixer.weight.length, WIDE: wide } : {},
    fragmentShader,
    depthTest: false,
    depthWrite: false,
  });
  const scene = new Scene();
  const camera = new Camera();
  scene.add(new Mesh(geometry, material));
  const rig = hybrid ? bindSurface(geometry, wide, material) : undefined;
  if (rig) scene.add(rig.wire);
  let samples = 0;
  let elapsed = 0;
  return {
    // True means a WebGL draw was submitted, not completed by the GPU or displayed.
    render(
      state: FaceState,
      dt: number,
      preparing: boolean,
      pose?: number[],
      level = 0,
      live?: LivePose,
      showMesh = false,
      edit: Corrections = neutral,
      setup: MouthSetup | null = null,
    ) {
      const { angles, lift, lid, pauseLid, gaze, expression } = motion(
        state,
        dt,
        reduced.matches,
        preparing,
        level,
      );
      if (!renderer || context.isContextLost() || (reduced.matches && !hybrid)) {
        ctx?.drawImage(poses[lid], 0, 0);
        return false;
      }
      if (hybrid && pose) {
        // Reduce fill cost on slow devices, retaining the original UVs,
        // network and textures. Ignore a background tab or a single stall.
        // A paused A/B view can afford one full-resolution draw after a slow playback.
        if (live?.time === Infinity && canvas.width < size) {
          resize(size);
          samples = elapsed = 0;
        }
        if (live?.time !== Infinity && canvas.width > 512) {
          elapsed += Math.min(dt, 0.08);
          if (++samples === 48) {
            if (elapsed > 48 / 26) resize(canvas.width - 256);
            samples = 0;
            elapsed = 0;
          }
        }
        if (edit.jaw || edit.smile) {
          pose = pose.slice();
          pose[0] = Math.max(0, Math.min(1, pose[0] + edit.jaw * 0.01));
          pose[3] = Math.max(0, Math.min(1, pose[3] + edit.smile * 0.01));
          if (!pose[0]) pose[2] = 0;
        }
        uniforms.activity.value = Math.min(1, Math.max(...pose) * 6);
        const lips = pose.slice(0, 4);
        if (wide) {
          const reveal = pose[3] * (1 - pose[1]) * Math.min(1, pose[0] * 1.75);
          lips[2] = Math.max(lips[2], reveal);
        }
        uniforms.lips.value = lips;
        if (wide) {
          uniforms.articulation.value = pose.slice(4);
          mouth.update(setup, lips, uniforms.articulation.value);
        }
        if (live?.time === Infinity) {
          uniforms.jaw.value = pose[0];
          uniforms.smile.value = pose[3];
        } else {
          uniforms.jaw.value += (pose[0] - uniforms.jaw.value) * (1 - Math.exp(-18 * dt));
          uniforms.smile.value += (pose[3] - uniforms.smile.value) * (1 - Math.exp(-8 * dt));
        }
        uniforms.gaze.value = (live?.gaze ?? [...gaze, ...gaze]).map(
          (v, i) => v + (i % 2 ? edit.gazeY : edit.gazeX),
        );
        uniforms.asymmetry.value = live?.asymmetry ?? [0, 0];
        const smile = uniforms.smile.value;
        if (wide && !reduced.matches) {
          // Let the cheeks, outer brow and lids share the slower smile envelope.
          expression[0] += 1.8 * smile;
          expression[1] += 2.3 * smile;
          expression[3] += 1.9 * smile;
        }
        expression[2] -= (wide ? 3.8 : 2.6) * smile;
        uniforms.expression.value = live?.expression ?? expression;
        if (uniforms.activity.value)
          hybrid.mixer.predict(
            texturePose(wide ? [...lips, ...uniforms.articulation.value] : lips),
          );
      }
      uniforms.angles.value = (live?.angles ?? angles).map(
        (v, i) => v + ([edit.yaw, edit.pitch, edit.roll][i] * Math.PI) / 180,
      );
      uniforms.torso.value = [edit.left, edit.right, edit.chest, edit.hair];
      uniforms.lift.value = live ? 0 : lift;
      const restingLid = hybrid ? Math.max(lid, pauseLid) : lid;
      uniforms.tracking.value = live ? 1 : 0;
      const lidAmount = [0, 0.34, 0.67, 1][restingLid];
      uniforms.blink.value = (live?.lids ?? [lidAmount, lidAmount]).map((v) =>
        Math.max(0, Math.min(1, v + edit.lids * 0.01)),
      );
      uniforms.customLids.value = edit.lids ? 1 : 0;
      uniforms.headOffset.value = live?.offset ?? [0, 0, 0];
      uniforms.mouthMotion.value = live?.mouth ?? [0, 0, 0, 0];
      uniforms.portrait.value = maps[live || edit.lids ? 0 : restingLid];
      rig?.update(live?.surface ?? (wide ? speechSurface(pose) : undefined), showMesh);
      renderer.render(scene, camera);
      ctx?.drawImage(canvas, 0, 0);
      return true;
    },
    dispose() {
      maps.forEach((map) => map.dispose());
      bases?.dispose();
      mouth.dispose();
      hybrid?.atlas.close();
      hybrid?.fullPhoto?.close();
      geometry.dispose();
      rig?.dispose();
      material.dispose();
      renderer?.dispose();
      poses.forEach((pose) => pose.close());
    },
  };
}
