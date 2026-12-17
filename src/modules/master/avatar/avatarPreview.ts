import {
  AmbientLight,
  Bone,
  Box3,
  DirectionalLight,
  Mesh,
  PerspectiveCamera,
  Scene,
  SkinnedMesh,
  SRGBColorSpace,
  Texture,
  Vector3,
  WebGLRenderer,
  type BufferGeometry,
  type Material,
  type Object3D,
  type Skeleton,
} from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { AvatarCalibration } from './avatarProfile';
import { REQUIRED_BONES, REQUIRED_CHANNELS, type AvatarInspection } from './validateAvatar';

function disposeModel(root: Object3D) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<Skeleton>();
  const bitmaps = new Set<ImageBitmap>();

  root.traverse((node) => {
    if (!(node instanceof Mesh)) return;

    geometries.add(node.geometry);
    if (node instanceof SkinnedMesh && node.skeleton) skeletons.add(node.skeleton);

    const assigned: Material[] = Array.isArray(node.material) ? node.material : [node.material];

    for (const material of assigned) {
      if (materials.has(material)) continue;
      materials.add(material);

      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value);
      }
    }
  });

  for (const texture of textures) {
    if (typeof ImageBitmap !== 'undefined' && texture.image instanceof ImageBitmap) {
      bitmaps.add(texture.image);
    }
    texture.dispose();
  }

  for (const bitmap of bitmaps) bitmap.close();
  for (const skeleton of skeletons) skeleton.dispose();
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();

  root.clear();
}

function measureModel(root: Object3D, inspection: AvatarInspection): AvatarCalibration {
  root.updateMatrixWorld(true);

  const bounds = new Box3().setFromObject(root, true);
  const size = bounds.getSize(new Vector3());

  if (
    bounds.isEmpty() ||
    ![size.x, size.y, size.z].every(Number.isFinite) ||
    size.y < 0.5 ||
    size.y > 3 ||
    size.x < 0.08 ||
    size.x > 4 ||
    size.z < 0.03 ||
    size.z > 3
  ) {
    throw new Error('Die Körpermaße liegen außerhalb des unterstützten Bereichs in Metern.');
  }

  const neutralPose: AvatarCalibration['neutralPose'] = {};
  const available = new Set<string>();
  const eyes: number[] = [];
  let headHeight: number | undefined;

  root.traverse((node) => {
    if (node instanceof Bone) {
      if (REQUIRED_BONES.some((name) => name === node.name)) {
        neutralPose[node.name] = [
          node.quaternion.x,
          node.quaternion.y,
          node.quaternion.z,
          node.quaternion.w,
        ];
      }

      if (node.name === 'Head') {
        headHeight = node.getWorldPosition(new Vector3()).y - bounds.min.y;
      }

      if (/^(LeftEye|RightEye|EyeLeft|EyeRight)$/i.test(node.name)) {
        eyes.push(node.getWorldPosition(new Vector3()).y - bounds.min.y);
      }
    }

    if (!(node instanceof SkinnedMesh)) return;

    node.skeleton.update();

    if (
      node.skeleton.boneMatrices &&
      !node.skeleton.boneMatrices.every((value) => Number.isFinite(value))
    ) {
      throw new Error('Das Skelett enthält ungültige Transformationen.');
    }

    const dictionary = node.morphTargetDictionary;
    const influences = node.morphTargetInfluences;

    if (!dictionary || !influences) return;

    for (const [name, index] of Object.entries(dictionary)) {
      if (
        Number.isInteger(index) &&
        index >= 0 &&
        index < influences.length &&
        Number.isFinite(influences[index])
      ) {
        available.add(name);
      }
    }
  });

  const missingBones = REQUIRED_BONES.filter(
    (name) => name !== 'Armature' && !Object.hasOwn(neutralPose, name),
  );

  if (missingBones.length || headHeight === undefined) {
    throw new Error(`Das geladene Rig ist unvollständig: ${missingBones.join(', ')}.`);
  }

  const missing = REQUIRED_CHANNELS.filter((name) => !available.has(name));
  if (missing.length) {
    throw new Error(`Nicht nutzbare Gesichtskanäle: ${missing.join(', ')}.`);
  }

  const eyeHeight = eyes.length
    ? eyes.reduce((sum, height) => sum + height, 0) / eyes.length
    : headHeight + size.y * 0.045;

  if (!Number.isFinite(eyeHeight) || eyeHeight < size.y * 0.55 || eyeHeight > size.y * 1.05) {
    throw new Error('Die Augenhöhe passt nicht zur Körpergröße.');
  }

  const channelMap = Object.fromEntries(
    inspection.channels.filter((name) => available.has(name)).map((name) => [name, name]),
  );

  return {
    height: size.y,
    width: size.x,
    depth: size.z,
    eyeHeight,
    cameraDistance: (size.y * 0.24) / Math.tan((32 * Math.PI) / 360),
    neutralPose,
    channelMap,
  };
}

