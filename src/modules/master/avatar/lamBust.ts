import {
  BufferGeometry,
  DataTexture,
  Float32BufferAttribute,
  Mesh,
  ShaderMaterial,
  LinearFilter,
  Vector3,
  type Scene,
  type PerspectiveCamera,
  type WebGLRenderer,
} from 'three';
import { eyeMaterial } from './lamEyes.ts';
import { mountDetail } from './lamDetail.ts';
import { scanVertex } from './lamScan.ts';

export interface LamViewer {
  requestFrameId?: number;
  renderer: WebGLRenderer;
  render(): void;
  camera: PerspectiveCamera;
  threeScene: Scene;
  splatMesh: { material: ShaderMaterial };
}

// Calibration in the LAM camera's unzoomed image. Chest coordinates are in
// metres in camera space. The neutral pose projects back onto the source UVs.
// Keep the crown near the top and the lower frame inside the torso atlas.
export const bustCrop = { height: 0.7, centerY: 0.58 };
const columns = 112;
const rows = 88;
function chest() {
  const positions = [],
    uv = [],
    indices = [];
  const fov = 2 * Math.tan((25 * Math.PI) / 180);
  for (let j = 0; j <= rows; j++) {
    const v = j / rows;
    for (let i = 0; i <= columns; i++) {
      const u = i / columns;
      const x = u * 2 - 1;
      const rib = Math.sqrt(Math.max(0, 1 - (x / 0.83) ** 2));
      const shoulder = Math.exp(-(((Math.abs(x) - 0.58) / 0.19) ** 2 + ((v - 0.31) / 0.23) ** 2));
      const depth = 1.09 - 0.13 * rib - 0.048 * shoulder - 0.055 * rib * Math.sin(v * Math.PI);
      const px = (u - 0.5) * 768 - 4;
      const py = 478 + v * 556;
      positions.push(
        ((px * 0.62) / 900) * fov * depth,
        (0.5 - (0.54 + (py / 900 - 0.5) * 0.62)) * fov * depth,
        -depth,
      );
      uv.push(u, v);
      const a = i + (columns + 1) * j;
      if (i && j) indices.push(a - columns - 2, a - 1, a, a - columns - 2, a, a - columns - 1);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  geo.setIndex(indices);
  return geo;
}

export function mountBust(viewer: LamViewer, material: ArrayBuffer, scan = false) {
  if (material.byteLength !== 1024 * 742 * 4) throw new Error('Invalid Master torso material');
  const texture = new DataTexture(new Uint8Array(material), 1024, 742);
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.needsUpdate = true;
  const breath = { value: 0 },
    shoulders = { value: 0 };
  const geometry = chest();
  const surface = new ShaderMaterial({
    uniforms: { atlas: { value: texture }, breath, shoulders },
    transparent: true,
    depthWrite: false,
    depthTest: false,
    vertexShader: `
      uniform float breath, shoulders;
      varying vec2 coord;
      void main(){
        coord = uv;
        vec3 p = position;
        float lateral = smoothstep(0.055,0.18,abs(p.x));
        float ribs = exp(-pow(abs(uv.y-0.47)*3.1,2.0)) * (1.0-0.7*lateral);
        float clavicle = (1.0-smoothstep(0.21,0.66,uv.y))*lateral;
        // The sternum lifts and expands anteriorly. The shoulders follow,
        // with a smaller and delayed displacement. Keep the lower edge fixed.
        p.z += breath * 0.005 * ribs;
        p.y += breath * (0.0038*ribs+0.0007*(1.0-uv.y)) + shoulders*0.0026*clavicle;
        p.x += sign(p.x) * (0.0016*breath*ribs + 0.0007*shoulders*clavicle);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p,1.0);
      }`,
    fragmentShader: `
      uniform sampler2D atlas;
      varying vec2 coord;
      void main(){
        vec3 c = texture2D(atlas,coord).rgb;
        // Only the outside of the shoulders touches the grey studio wall.
        float edge = smoothstep(0.19,0.29,abs(coord.x-0.5));
        float wall = smoothstep(0.27,0.51,min(c.r,min(c.g,c.b)));
        float alpha = (1.0-edge*wall)*smoothstep(0.0,0.045,coord.y);
        gl_FragColor = vec4(c,alpha);
      }`,
  });
  const mesh = new Mesh(geometry, surface);
  mesh.position.copy(viewer.camera.position);
  mesh.quaternion.copy(viewer.camera.quaternion);
  viewer.threeScene.add(mesh);
  // Fade out only the unfinished lower splats. Keep the existing per-eye
  // occlusion and premultiplication of the pinned Gaussian renderer.
  const splat = viewer.splatMesh.material;
  const source = splat.fragmentShader;
  const vertex = splat.vertexShader;
  const eyes = eyeMaterial(vertex, source);
  const drive = scan ? new Vector3() : null;
  splat.vertexShader = scan ? scanVertex(eyes.vertex) : eyes.vertex;
  if (drive) splat.uniforms.masterScan = { value: drive };
  const size = { value: 1 };
  const from = (0.54 + (486 / 900 - 0.5) * 0.62 - bustCrop.centerY) / bustCrop.height + 0.5;
  // Fade over the same 64 source pixels regardless of the camera crop.
  const to = from + (64 / 900) * (0.62 / bustCrop.height);
  splat.uniforms.masterHeight = size;
  splat.fragmentShader =
    'uniform float masterHeight;\n' +
    eyes.fragment.replace(
      /}\s*$/,
      `
    gl_FragColor.a *= 1.0 - smoothstep(${from}, ${to}, 1.0-gl_FragCoord.y/masterHeight);
  }`,
    );
  splat.needsUpdate = true;
  const releaseDetail = mountDetail(viewer);
  return {
    move(lift: number, follow: number, weights?: Record<string, number>) {
      drive?.set(
        weights?.mouthSmileLeft ?? 0,
        weights?.mouthSmileRight ?? 0,
        weights?.browInnerUp ?? 0,
      );
      size.value = viewer.renderer.domElement.height;
      breath.value = lift;
      shoulders.value = follow;
    },
    dispose() {
      releaseDetail();
      viewer.threeScene.remove(mesh);
      splat.fragmentShader = source;
      splat.vertexShader = vertex;
      splat.needsUpdate = true;
      delete splat.uniforms.masterHeight;
      if (drive) delete splat.uniforms.masterScan;
      geometry.dispose();
      surface.dispose();
      texture.dispose();
    },
  };
}
