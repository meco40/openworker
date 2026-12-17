import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  BufferAttribute,
  BufferGeometry,
  DirectionalLight,
  DoubleSide,
  DynamicDrawUsage,
  HemisphereLight,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  Uint16BufferAttribute,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { facePositions, surfaceTriangles, surfaceVertices } from './faceGeometry';
import type { Frame } from './scan';
import { Icon } from './Icon';
import s from './Creator.module.css';

const turn = Math.PI / 12;
const actions = [
  ['left', 'Links drehen', (camera: OrbitControls) => camera.rotateLeft(turn)],
  ['arrow', 'Rechts drehen', (camera: OrbitControls) => camera.rotateLeft(-turn)],
  ['up', 'Nach oben drehen', (camera: OrbitControls) => camera.rotateUp(turn)],
  ['down', 'Nach unten drehen', (camera: OrbitControls) => camera.rotateUp(-turn)],
  ['minus', 'Verkleinern', (camera: OrbitControls) => camera.dollyOut(0.8)],
  ['plus', 'Vergrößern', (camera: OrbitControls) => camera.dollyIn(0.8)],
  ['reset', '3D-Ansicht zurücksetzen', (camera: OrbitControls) => camera.reset()],
] as const;

type RendererState = 'loading' | 'ready' | 'unavailable' | 'lost';