export async function createAvatarPreview(
  container: HTMLDivElement,
  blob: Blob,
  inspection: AvatarInspection,
  signal: AbortSignal,
  onFailure: (message: string) => void,
) {
  const scene = new Scene();
  const camera = new PerspectiveCamera(32, 1, 0.01, 20);
  let renderer: WebGLRenderer | undefined;
  let model: Object3D | undefined;
  let observer: ResizeObserver | undefined;
  let disposed = false;

  function contextLost(event: Event) {
    event.preventDefault();
    if (disposed) return;
    dispose();
    onFailure('Die WebGL-Verbindung der Vorschau wurde unterbrochen.');
  }

  function dispose() {
    if (disposed) return;
    disposed = true;

    signal.removeEventListener('abort', dispose);
    observer?.disconnect();

    if (renderer) {
      const canvas = renderer.domElement;
      canvas.removeEventListener('webglcontextlost', contextLost);
      canvas.remove();
      renderer.dispose();
      renderer.forceContextLoss();
    }

    if (model) disposeModel(model);
    scene.clear();
  }

  signal.throwIfAborted();
  signal.addEventListener('abort', dispose, { once: true });

  try {
    const data = await blob.arrayBuffer();
    signal.throwIfAborted();

    const loader = new GLTFLoader();
    const gltf = await loader.parseAsync(data, '');

    if (disposed || signal.aborted) {
      disposeModel(gltf.scene);
      throw new DOMException('Vorschau beendet.', 'AbortError');
    }

    model = gltf.scene;
    const calibration = measureModel(model, inspection);
    const bounds = new Box3().setFromObject(model, true);
    const center = bounds.getCenter(new Vector3());

    scene.add(model, new AmbientLight(0xfff8f2, 1.5));

    const key = new DirectionalLight(0xfff4e8, 2.2);
    key.position.set(2.4, 3.2, 3.4);
    scene.add(key);

    const fill = new DirectionalLight(0xc8dcff, 1.1);
    fill.position.set(-2.8, 1.8, 2.4);
    scene.add(fill);

    try {
      renderer = new WebGLRenderer({
        alpha: true,
        antialias: true,
        powerPreference: 'low-power',
      });
    } catch {
      throw new Error('Für die lokale Vorschau ist WebGL erforderlich.');
    }

    renderer.outputColorSpace = SRGBColorSpace;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);

    const canvas = renderer.domElement;
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', 'Lokale Vorschau des ausgewählten Avatars');
    canvas.addEventListener('webglcontextlost', contextLost);
    container.appendChild(canvas);

    function render() {
      if (disposed || !renderer) return;

      const width = Math.max(1, Math.min(1200, container.clientWidth || 320));
      const height = Math.max(1, Math.min(1200, container.clientHeight || 360));

      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();

      const target = bounds.max.y - calibration.height * 0.21;
      const distance = calibration.cameraDistance * Math.max(1, 0.78 / camera.aspect);

      camera.position.set(center.x, target + calibration.height * 0.025, center.z + distance);
      camera.lookAt(center.x, target, center.z);
      renderer.render(scene, camera);
    }

    render();

    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        try {
          render();
        } catch {
          dispose();
          onFailure('Die Avatarvorschau konnte nicht dargestellt werden.');
        }
      });
      observer.observe(container);
    }

    return { calibration, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
