export const AVATAR_LIMITS = {
  fileBytes: 32 * 1024 * 1024,
  jsonBytes: 2 * 1024 * 1024,
  textureBytes: 8 * 1024 * 1024,
  textureDimension: 4096,
  texturePixels: 16 * 1024 * 1024,
  images: 24,
  textures: 32,
  materials: 32,
  nodes: 512,
  joints: 256,
  meshes: 64,
  primitives: 96,
  accessors: 4096,
  bufferViews: 4096,
  vertices: 200_000,
  triangles: 300_000,
  morphTargets: 128,
  morphVertices: 3_000_000,
  depth: 64,
} as const;

export const REQUIRED_BONES = [
  'Armature',
  'Hips',
  'Spine',
  'Spine1',
  'Spine2',
  'Neck',
  'Head',
  'LeftShoulder',
  'LeftArm',
  'LeftForeArm',
  'LeftHand',
  'RightShoulder',
  'RightArm',
  'RightForeArm',
  'RightHand',
  'LeftUpLeg',
  'LeftLeg',
  'LeftFoot',
  'RightUpLeg',
  'RightLeg',
  'RightFoot',
] as const;

export const REQUIRED_CHANNELS = [
  'viseme_aa',
  'viseme_E',
  'viseme_I',
  'viseme_O',
  'viseme_U',
  'viseme_PP',
  'viseme_SS',
  'viseme_TH',
  'viseme_DD',
  'viseme_FF',
  'viseme_kk',
  'viseme_nn',
  'viseme_RR',
  'viseme_CH',
  'viseme_sil',
  'jawOpen',
  'eyeBlinkLeft',
  'eyeBlinkRight',
] as const;

export const OPTIONAL_CHANNELS = [
  'browInnerUp',
  'browDownLeft',
  'browDownRight',
  'browOuterUpLeft',
  'browOuterUpRight',
  'eyeLookUpLeft',
  'eyeLookUpRight',
  'eyeLookDownLeft',
  'eyeLookDownRight',
  'mouthSmileLeft',
  'mouthSmileRight',
  'mouthFrownLeft',
  'mouthFrownRight',
  'mouthPucker',
  'mouthFunnel',
  'cheekPuff',
] as const;

export interface AvatarInspection {
  vertices: number;
  triangles: number;
  joints: number;
  texturePixels: number;
  channels: string[];
  missingChannels: string[];
}

type JsonObject = Record<string, unknown>;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function object(value: unknown, label: string): JsonObject {
  ensure(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    `${label} ist ungültig.`,
  );
  return value as JsonObject;
}

function list(value: unknown, max: number, label: string): unknown[] {
  ensure(Array.isArray(value) && value.length <= max, `${label} fehlt oder ist zu groß.`);
  return value;
}

function entries(value: unknown, max: number, label: string): JsonObject[] {
  return list(value, max, label).map((entry) => object(entry, label));
}

function integer(value: unknown, max: number, label: string, min = 0): number {
  ensure(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max,
    `${label} liegt außerhalb des erlaubten Bereichs.`,
  );
  return value;
}

function ref<T>(items: readonly T[], value: unknown, label: string): T {
  return items[integer(value, items.length - 1, label)]!;
}

function vector(value: unknown, length: number, label: string, limit = 10000): number[] {
  const values = list(value, length, label);
  ensure(
    values.length === length &&
      values.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= limit),
    `${label} enthält ungültige Werte.`,
  );
  return values as number[];
}

function checkJson(root: JsonObject) {
  const stack: Array<[unknown, number]> = [[root, 0]];
  let count = 0;

  while (stack.length) {
    const [value, depth] = stack.pop()!;
    ensure(depth <= 32 && ++count <= 150_000, 'Die GLB-Struktur ist zu komplex.');

    if (typeof value === 'number') {
      ensure(Number.isFinite(value), 'Ungültige Zahl in der GLB-Datei.');
    }

    if (!value || typeof value !== 'object') continue;

    for (const [key, child] of Object.entries(value)) {
      ensure(
        !['uri', 'url', 'extensions', '__proto__', 'prototype', 'constructor'].includes(key),
        `Nicht erlaubte Ressource oder Erweiterung (${key}).`,
      );
      stack.push([child, depth + 1]);
    }
  }

  for (const key of ['extensionsUsed', 'extensionsRequired', 'animations', 'cameras']) {
    if (root[key] !== undefined) list(root[key], 0, key);
  }
}