export function FaceMesh({ frame, aspect, wire }: { frame: Frame; aspect: number; wire: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const orbit = useRef<OrbitControls | null>(null);
  const view = useRef<((xyz: Float32Array | undefined, show: boolean) => void) | undefined>(
    undefined,
  );
  const [state, setState] = useState<RendererState>('loading');
  const xyz = useMemo(() => facePositions(frame, aspect), [frame, aspect]);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const disposers: (() => void)[] = [];
    let closed = false;
    let lost = false;
    let failed = false;
    function cleanup() {
      if (closed) return;
      closed = true;
      view.current = undefined;
      orbit.current = null;
      for (const dispose of disposers.reverse()) dispose();
    }

    // Create GPU resources outside the effect setup. StrictMode can cancel
    // the first setup without attaching a second renderer to the same canvas.
    const setup = window.setTimeout(() => {
      try {
        const context = canvas.getContext('webgl2', { antialias: true, alpha: true });
        if (!context) throw Error('WebGL 2 fehlt');
        const renderer = new WebGLRenderer({ canvas, context, antialias: true, alpha: true });
        disposers.push(() => renderer.dispose());
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        const scene = new Scene();
        const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 100);
        camera.position.z = 5;
        const controls = new OrbitControls(camera, canvas);
        disposers.push(() => controls.dispose());
        controls.enablePan = false;
        controls.minZoom = 0.5;
        controls.maxZoom = 6;
        const geometry = new BufferGeometry();
        disposers.push(() => geometry.dispose());
        geometry.setIndex(new Uint16BufferAttribute(surfaceTriangles, 1));
        const coords = new BufferAttribute(new Float32Array(surfaceVertices * 3), 3);
        coords.setUsage(DynamicDrawUsage);
        geometry.setAttribute('position', coords);
        const material = new MeshStandardMaterial({
          color: 0xb5c4c9,
          roughness: 0.65,
          side: DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        });
        disposers.push(() => material.dispose());
        const wireframe = new MeshBasicMaterial({
          color: 0x5fffc4,
          wireframe: true,
          transparent: true,
          opacity: 0.6,
        });
        disposers.push(() => wireframe.dispose());
        const face = new Mesh(geometry, material);
        const lines = new Mesh(geometry, wireframe);
        face.visible = lines.visible = false;
        const light = new DirectionalLight(0xfffaf0, 2.4);
        light.position.set(-2, 3, 3);
        scene.add(face, lines, light, new HemisphereLight(0xe4faff, 0x263646, 1.3));
        const draw = () => {
          if (closed || lost || failed || canvas.hidden) return;
          try {
            renderer.render(scene, camera);
          } catch {
            failed = true;
            setState('unavailable');
          }
        };
        controls.addEventListener('change', draw);
        disposers.push(() => controls.removeEventListener('change', draw));
        let bufferWidth = 0;
        let bufferHeight = 0;
        const resize = () => {
          if (closed || lost || failed || canvas.hidden) return;
          const { clientWidth: w, clientHeight: h } = canvas;
          if (!w || !h) return;
          try {
            if (w !== bufferWidth || h !== bufferHeight) {
              const ratio = w / h;
              camera.left = -Math.max(1, ratio);
              camera.right = -camera.left;
              camera.top = Math.max(1, 1 / ratio);
              camera.bottom = -camera.top;
              camera.updateProjectionMatrix();
              renderer.setSize(w, h, false);
              bufferWidth = w;
              bufferHeight = h;
            }
            draw();
          } catch {
            failed = true;
            setState('unavailable');
          }
        };
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(resize);
          disposers.push(() => observer.disconnect());
          observer.observe(canvas);
        } else {
          window.addEventListener('resize', resize);
          disposers.push(() => window.removeEventListener('resize', resize));
        }
        const onLost = (event: Event) => {
          event.preventDefault();
          lost = true;
          setState('lost');
        };
        const onRestored = () => {
          lost = failed = false;
          bufferWidth = bufferHeight = 0;
          setState('ready');
        };
        canvas.addEventListener('webglcontextlost', onLost);
        canvas.addEventListener('webglcontextrestored', onRestored);
        disposers.push(() => {
          canvas.removeEventListener('webglcontextlost', onLost);
          canvas.removeEventListener('webglcontextrestored', onRestored);
        });
        orbit.current = controls;
        let previous: Float32Array | undefined;
        view.current = (positions, show) => {
          face.visible = !!positions;
          lines.visible = !!positions && show;
          if (!positions || lost || failed) return;
          // Update the complete geometry together, never partly overwrite a mesh.
          // Toggling the wireframe does not rebuild vertices or reset the camera.
          if (positions !== previous) {
            coords.array.set(positions);
            geometry.center();
            geometry.computeBoundingSphere();
            geometry.computeVertexNormals();
            const scale = 0.87 / Math.max(0.001, geometry.boundingSphere!.radius);
            face.scale.setScalar(scale);
            lines.scale.setScalar(scale);
            coords.needsUpdate = true;
            previous = positions;
          }
          resize();
        };
        setState('ready');
      } catch {
        cleanup();
        setState('unavailable');
      }
    }, 0);
    return () => {
      window.clearTimeout(setup);
      cleanup();
    };
  }, []);
  useLayoutEffect(() => {
    view.current?.(xyz, wire);
  }, [xyz, wire, state]);

  const ready = state === 'ready' && !!xyz;
  return (
    <>
      <canvas ref={ref} hidden={!ready} aria-label="Gesichtsnetz mit geschätzter Tiefe" />
      {ready ? (
        <>
          <span title="Eine Messung, keine metrische Tiefe.">Einzelmessung · relative Tiefe</span>
          <strong>Ziehen zum Drehen · Scrollen zum Zoomen</strong>
          <fieldset className={s.meshTools} aria-label="3D-Ansicht">
            {actions.map(([icon, label, action]) => (
              <button
                key={icon}
                type="button"
                aria-label={label}
                title={label}
                onClick={() => {
                  if (orbit.current) action(orbit.current);
                }}
              >
                <Icon name={icon} />
              </button>
            ))}
          </fieldset>
        </>
      ) : (
        <p>
          {!xyz
            ? 'Kein vollständiges Gesichtsnetz an dieser Stelle. Wähle eine andere Messung.'
            : state === 'lost'
              ? 'Die 3D-Ansicht wartet auf die Wiederherstellung von WebGL.'
              : state === 'unavailable'
                ? 'Für die 3D-Ansicht wird funktionsfähiges WebGL 2 benötigt.'
                : '3D-Netz wird vorbereitet …'}
        </p>
      )}
    </>
  );
}
