import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AVATAR_LIMITS,
  OPTIONAL_CHANNELS,
  REQUIRED_BONES,
  REQUIRED_CHANNELS,
  inspectAvatarFile,
  validateAvatar,
} from '@/modules/master/avatar/validateAvatar';

function fixture() {
  const bytes = new ArrayBuffer(4096);
  const views: Array<{ buffer: number; byteOffset: number; byteLength: number }> = [];
  const accessors: Array<{
    bufferView: number;
    componentType: number;
    count: number;
    type: string;
  }> = [];

  let offset = 0;

  function add(data: Float32Array | Uint8Array, type: string, count: number) {
    offset = Math.ceil(offset / 4) * 4;
    new Uint8Array(bytes, offset, data.byteLength).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );

    const bufferView =
      views.push({ buffer: 0, byteOffset: offset, byteLength: data.byteLength }) - 1;
    offset += data.byteLength;

    return (
      accessors.push({
        bufferView,
        componentType: data instanceof Float32Array ? 5126 : 5121,
        count,
        type,
      }) - 1
    );
  }

  const positions = add(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), 'VEC3', 3);
  const joints = add(new Uint8Array([0, 0, 0, 0, 5, 0, 0, 0, 5, 0, 0, 0]), 'VEC4', 3);
  const weights = add(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 'VEC4', 3);
  const delta = add(new Float32Array([0.01, 0, 0, 0, 0, 0, 0, 0, 0]), 'VEC3', 3);

  const nodes = REQUIRED_BONES.map((name) => ({
    name: String(name),
    children: [] as number[],
  }));

  const chains = [
    [0, 1, 2, 3, 4, 5, 6],
    [4, 7, 8, 9, 10],
    [4, 11, 12, 13, 14],
    [1, 15, 16, 17],
    [1, 18, 19, 20],
  ];

  for (const chain of chains) {
    for (let i = 1; i < chain.length; i++) nodes[chain[i - 1]!]!.children.push(chain[i]!);
  }

  const root = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, nodes.length] }],
    nodes: [...nodes, { name: 'Body', children: [] as number[], mesh: 0, skin: 0 }],
    skins: [{ joints: REQUIRED_BONES.slice(1).map((_, index) => index + 1) }],
    buffers: [{ byteLength: offset }],
    bufferViews: views,
    accessors,
    meshes: [
      {
        extras: { targetNames: [...REQUIRED_CHANNELS] as string[] },
        primitives: [
          {
            attributes: { POSITION: positions, JOINTS_0: joints, WEIGHTS_0: weights },
            targets: REQUIRED_CHANNELS.map(() => ({ POSITION: delta })),
          },
        ],
      },
    ],
  };

  function encode() {
    const json = new TextEncoder().encode(JSON.stringify(root));
    const jsonLength = Math.ceil(json.length / 4) * 4;
    const binaryLength = Math.ceil(offset / 4) * 4;
    const output = new ArrayBuffer(28 + jsonLength + binaryLength);
    const header = new DataView(output);

    header.setUint32(0, 0x46546c67, true);
    header.setUint32(4, 2, true);
    header.setUint32(8, output.byteLength, true);
    header.setUint32(12, jsonLength, true);
    header.setUint32(16, 0x4e4f534a, true);

    const jsonBlock = new Uint8Array(output, 20, jsonLength);
    jsonBlock.fill(32);
    jsonBlock.set(json);

    header.setUint32(20 + jsonLength, binaryLength, true);
    header.setUint32(24 + jsonLength, 0x004e4942, true);
    new Uint8Array(output, 28 + jsonLength).set(new Uint8Array(bytes, 0, offset));

    return output;
  }

  return { root, bytes, encode };
}

