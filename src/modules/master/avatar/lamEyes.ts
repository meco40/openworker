// Frontal Master LAM-20K export. Positions are in the undeformed mesh,
// measured at the dark pupil splats (millimetres). Preserve AvatarZ's iris
// masks and depth order so a closed lid also covers the reflection.
export function eyeMaterial(vertex: string, fragment: string) {
  const project = 'gl_Position = quadPos;';
  const shade = 'gl_FragColor = vec4(vColor.rgb, finalOpacity);';
  if (
    !vertex.includes(project) ||
    !fragment.includes(shade) ||
    !fragment.includes('bool isLeftIris =')
  ) {
    return { vertex, fragment };
  }
  const varying = 'varying vec2 masterEye;\n';
  return {
    vertex:
      varying +
      vertex.replace(
        project,
        `
      ${project}
      vec2 rest = uintBitsToFloat(sampledCenter.xy) * 1000.0;
      vec2 pupil = rest.x > 0.0 ? vec2(32.4,1691.9) : vec2(-32.0,1691.8);
      // Interpolate across the projected quad as well as between splat centres.
      vec2 offset = ndcOffset * clipCenter.w / vec2(projectionMatrix[0][0],projectionMatrix[1][1]);
      masterEye = rest - pupil + 1000.0 * offset;
    `,
      ),
    fragment:
      varying +
      fragment.replace(
        shade,
        `
      vec3 colour = vColor.rgb;
      if (isLeftIris || isRightIris) {
        float r = length(masterEye);
        float rim = smoothstep(3.7,5.0,r) * (1.0-smoothstep(5.0,6.1,r));
        float shade = smoothstep(-1.0,5.2,masterEye.y) * (1.0-smoothstep(4.5,7.5,r));
        // The studio portraits have a soft grey limbus and a shaded upper iris.
        float iris = 1.0-smoothstep(5.0,6.6,r);
        colour = mix(colour,vec3(dot(colour,vec3(0.30,0.58,0.12))),0.23*iris);
        colour *= 1.0 - 0.12*rim - 0.36*shade - 0.055*iris;
        colour = mix(colour,vec3(0.035,0.045,0.055),0.93*(1.0-smoothstep(1.45,2.18,r)));
        vec2 light = masterEye - vec2(1.25,1.3);
        float glint = exp(-dot(light,light)*2.1);
        colour = mix(colour,vec3(0.96,0.98,1.0),0.68*glint);
      }
      gl_FragColor = vec4(colour,finalOpacity);
    `,
      ),
  };
}
