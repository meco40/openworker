import { scanField } from './lamScanWeights.ts';

const vector = (v: readonly number[]) =>
  'vec' + v.length + '(' + v.map((n) => n.toFixed(5)).join(',') + ')';

// Apply the fitted displacement to rest coordinates, after blend shapes
// and before bone transforms. All distances in the field are in rig mm.
export function scanVertex(vertex: string) {
  const marker = 'vec3 transformed = vec3(splatCenter.xyz);';
  if (!vertex.includes(marker) || !vertex.includes('uvec3 sampledCenter =')) {
    throw new Error('Unsupported LAM scan shader');
  }
  const terms = scanField.basis
    .map(
      ([x, y, w, h], i) => `
    delta = (p-${vector([x, y])})/${vector([w, h])};
    shift += exp(-dot(delta,delta)) * (smile*smile*${vector(scanField.smile[i])} + drive.z*${vector(scanField.brow[i])});
  `,
    )
    .join('\n');
  const colour = 'vColor = uintToRGBAVec(sampledCenterColor.r);';
  return (
    'uniform vec3 masterScan;\n' +
    vertex
      .replace(
        marker,
        `
    vec3 restScan = uintBitsToFloat(sampledCenter)*1000.0;
    vec2 p = vec2(abs(restScan.x),1692.0-restScan.y);
    vec3 drive = clamp(masterScan,0.0,1.0);
    // Brow motion correlates with speech in the clips. Don't let it close the lips.
    drive.z *= 1.0-smoothstep(12.0,48.0,p.y);
    float smile = mix(drive.y,drive.x,clamp(0.5+restScan.x/30.0,0.0,1.0));
    vec3 shift = vec3(0.0);
    vec2 delta;
    ${terms}
    float faceMask = smoothstep(32.0,70.0,restScan.z)*(1.0-smoothstep(55.0,72.0,p.x));
    float orbit = length((p-vec2(32.0,0.0))/vec2(20.0,9.0));
    faceMask *= smoothstep(0.8,1.35,orbit);
    // Convert image axes to LAM axes. Limit uncertain monocular depth.
    float lipBand = smoothstep(35.0,60.0,p.y)*(1.0-smoothstep(74.0,96.0,p.y));
    shift *= vec3(clamp(restScan.x/6.0,-1.0,1.0)*(1.0+0.32*lipBand),-1.0-0.13*lipBand,-0.5);
    vec3 limit = vec3(4.0,8.0,2.0);
    splatCenter += 0.001*faceMask*clamp(shift,-limit,limit);
    ${marker}
  `,
      )
      .replace(
        colour,
        `
    ${colour}
    // Keep shading attached to the rest mesh as the cheeks move.
    float cheek = exp(-dot((p-vec2(34.,31.))/vec2(18.,14.),(p-vec2(34.,31.))/vec2(18.,14.)));
    float fold = p.x-16.0-0.48*(p.y-39.0);
    float groove = exp(-0.075*fold*fold-0.005*(p.y-51.0)*(p.y-51.0));
    vColor.rgb *= 1.0 + faceMask*smile*smile*(0.055*cheek-0.145*groove);
    // Lift light, low-chroma splats behind the lips, retaining tooth shadows.
    float cavity = (1.-smoothstep(17.,23.,p.x))*(1.-smoothstep(8.,14.,abs(p.y-66.)))
      *smoothstep(70.,81.,restScan.z)*(1.-smoothstep(89.,94.,restScan.z));
    float enamel = cavity*smoothstep(0.35,0.63,vColor.g)*(1.-smoothstep(0.09,0.19,vColor.r-vColor.g));
    vColor.rgb = mix(vColor.rgb,min(vec3(1.),vColor.rgb*vec3(1.09,1.17,1.23)),enamel);
  `,
      )
  );
}
