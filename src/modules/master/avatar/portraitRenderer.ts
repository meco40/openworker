import {
  BufferGeometry,
  Camera,
  Float32BufferAttribute,
  LinearFilter,
  Mesh,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
  Texture,
  WebGLRenderer,
} from 'three';
import { surfaceTriangles } from '../../creator/faceGeometry';
import { learnedShader, lipUnits, mouthUniforms } from './mouthRender';
import type { PersonalPortrait } from './personalPortrait';
import type { createRestPortrait } from './flashHeadMotion';
import { neutral } from './corrections';

// Image coordinates are measured in image widths, y downwards. Each feature
// has its own centre and oriented corner-to-corner vector, including head roll.
export function portraitFeatures({ width, height, face }: PersonalPortrait) {
  const ratio = height / width;
  const feature = (a: number, b: number, c = a, d = b) => [
    (face[c].x + face[d].x) / 2,
    ((face[c].y + face[d].y) * ratio) / 2,
    face[b].x - face[a].x,
    (face[b].y - face[a].y) * ratio,
  ];
  const head = feature(33, 263, 10, 152);
  const span = Math.hypot(head[2], head[3]);
  const depthOrigin = (face[234].z! + face[454].z!) * 0.5;
  return {
    ratio,
    head,
    span,
    depthOrigin,
    eyes: [feature(33, 133, 159, 145), feature(362, 263, 386, 374)],
    mouth: feature(61, 291, 13, 14),
  };
}

// Interpolate the measured z samples onto a continuous surface that extends
// past the jaw, so turning the head does not open a crack along the face oval.
function relief(grid: PlaneGeometry, portrait: PersonalPortrait, cols: number, rows: number) {
  const { span, depthOrigin } = portraitFeatures(portrait);
  const count = (cols + 1) * (rows + 1);
  const weights = new Float32Array(count);
  const depth = new Float32Array(count);
  const radius = Math.max(2, span * cols * 0.22);
  for (const point of portrait.face.slice(0, 468)) {
    const x = point.x * cols,
      y = point.y * rows;
    for (let i = Math.max(0, Math.ceil(y - radius)); i <= Math.min(rows, y + radius); i++) {
      for (let j = Math.max(0, Math.ceil(x - radius)); j <= Math.min(cols, x + radius); j++) {
        const d = ((i - y) ** 2 + (j - x) ** 2) / (radius * radius);
        if (d >= 1) continue;
        const w = (1 - d) ** 3;
        const k = i * (cols + 1) + j;
        weights[k] += w;
        depth[k] += w * (depthOrigin - point.z!);
      }
    }
  }
  for (let k = 0; k < count; k++) grid.attributes.position.setZ(k, depth[k] / (weights[k] + 0.2));
}