function readGlb(data: ArrayBuffer) {
  ensure(
    data.byteLength >= 48 && data.byteLength <= AVATAR_LIMITS.fileBytes,
    'Die GLB-Datei muss vollständig und höchstens 32 MiB groß sein.',
  );

  const view = new DataView(data);
  const u32 = (offset: number) => view.getUint32(offset, true);

  ensure(
    u32(0) === 0x46546c67 && u32(4) === 2 && u32(8) === data.byteLength,
    'Keine gültige GLB-2.0-Datei.',
  );

  const jsonLength = u32(12);
  const binaryHeader = 20 + jsonLength;

  ensure(
    u32(16) === 0x4e4f534a &&
      jsonLength > 0 &&
      jsonLength % 4 === 0 &&
      jsonLength <= AVATAR_LIMITS.jsonBytes &&
      binaryHeader + 8 <= data.byteLength,
    'Ungültiger GLB-JSON-Block.',
  );

  const binaryLength = u32(binaryHeader);
  const binaryOffset = binaryHeader + 8;

  ensure(
    u32(binaryHeader + 4) === 0x004e4942 &&
      binaryLength > 0 &&
      binaryLength % 4 === 0 &&
      binaryOffset + binaryLength === data.byteLength,
    'Genau ein eingebetteter Binärblock ist erforderlich.',
  );

  let root: JsonObject;

  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(
      new Uint8Array(data, 20, jsonLength),
    );
    root = object(JSON.parse(json), 'GLB');
  } catch {
    throw new Error('Die GLB-Metadaten sind nicht lesbar.');
  }

  checkJson(root);
  ensure(object(root.asset, 'Asset').version === '2.0', 'Nur glTF 2.0 wird unterstützt.');

  const buffers = entries(root.buffers, 1, 'Binärpuffer');
  ensure(buffers.length === 1, 'Ein eingebetteter Binärpuffer ist erforderlich.');

  const length = integer(buffers[0]!.byteLength, binaryLength, 'Puffergröße', 1);
  ensure(binaryLength - length <= 3, 'Die deklarierte Puffergröße stimmt nicht.');

  return { root, binary: new DataView(data, binaryOffset, length) };
}

function imageDimensions(bytes: DataView, mime: unknown) {
  if (mime === 'image/png') {
    ensure(
      bytes.byteLength >= 33 &&
        bytes.getUint32(0) === 0x89504e47 &&
        bytes.getUint32(4) === 0x0d0a1a0a &&
        bytes.getUint32(8) === 13 &&
        bytes.getUint32(12) === 0x49484452,
      'Ungültige PNG-Textur.',
    );

    const width = bytes.getUint32(16);
    const height = bytes.getUint32(20);
    let offset = 8;
    let hasData = false;
    let ended = false;

    while (offset + 12 <= bytes.byteLength) {
      const length = bytes.getUint32(offset);
      const type = bytes.getUint32(offset + 4);
      ensure(offset + length + 12 <= bytes.byteLength, 'Unvollständige PNG-Textur.');
      ensure(
        type !== 0x6163544c &&
          type !== 0x6663544c &&
          type !== 0x66644154 &&
          (type !== 0x49484452 || offset === 8),
        'Animierte oder mehrdeutige PNG-Texturen sind nicht erlaubt.',
      );
      if (type === 0x49444154) hasData = true;
      offset += length + 12;
      if (type === 0x49454e44) {
        ended = length === 0 && offset === bytes.byteLength;
        break;
      }
    }

    ensure(hasData && ended, 'Unvollständige PNG-Textur.');
    return { width, height };
  }

  ensure(
    mime === 'image/jpeg' &&
      bytes.byteLength >= 12 &&
      bytes.getUint16(0) === 0xffd8 &&
      bytes.getUint16(bytes.byteLength - 2) === 0xffd9,
    'Nur eingebettete PNG- und JPEG-Texturen sind erlaubt.',
  );

  let offset = 2;

  while (offset + 4 <= bytes.byteLength) {
    ensure(bytes.getUint8(offset++) === 0xff, 'Ungültiger JPEG-Marker.');
    while (offset < bytes.byteLength && bytes.getUint8(offset) === 0xff) offset++;
    ensure(offset + 3 <= bytes.byteLength, 'Unvollständige JPEG-Textur.');

    const marker = bytes.getUint8(offset++);
    const length = bytes.getUint16(offset);

    ensure(length >= 2 && offset + length <= bytes.byteLength, 'Ungültiger JPEG-Block.');

    if (marker === 0xc0 || marker === 0xc2) {
      ensure(length >= 8 && bytes.getUint8(offset + 2) === 8, 'Ungültige JPEG-Farbtiefe.');
      return {
        height: bytes.getUint16(offset + 3),
        width: bytes.getUint16(offset + 5),
      };
    }

    ensure(
      marker !== 0xda && marker !== 0xd9 && !(marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4),
      'Nicht unterstützte JPEG-Kompression.',
    );

    offset += length;
  }

  throw new Error('JPEG-Abmessungen fehlen.');
}