describe('Avatar-GLB', () => {
  it('prüft das Orbit-Rig mit Blicksteuerung und allen Sprachkanälen', () => {
    const bytes = readFileSync('public/models/master-orbit.glb');
    const inspection = validateAvatar(Uint8Array.from(bytes).buffer);
    expect(inspection.channels).toEqual(
      expect.arrayContaining([...REQUIRED_CHANNELS, 'eyeLookInLeft', 'eyeLookOutRight']),
    );
  });

  it('akzeptiert das mitgelieferte Rig mit allen eingebetteten Texturen', () => {
    const bytes = readFileSync('public/models/master-avatar-rigged.glb');
    const inspection = validateAvatar(Uint8Array.from(bytes).buffer);
    expect(inspection.channels).toEqual(expect.arrayContaining([...REQUIRED_CHANNELS]));
    expect(inspection.texturePixels).toBeGreaterThan(0);
  });

  it('akzeptiert ein eigenständiges Rig mit allen Pflichtkanälen', () => {
    const { encode } = fixture();
    const result = validateAvatar(encode());

    expect(result.vertices).toBe(3);
    expect(result.triangles).toBe(1);
    expect(result.channels).toEqual([...REQUIRED_CHANNELS].sort());
    expect(result.missingChannels).toEqual([...OPTIONAL_CHANNELS]);
  });

  it('prüft das Größenlimit vor dem Einlesen der Datei', async () => {
    const file = {
      size: AVATAR_LIMITS.fileBytes + 1,
      arrayBuffer: () => {
        throw new Error('Datei wurde eingelesen');
      },
    } as unknown as Blob;

    await expect(inspectAvatarFile(file)).rejects.toThrow('32 MiB');
  });

  it('weist einen gefälschten Header zurück', () => {
    const bytes = fixture().encode();
    new DataView(bytes).setUint32(0, 0, true);
    expect(() => validateAvatar(bytes)).toThrow('GLB-2.0');
  });

  it('weist eine abweichende Dateilänge zurück', () => {
    const bytes = fixture().encode();
    new DataView(bytes).setUint32(8, bytes.byteLength - 4, true);
    expect(() => validateAvatar(bytes)).toThrow('GLB-2.0');
  });

  it('weist zusätzliche Binärblöcke zurück', () => {
    const original = fixture().encode();
    const bytes = new Uint8Array(original.byteLength + 8);
    bytes.set(new Uint8Array(original));
    new DataView(bytes.buffer).setUint32(8, bytes.byteLength, true);
    expect(() => validateAvatar(bytes.buffer)).toThrow('Binärblock');
  });

  it.each([
    'https://example.org/model.bin',
    'data:application/octet-stream;base64,AAAA',
    '../a.bin',
  ])('weist externe oder eingebettete URI-Referenzen zurück: %s', (uri) => {
    const { root, encode } = fixture();
    Object.assign(root.buffers[0]!, { uri });
    expect(() => validateAvatar(encode())).toThrow('Ressource');
  });

  it('weist versteckte externe Bildquellen zurück', () => {
    const { root, encode } = fixture();
    Object.assign(root, { images: [{ uri: 'https://example.org/avatar.png' }] });
    expect(() => validateAvatar(encode())).toThrow('Ressource');
  });

  it('weist unbekannte Erweiterungen zurück', () => {
    const { root, encode } = fixture();
    Object.assign(root.meshes[0]!, { extensions: { EXT_unknown: {} } });
    expect(() => validateAvatar(encode())).toThrow('Erweiterung');
  });

  it('weist nicht deklarierte Skeleton-Namen in Metadaten zurück', () => {
    const { root, encode } = fixture();
    root.nodes[6]!.name = 'FakeHead';
    Object.assign(root.asset, { extras: { bone: 'Head' } });
    expect(() => validateAvatar(encode())).toThrow('Head');
  });

  it('weist Zyklen in der Knochenhierarchie zurück', () => {
    const { root, encode } = fixture();
    root.nodes[6]!.children.push(0);
    expect(() => validateAvatar(encode())).toThrow('Zyklisches');
  });

  it('weist die falsche Bindung des Kopfes zurück', () => {
    const { root, encode } = fixture();
    root.nodes[5]!.children = [];
    root.nodes[1]!.children.push(6);
    expect(() => validateAvatar(encode())).toThrow('Knochenhierarchie');
  });

  it('weist einen fehlenden Gesichtskanal zurück', () => {
    const { root, encode } = fixture();
    root.meshes[0]!.extras.targetNames[0] = 'unrelated';
    expect(() => validateAvatar(encode())).toThrow('viseme_aa');
  });

  it('weist doppelte Morph-Namen zurück', () => {
    const { root, encode } = fixture();
    root.meshes[0]!.extras.targetNames[0] = 'jawOpen';
    expect(() => validateAvatar(encode())).toThrow('doppelte');
  });

  it('weist wirkungslose Morph-Ziele zurück', () => {
    const { root, bytes, encode } = fixture();
    const view = root.bufferViews[3]!;
    new Uint8Array(bytes, view.byteOffset, view.byteLength).fill(0);
    expect(() => validateAvatar(encode())).toThrow('leere Gesichtskanäle');
  });

  it('weist zu große Datenfelder zurück', () => {
    const { root, encode } = fixture();
    root.accessors[0]!.count = 5000;
    expect(() => validateAvatar(encode())).toThrow('Binärpuffer');
  });

  it('weist ungültige Gelenkindizes zurück', () => {
    const { root, bytes, encode } = fixture();
    new Uint8Array(bytes)[root.bufferViews[1]!.byteOffset] = 255;
    expect(() => validateAvatar(encode())).toThrow('Gelenkindex');
  });

  it('weist nicht normalisierte Gelenkgewichte zurück', () => {
    const { root, bytes, encode } = fixture();
    new DataView(bytes).setFloat32(root.bufferViews[2]!.byteOffset, 0.5, true);
    expect(() => validateAvatar(encode())).toThrow('100 Prozent');
  });

  it('weist nicht endliche Geometriedaten zurück', () => {
    const { bytes, encode } = fixture();
    new DataView(bytes).setFloat32(0, Number.NaN, true);
    expect(() => validateAvatar(encode())).toThrow('Geometriedaten');
  });

  it('weist gefälschte PNG-Texturen zurück', () => {
    const { root, encode } = fixture();
    Object.assign(root, { images: [{ bufferView: 0, mimeType: 'image/png' }] });
    expect(() => validateAvatar(encode())).toThrow('PNG');
  });

  it('weist Texturen mit nicht unterstütztem Format zurück', () => {
    const { root, encode } = fixture();
    Object.assign(root, { images: [{ bufferView: 0, mimeType: 'image/svg+xml' }] });
    expect(() => validateAvatar(encode())).toThrow('PNG- und JPEG');
  });

  it('weist Sparse-Accessors zurück', () => {
    const { root, encode } = fixture();
    Object.assign(root.accessors[0]!, { sparse: { count: 1 } });
    expect(() => validateAvatar(encode())).toThrow('Sparse');
  });
});