const vertex = `
  uniform vec2 center;
  uniform float ratio, span;
  uniform vec3 angles, shift;
  uniform vec4 torso;
  varying vec2 at;
  void main(){
    at=vec2(uv.x,(1.-uv.y)*ratio);
    vec2 delta=(at-center)/span;
    float head=1.-smoothstep(.59,1.14,length(delta*vec2(1.,.72)));
    vec3 p=vec3(delta.x,-delta.y,position.z/span+.32);
    vec3 s=sin(angles),c=cos(angles);
    p.xz=mat2(c.x,-s.x,s.x,c.x)*p.xz;
    p.yz=mat2(c.y,s.y,-s.y,c.y)*p.yz;
    p.xy=mat2(c.z,s.z,-s.z,c.z)*p.xy;
    vec2 posed=p.xy*vec2(1.,-1.)*(1.+shift.z)+shift.xy/200.;
    vec2 pos=mix(at,center+posed*span,head);
    float chest=smoothstep(.65,1.5,delta.y);
    float shoulder=mix(torso.x,torso.y,smoothstep(-.4,.4,delta.x));
    pos.y-=span*chest*(shoulder+torso.z*exp(-delta.x*delta.x*2.))/200.;
    pos.x+=span*torso.w*exp(-pow(abs(delta.y+.68),2.)*4.)*(1.-head)/200.;
    vec2 edges=min(at,vec2(1.,ratio)-at);
    pos=mix(at,pos,smoothstep(0.,span*.35,min(edges.x,edges.y)));
    gl_Position=vec4(pos.x*2.-1.,1.-pos.y*2./ratio,0.,1.);
  }
`;
const fragment = `
  ${learnedShader}
  uniform sampler2D photo;
  uniform float ratio;
  uniform vec4 eyeA,eyeB,mouth,lips,gaze;
  uniform vec2 lids,brows;
  varying vec2 at;

  mat2 basis(vec4 axis){
    return mat2(axis.z,axis.w,-axis.w,axis.z);
  }
  vec2 localPoint(vec4 axis){
    return (at-axis.xy)*basis(axis)/max(.0000001,dot(axis.zw,axis.zw));
  }
  vec2 eye(vec4 axis, float lid, vec2 look, float brow){
    vec2 p=localPoint(axis);
    float rim=1.-smoothstep(.28,.55,abs(p.x));
    float orbit=rim*(1.-smoothstep(.14,.32,abs(p.y)));
    float iris=1.-smoothstep(.08,.27,length(p));
    float close=lid*orbit;
    vec2 sampleAt=p;
    sampleAt.y=clamp((p.y-.055*close)/max(.05,1.-.95*close),-.21,.21);
    sampleAt.y=mix(p.y,sampleAt.y,orbit);
    sampleAt-=iris*look*(1.-close)/65.;
    sampleAt.y+=brow*rim*exp(-55.*(p.y+.39)*(p.y+.39))/65.;
    return basis(axis)*(sampleAt-p);
  }
  void main(){
    vec2 pt=at+eye(eyeA,lids.x,gaze.xy,brows.x)+eye(eyeB,lids.y,gaze.zw,brows.y);
    vec2 p=localPoint(mouth);
    float radius=length(p*vec2(1.,1.15));
    float influence=1.-smoothstep(.45,1.04,radius);
    float x=p.x*(1.+influence*(.22*lips.y-.1*lips.w));
    float arc=1.-smoothstep(.04,.48,abs(x));
    float gap=.26*lips.x*arc;
    float top=-.2*gap-.12*lips.w*(1.-arc)*influence;
    float y=p.y-top;
    vec2 src=vec2(x,p.y-top-gap*smoothstep(-.012,gap+.012,y)*influence);
    pt+=basis(mouth)*(src-p);
    vec3 color=texture2D(photo,pt/vec2(1.,ratio)).rgb;
    if(gap>.003 && y>0. && y<gap) {
      float teeth=lips.z*(1.-smoothstep(.0,.075,y))*(1.-lips.y);
      vec3 inside=mix(vec3(.135,.045,.055),vec3(.86,.81,.76),teeth);
      color=mix(color,inside,smoothstep(0.,.019,min(y,gap-y)));
    }
    if(lipMix.z>0.) color=adaptiveMouth(p*${lipUnits}.0,color,top*${lipUnits}.0);
    gl_FragColor=vec4(color,1.);
  }
`;

export const portraitShaders = {
  vertex,
  fragment,
  wire: 'void main(){gl_FragColor=vec4(.35,1.,.82,.64);}',
};

const unit = (x: number) => Math.max(0, Math.min(1, x));