const COMPONENT_BYTES = new Map([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4],
]);

const COMPONENT_COUNTS = new Map([
  ['SCALAR', 1],
  ['VEC2', 2],
  ['VEC3', 3],
  ['VEC4', 4],
  ['MAT4', 16],
]);

export function validateAvatar(data: ArrayBuffer): AvatarInspection {
  const { root, binary } = readGlb(data);
  const limits = AVATAR_LIMITS;

  const views = entries(root.bufferViews, limits.bufferViews, 'Pufferansichten').map((view) => {
    ensure(view.buffer === 0, 'Fremder Binärpuffer.');
    const offset = integer(view.byteOffset ?? 0, binary.byteLength, 'Pufferposition');
    const length = integer(view.byteLength, binary.byteLength - offset, 'Pufferlänge', 1);
    const stride =
      view.byteStride === undefined ? 0 : integer(view.byteStride, 252, 'Schrittweite', 4);
    ensure(stride % 4 === 0, 'Ungültige Schrittweite.');
    return { offset, length, stride };
  });

  let texturePixels = 0;
  const images = entries(root.images ?? [], limits.images, 'Texturen').map((image) => {
    const view = ref(views, image.bufferView, 'Texturpuffer');
    ensure(
      view.stride === 0 && view.length <= limits.textureBytes,
      'Eine Textur darf höchstens 8 MiB groß sein.',
    );

    const dimensions = imageDimensions(
      new DataView(data, binary.byteOffset + view.offset, view.length),
      image.mimeType,
    );

    const width = integer(dimensions.width, limits.textureDimension, 'Texturbreite', 1);
    const height = integer(dimensions.height, limits.textureDimension, 'Texturhöhe', 1);
    texturePixels += width * height;
    ensure(texturePixels <= limits.texturePixels, 'Die Texturen überschreiten das Pixelbudget.');
    return width * height;
  });

  const samplers = entries(root.samplers ?? [], limits.textures, 'Texturfilter');
  const textures = entries(root.textures ?? [], limits.textures, 'Texturzuordnungen');
  let sampledPixels = 0;

  for (const texture of textures) {
    sampledPixels += ref(images, texture.source, 'Texturquelle');
    ensure(sampledPixels <= limits.texturePixels, 'Zu viele Texturinstanzen.');
    if (texture.sampler !== undefined) ref(samplers, texture.sampler, 'Texturfilter');
  }

  const materials = entries(root.materials ?? [], limits.materials, 'Materialien');

  for (const material of materials) {
    const pbr = object(material.pbrMetallicRoughness ?? {}, 'Material');
    for (const value of [
      material.normalTexture,
      material.occlusionTexture,
      material.emissiveTexture,
      pbr.baseColorTexture,
      pbr.metallicRoughnessTexture,
    ]) {
      if (value === undefined) continue;
      const info = object(value, 'Materialtextur');
      ref(textures, info.index, 'Materialtextur');
      integer(info.texCoord ?? 0, 1, 'UV-Kanal');
    }

    if (pbr.baseColorFactor !== undefined) vector(pbr.baseColorFactor, 4, 'Grundfarbe', 1);
    if (material.emissiveFactor !== undefined) vector(material.emissiveFactor, 3, 'Leuchtfarbe', 1);
  }

  let accessorBytes = 0;

  const accessors = entries(root.accessors, limits.accessors, 'Datenfelder').map((field) => {
    ensure(field.sparse === undefined, 'Sparse-Datenfelder werden nicht unterstützt.');

    const view = ref(views, field.bufferView, 'Datenpuffer');
    const component = integer(field.componentType, 5126, 'Komponententyp');
    const bytes = COMPONENT_BYTES.get(component);
    const type = field.type;
    ensure(typeof type === 'string', 'Ungültiger Datentyp.');
    const size = COMPONENT_COUNTS.get(type);
    ensure(bytes && size, 'Nicht unterstütztes Datenformat.');

    const count = integer(field.count, limits.triangles * 3, 'Elementzahl', 1);
    const offset = integer(field.byteOffset ?? 0, view.length, 'Datenposition');
    const stride = view.stride || bytes * size;
    const start = view.offset + offset;

    ensure(
      start % bytes === 0 &&
        stride >= bytes * size &&
        stride % bytes === 0 &&
        offset + (count - 1) * stride + size * bytes <= view.length,
      'Datenfeld überschreitet seinen Binärpuffer.',
    );

    accessorBytes += count * size * bytes;
    ensure(accessorBytes <= 96 * 1024 * 1024, 'Das Geometriebudget ist überschritten.');

    if (field.min !== undefined) vector(field.min, size, 'Minimalwerte', 1e9);
    if (field.max !== undefined) vector(field.max, size, 'Maximalwerte', 1e9);
    ensure(
      field.normalized === undefined || typeof field.normalized === 'boolean',
      'Ungültige Normalisierung.',
    );

    const read = (index: number, channel = 0) => {
      const position = start + stride * index + bytes * channel;
      switch (component) {
        case 5120:
          return binary.getInt8(position);
        case 5121:
          return binary.getUint8(position);
        case 5122:
          return binary.getInt16(position, true);
        case 5123:
          return binary.getUint16(position, true);
        case 5125:
          return binary.getUint32(position, true);
        default:
          return binary.getFloat32(position, true);
      }
    };

    if (component === 5126) {
      ensure(!field.normalized, 'Fließkommazahlen dürfen nicht normalisiert sein.');
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < size; c++) {
          const value = read(i, c);
          ensure(Number.isFinite(value) && Math.abs(value) <= 10000, 'Ungültige Geometriedaten.');
        }
      }
    }

    return { count, component, type, read, normalized: field.normalized === true, stride, bytes };
  });

  const nodes = entries(root.nodes, limits.nodes, 'Skelettknoten');
  const scenes = entries(root.scenes, 1, 'Szenen');
  const scene = ref(scenes, root.scene ?? 0, 'Aktive Szene');
  const parents = new Map<number, number>();
  const visited = new Set<number>();
  const named = new Map<string, number>();
  const requiredNames = new Set<string>(REQUIRED_BONES);

  function visit(index: number, parent: number, depth: number) {
    ensure(
      depth <= limits.depth && !visited.has(index),
      'Zyklisches oder mehrfach verwendetes Rig.',
    );
    visited.add(index);
    parents.set(index, parent);

    const node = ref(nodes, index, 'Skelettknoten');

    if (node.name !== undefined) {
      ensure(
        typeof node.name === 'string' &&
          node.name.length <= 160 &&
          !['__proto__', 'prototype', 'constructor'].includes(node.name),
        'Ungültiger Knotenname.',
      );

      if (requiredNames.has(node.name)) {
        ensure(!named.has(node.name), `Doppelter Skelettknoten: ${node.name}.`);
        named.set(node.name, index);
      }
    }

    ensure(node.camera === undefined, 'Eingebettete Kameras sind nicht erlaubt.');

    if (node.matrix !== undefined) {
      ensure(
        node.translation === undefined && node.rotation === undefined && node.scale === undefined,
        'Mehrdeutige Knotentransformation.',
      );
      vector(node.matrix, 16, 'Knotenmatrix');
    }

    if (node.translation !== undefined) vector(node.translation, 3, 'Position');
    if (node.scale !== undefined) {
      const scale = vector(node.scale, 3, 'Skalierung', 100);
      ensure(
        scale.every((v) => Math.abs(v) >= 0.0001),
        'Ungültige Skalierung.',
      );
    }
    if (node.rotation !== undefined) {
      const rotation = vector(node.rotation, 4, 'Rotation', 1.001);
      ensure(Math.abs(Math.hypot(...rotation) - 1) < 0.01, 'Ungültige Rotation.');
    }

    for (const child of list(node.children ?? [], limits.nodes, 'Kindknoten')) {
      visit(integer(child, nodes.length - 1, 'Kindknoten'), index, depth + 1);
    }
  }

  for (const rootIndex of list(scene.nodes, limits.nodes, 'Szenenknoten')) {
    visit(integer(rootIndex, nodes.length - 1, 'Szenenknoten'), -1, 0);
  }

  ensure(visited.size === nodes.length, 'Die Datei enthält ungenutzte Knoten.');

  const missingBones = REQUIRED_BONES.filter((bone) => !named.has(bone));
  ensure(!missingBones.length, `Fehlende Knochen: ${missingBones.join(', ')}.`);

  const chains = [
    ['Armature', 'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head'],
    ['Spine2', 'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand'],
    ['Spine2', 'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand'],
    ['Hips', 'LeftUpLeg', 'LeftLeg', 'LeftFoot'],
    ['Hips', 'RightUpLeg', 'RightLeg', 'RightFoot'],
  ];

  for (const chain of chains) {
    for (let i = 1; i < chain.length; i++) {
      let parent = parents.get(named.get(chain[i]!)!) ?? -1;
      const expected = named.get(chain[i - 1]!)!;
      while (parent !== -1 && parent !== expected) parent = parents.get(parent) ?? -1;
      ensure(parent === expected, `Falsche Knochenhierarchie bei ${chain[i]}.`);
    }
  }

  const skins = entries(root.skins, 16, 'Skelettbindungen').map((skin) => {
    const joints = list(skin.joints, limits.joints, 'Gelenke').map((joint) =>
      integer(joint, nodes.length - 1, 'Gelenk'),
    );

    ensure(joints.length > 0 && new Set(joints).size === joints.length, 'Ungültige Gelenkliste.');
    if (skin.skeleton !== undefined) ref(nodes, skin.skeleton, 'Skelettwurzel');

    if (skin.inverseBindMatrices !== undefined) {
      const matrices = ref(accessors, skin.inverseBindMatrices, 'Bindematrizen');
      ensure(
        matrices.type === 'MAT4' && matrices.component === 5126 && matrices.count === joints.length,
        'Die Bindematrizen passen nicht zum Skelett.',
      );
    }

    return joints;
  });

  const meshes = entries(root.meshes, limits.meshes, 'Geometrien');
  const usedMeshes = new Set<number>();
  const usedJoints = new Set<number>();
  const channels = new Set<string>();
  let vertices = 0;
  let triangles = 0;
  let morphVertices = 0;
  let primitives = 0;

  for (const node of nodes) {
    if (node.mesh === undefined) {
      ensure(node.skin === undefined, 'Skelettbindung ohne Geometrie.');
      continue;
    }

    const meshIndex = integer(node.mesh, meshes.length - 1, 'Geometrie');
    usedMeshes.add(meshIndex);
    const mesh = meshes[meshIndex]!;
    const joints = node.skin === undefined ? undefined : ref(skins, node.skin, 'Skelettbindung');
    const extras = object(mesh.extras ?? {}, 'Geometriemetadaten');
    const names = list(extras.targetNames ?? [], limits.morphTargets, 'Gesichtskanäle');

    ensure(
      names.every(
        (name) =>
          typeof name === 'string' &&
          /^[\w .:-]{1,100}$/.test(name) &&
          !['__proto__', 'prototype', 'constructor'].includes(name),
      ) && new Set(names).size === names.length,
      'Ungültige oder doppelte Gesichtskanäle.',
    );

    for (const weights of [mesh.weights, node.weights]) {
      if (weights !== undefined) vector(weights, names.length, 'Neutrale Gesichtspose', 1);
    }

    const parts = entries(mesh.primitives, limits.primitives, 'Geometrieabschnitte');
    ensure(parts.length > 0, 'Leere Geometrie.');

    for (const part of parts) {
      ensure(++primitives <= limits.primitives, 'Zu viele Geometrieabschnitte.');
      ensure((part.mode ?? 4) === 4, 'Nur Dreiecksgeometrie wird unterstützt.');
      if (part.material !== undefined) ref(materials, part.material, 'Material');

      const attributes = object(part.attributes, 'Vertexattribute');
      const position = ref(accessors, attributes.POSITION, 'Positionen');

      ensure(
        position.type === 'VEC3' && position.component === 5126,
        'Ungültiges Positionsformat.',
      );

      vertices += position.count;
      ensure(vertices <= limits.vertices, 'Mehr als 200.000 Vertices.');

      for (const [key, index] of Object.entries(attributes)) {
        ensure(
          /^(POSITION|NORMAL|TANGENT|TEXCOORD_[01]|COLOR_0|JOINTS_0|WEIGHTS_0)$/.test(key),
          `Nicht unterstütztes Vertexattribut: ${key}.`,
        );

        const attribute = ref(accessors, index, key);
        ensure(attribute.count === position.count, 'Unterschiedliche Vertexzahlen.');

        if (key === 'NORMAL' || key === 'TANGENT') {
          ensure(
            attribute.component === 5126 && attribute.type === (key === 'NORMAL' ? 'VEC3' : 'VEC4'),
            'Ungültige Normalen oder Tangenten.',
          );
        }

        if (key.startsWith('TEXCOORD_')) {
          ensure(attribute.type === 'VEC2', 'Ungültige UV-Koordinaten.');
        }

        if (key === 'COLOR_0') {
          ensure(['VEC3', 'VEC4'].includes(attribute.type), 'Ungültige Vertexfarben.');
        }
      }

      if (joints) {
        const jointData = ref(accessors, attributes.JOINTS_0, 'Gelenkzuordnung');
        const weights = ref(accessors, attributes.WEIGHTS_0, 'Gelenkgewichte');

        ensure(
          jointData.type === 'VEC4' &&
            [5121, 5123].includes(jointData.component) &&
            !jointData.normalized &&
            weights.type === 'VEC4' &&
            (weights.component === 5126 ||
              ([5121, 5123].includes(weights.component) && weights.normalized)),
          'Ungültige Skelettgewichte.',
        );

        const divisor = weights.component === 5121 ? 255 : weights.component === 5123 ? 65535 : 1;

        for (let i = 0; i < position.count; i++) {
          let sum = 0;
          for (let c = 0; c < 4; c++) {
            const joint = ref(joints, jointData.read(i, c), 'Gelenkindex');
            const weight = weights.read(i, c) / divisor;
            ensure(weight >= 0 && weight <= 1, 'Ungültiges Gelenkgewicht.');
            if (weight > 0) usedJoints.add(joint);
            sum += weight;
          }
          ensure(Math.abs(sum - 1) <= 0.025, 'Gelenkgewichte ergeben nicht 100 Prozent.');
        }
      } else {
        ensure(
          attributes.JOINTS_0 === undefined && attributes.WEIGHTS_0 === undefined,
          'Gelenkdaten ohne Skelettbindung.',
        );
      }

      let indexCount = position.count;

      if (part.indices !== undefined) {
        const indices = ref(accessors, part.indices, 'Dreiecksindizes');
        ensure(
          indices.type === 'SCALAR' &&
            [5121, 5123, 5125].includes(indices.component) &&
            !indices.normalized &&
            indices.stride === indices.bytes,
          'Ungültige Dreiecksindizes.',
        );

        indexCount = indices.count;
        ensure(indexCount <= (limits.triangles - triangles) * 3, 'Zu viele Dreiecke.');
        for (let i = 0; i < indexCount; i++) {
          ensure(indices.read(i) < position.count, 'Dreiecksindex außerhalb der Geometrie.');
        }
      }

      ensure(indexCount % 3 === 0, 'Unvollständige Dreiecke.');
      triangles += indexCount / 3;
      ensure(triangles <= limits.triangles, 'Mehr als 300.000 Dreiecke.');

      const targets = entries(part.targets ?? [], limits.morphTargets, 'Morph-Ziele');
      ensure(targets.length === names.length, 'Morph-Ziele und Kanalnamen stimmen nicht überein.');

      morphVertices += targets.length * position.count;
      ensure(morphVertices <= limits.morphVertices, 'Das Morph-Budget ist überschritten.');

      targets.forEach((target, index) => {
        ensure(target.POSITION !== undefined, 'Morph-Ziel ohne Positionsdaten.');

        for (const [key, accessor] of Object.entries(target)) {
          ensure(['POSITION', 'NORMAL', 'TANGENT'].includes(key), 'Ungültiges Morph-Attribut.');
          const delta = ref(accessors, accessor, 'Morph-Daten');
          ensure(
            delta.type === 'VEC3' && delta.component === 5126 && delta.count === position.count,
            'Morph-Daten passen nicht zur Geometrie.',
          );
        }

        if (joints?.includes(named.get('Head')!)) {
          const name = names[index] as string;
          const delta = ref(accessors, target.POSITION, 'Morph-Positionen');
          let moves = false;
          for (let i = 0; i < delta.count && !moves; i++) {
            moves =
              Math.abs(delta.read(i, 0)) > 1e-8 ||
              Math.abs(delta.read(i, 1)) > 1e-8 ||
              Math.abs(delta.read(i, 2)) > 1e-8;
          }
          if (moves || name === 'viseme_sil') channels.add(name);
        }
      });
    }
  }

  ensure(usedMeshes.size === meshes.length && triangles > 0, 'Leere oder ungenutzte Geometrie.');

  const unbound = REQUIRED_BONES.filter(
    (bone) => bone !== 'Armature' && !skins.some((skin) => skin.includes(named.get(bone)!)),
  );
  ensure(!unbound.length, `Ungebundene Knochen: ${unbound.join(', ')}.`);
  ensure(
    usedJoints.has(named.get('Head')!) && usedJoints.has(named.get('Hips')!),
    'Kopf und Hüfte müssen die Geometrie tatsächlich verformen.',
  );

  const missing = REQUIRED_CHANNELS.filter((channel) => !channels.has(channel));
  ensure(!missing.length, `Fehlende oder leere Gesichtskanäle: ${missing.join(', ')}.`);

  return {
    vertices,
    triangles,
    joints: usedJoints.size,
    texturePixels,
    channels: [...channels].sort(),
    missingChannels: OPTIONAL_CHANNELS.filter((channel) => !channels.has(channel)),
  };
}

export async function inspectAvatarFile(file: Blob) {
  ensure(
    file.size > 0 && file.size <= AVATAR_LIMITS.fileBytes,
    'Die GLB-Datei darf höchstens 32 MiB groß sein.',
  );

  const bytes = await file.arrayBuffer();
  const inspection = validateAvatar(bytes);

  ensure(
    globalThis.crypto?.subtle,
    'Für die Versionsprüfung ist HTTPS oder localhost erforderlich.',
  );

  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

  return {
    hash,
    inspection,
    blob: new Blob([bytes], { type: 'model/gltf-binary' }),
  };
}
