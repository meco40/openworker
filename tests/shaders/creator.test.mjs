import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { portraitShaders } from '../../src/modules/master/avatar/portraitRenderer.ts';
import { learnedShader } from '../../src/modules/master/avatar/mouthRender.ts';

// The declarations used by these ShaderMaterials in three's WebGLProgram.
const common = `#version 300 es
precision highp float;
precision highp int;
#define texture2D texture
`;
const vertex =
  common +
  `#define varying out
in vec3 position;
in vec2 uv;
`;
const fragment =
  common +
  `#define varying in
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor
`;

test('compile and link the portrait, learned mouth and wireframe for GLSL ES 3.00', () => {
  assert.ok(portraitShaders.fragment.includes(learnedShader));
  const sources = [
    vertex + portraitShaders.vertex,
    fragment + portraitShaders.fragment,
    fragment + portraitShaders.wire,
  ];
  // No host mounts or tool installation. Shader source travels as data over stdin.
  const validate = `
    cd /tmp
    apt-get -qq update </dev/null
    apt-get download glslang-tools </dev/null
    dpkg-deb -x glslang-tools*.deb validator
    node -e 'const fs=require("node:fs"), src=JSON.parse(fs.readFileSync(0,"utf8"));
      ["skin.vert","skin.frag","wire.frag"].forEach((file,i)=>fs.writeFileSync(file,src[i]));'
    validator/usr/bin/glslangValidator -l skin.vert skin.frag
    validator/usr/bin/glslangValidator -l skin.vert wire.frag
  `;
  const result = spawnSync(
    'docker',
    ['run', '--rm', '-i', 'node:22-bookworm-slim', 'sh', '-ec', validate],
    { input: JSON.stringify(sources), encoding: 'utf8', timeout: 120_000, windowsHide: true },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