export function createPersonalRenderer(
  canvas: HTMLCanvasElement,
  portrait: PersonalPortrait,
  image: ImageBitmap,
): ReturnType<typeof createRestPortrait> {
  const { ratio, head, span, depthOrigin, eyes, mouth } = portraitFeatures(portrait);
  const context = canvas.getContext('webgl2', { alpha: false, depth: false });
  if (!context) throw Error('WebGL 2 fehlt');
  const renderer = new WebGLRenderer({ canvas, context });
  const size = Math.min(1, 1536 / Math.max(image.width, image.height));
  renderer.setSize(Math.round(image.width * size), Math.round(image.height * size), false);
  canvas.dataset.framing = 'personal';
  const map = new Texture(image);
  map.generateMipmaps = false;
  map.minFilter = LinearFilter;
  map.flipY = false;
  map.needsUpdate = true;
  const atlas = mouthUniforms();
  const uniforms = {
    ...atlas.uniforms,
    photo: { value: map },
    ratio: { value: ratio },
    center: { value: head.slice(0, 2) },
    span: { value: span },
    eyeA: { value: eyes[0] },
    eyeB: { value: eyes[1] },
    mouth: { value: mouth },
    angles: { value: [0, 0, 0] },
    shift: { value: [0, 0, 0] },
    torso: { value: [0, 0, 0, 0] },
    lips: { value: [0, 0, 0, 0] },
    gaze: { value: [0, 0, 0, 0] },
    lids: { value: [0, 0] },
    brows: { value: [0, 0] },
  };
  const cols = Math.round(150 / Math.max(1, ratio)),
    rows = Math.max(1, Math.round(cols * ratio));
  const grid = new PlaneGeometry(2, 2, Math.max(1, cols), rows);
  relief(grid, portrait, Math.max(1, cols), rows);
  const surface = new BufferGeometry();
  const points = portrait.face.slice(0, 468);
  surface.setAttribute(
    'position',
    new Float32BufferAttribute(
      points.flatMap((p) => [p.x, p.y, depthOrigin - p.z!]),
      3,
    ),
  );
  surface.setAttribute(
    'uv',
    new Float32BufferAttribute(
      points.flatMap((p) => [p.x, 1 - p.y]),
      2,
    ),
  );
  surface.setIndex([...surfaceTriangles]);
  const scene = new Scene(),
    camera = new Camera();
  const params = {
    uniforms,
    vertexShader: portraitShaders.vertex,
    depthTest: false,
    depthWrite: false,
  };
  const skin = new ShaderMaterial({ ...params, fragmentShader: portraitShaders.fragment });
  const lines = new ShaderMaterial({
    ...params,
    wireframe: true,
    transparent: true,
    fragmentShader: portraitShaders.wire,
  });
  const wire = new Mesh(surface, lines);
  wire.frustumCulled = false;
  scene.add(new Mesh(grid, skin), wire);
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let elapsed = 0;
  return {
    render(
      _state,
      dt,
      _preparing,
      pose = [0, 0, 0, 0, 0, 0],
      _level,
      live,
      showMesh = false,
      edit = neutral,
      setup = null,
    ) {
      if (context.isContextLost()) return false;
      elapsed += dt;
      const t = live || reduced.matches ? 0 : elapsed;
      const blink = unit(1 - Math.abs((t % 4.7) - 3.6) * 9);
      const turn = live?.angles ?? [
        0.025 * Math.sin(t * 0.92),
        0.016 * Math.sin(t * 1.6),
        0.012 * Math.sin(t * 1.26),
      ];
      uniforms.angles.value = turn.map(
        (v, i) => v + ([edit.yaw, edit.pitch, edit.roll][i] * Math.PI) / 180,
      );
      const [x, y, z] = live?.offset ?? [0, 0, 0];
      uniforms.shift.value = [x, -y, z];
      uniforms.torso.value = [edit.left, edit.right, edit.chest, edit.hair];
      uniforms.lids.value = (live?.lids ?? [blink, blink]).map((v) => unit(v + edit.lids * 0.01));
      uniforms.gaze.value = (live?.gaze ?? [0, 0, 0, 0]).map(
        (v, i) => v + (i % 2 ? edit.gazeY : edit.gazeX),
      );
      uniforms.brows.value = live?.expression.slice(0, 2) ?? [0, 0];
      const jaw = unit(pose[0] + edit.jaw * 0.01);
      const lips = [jaw, pose[1], jaw ? pose[2] : 0, unit(pose[3] + edit.smile * 0.01)];
      uniforms.lips.value = lips;
      atlas.update(setup, lips, pose.slice(4));
      wire.visible = showMesh;
      renderer.render(scene, camera);
      return true;
    },
    dispose() {
      grid.dispose();
      surface.dispose();
      skin.dispose();
      lines.dispose();
      atlas.dispose();
      map.dispose();
      image.close();
      renderer.dispose();
    },
  };
}
