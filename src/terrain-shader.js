export const terrain_shader = (function () {
  const _VS = `precision highp float;

uniform float fogDensity;
uniform vec3 cloudScale;
uniform mat4 shadowMatrix;

// Attributes
// in vec3 position;
// in vec3 normal;
// in vec2 uv;
// in vec3 color;
in vec3 coords;
in vec4 weights1;
in vec4 weights2;

// Outputs
out vec2 vUV;
out vec4 vColor;
out vec3 vNormal;
out vec3 vCoords;
out vec3 vRepeatingCoords;
out vec3 vVSPos;
out vec4 vWeights1;
out vec4 vWeights2;
out float vFragDepth;
out vec4 vShadowCoord;

#define saturate(a) clamp( a, 0.0, 1.0 )

void main(){
  mat4 terrainMatrix = mat4(
      viewMatrix[0],
      viewMatrix[1],
      viewMatrix[2],
      vec4(0.0, 0.0, 0.0, 1.0));

  gl_Position = projectionMatrix * terrainMatrix * modelMatrix * vec4(position, 1.0);

  vUV = uv;
  vNormal = normal;

  vec4 worldPosition = vec4(coords, 1.0);
  vShadowCoord = shadowMatrix * worldPosition;

  float a = 65536.0;
  float p = a * 4.0;

  vCoords = coords;
  vRepeatingCoords = (4.0 * a / p) * abs(mod(coords, p) - p * 0.5);
  vColor = vec4(color, 1);
  vVSPos = (terrainMatrix * modelMatrix * vec4(position, 1.0)).xyz;
  vWeights1 = weights1;
  vWeights2 = weights2;

  vFragDepth = 1.0 + gl_Position.w;
}
  `;

  const _PS = `precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp sampler2D;

uniform sampler2DArray normalMap;
uniform sampler2DArray diffuseMap;
uniform sampler2D noiseMap;

uniform mat4 modelMatrix;
uniform mat4 modelViewMatrix;

uniform float logDepthBufFC;
uniform vec3 sunDirection;
uniform float ambientLightIntensity;
uniform vec3 skyIrradiance;
uniform sampler2D shadowMap;
uniform vec2 shadowMapSize;
uniform float shadowBias;
uniform float shadowStrength;
uniform float shadowFilterRadius;

in vec2 vUV;
in vec4 vColor;
in vec3 vNormal;
in vec3 vCoords;
in vec3 vRepeatingCoords;
in vec3 vVSPos;
in vec4 vWeights1;
in vec4 vWeights2;
in float vFragDepth;
in vec4 vShadowCoord;

out vec4 out_FragColor;

#define saturate(a) clamp( a, 0.0, 1.0 )

// sRGB to Linear conversion (Android WebGL compatibility)
vec3 sRGBToLinearVec3(vec3 c) {
    vec3 linearPart = c / 12.92;
    vec3 temp = (c + 0.055) / 1.055;
    vec3 gammaPart = vec3(
        pow(temp.x, 2.4),
        pow(temp.y, 2.4),
        pow(temp.z, 2.4)
    );
    vec3 t = step(vec3(0.04045), c);
    return mix(linearPart, gammaPart, t);
}

vec4 sRGBToLinearVec4(vec4 c) {
    return vec4(sRGBToLinearVec3(c.rgb), c.a);
}

const float _TRI_SCALE = 10.0;

float sum(vec3 v) {
  return v.x+v.y+v.z;
}

const vec2 _POISSON_DISK[9] = vec2[](
  vec2(-0.719, 0.269),
  vec2(-0.255, -0.633),
  vec2(0.186, -0.103),
  vec2(0.633, 0.438),
  vec2(-0.339, 0.771),
  vec2(0.846, -0.340),
  vec2(-0.078, 0.071),
  vec2(-0.553, -0.239),
  vec2(0.185, 0.799)
);

vec4 _CalculateLighting(
    vec3 lightDirection, vec3 lightColour, vec3 worldSpaceNormal, vec3 viewDirection) {
  float diffuse = saturate(dot(worldSpaceNormal, lightDirection));
  return vec4(lightColour * diffuse, 0.0);

  // vec3 H = normalize(lightDirection + viewDirection);
  // float NdotH = dot(worldSpaceNormal, H);
  // float specular = 0.0;// saturate(pow(NdotH, 8.0));

  // return vec4(lightColour * (diffuse + diffuse * specular), 0);
}

vec4 _ComputeLighting(vec3 worldSpaceNormal, vec3 sunDir, vec3 viewDirection) {
  // Realistic planetary lighting - single sun source only
  vec4 lighting;
  
  // Primary sun lighting
  lighting += _CalculateLighting(
      sunDir, vec3(1.0, 1.0, 1.0), worldSpaceNormal, viewDirection);
  
  // Starlight floor; sky irradiance is applied in the main pass.
  lighting += vec4(ambientLightIntensity, ambientLightIntensity, ambientLightIntensity, 0.0);

  return lighting;
}

float _ShadowVisibility(vec4 shadowCoord) {
  float w = max(abs(shadowCoord.w), 0.0001);
  vec3 projCoords = shadowCoord.xyz / w;

  if (projCoords.z > 1.0) {
    return 1.0;
  }
  if (projCoords.x < 0.0 || projCoords.x > 1.0 ||
      projCoords.y < 0.0 || projCoords.y > 1.0) {
    return 1.0;
  }

  vec2 texelSize = vec2(1.0) / shadowMapSize;
  float currentDepth = projCoords.z - shadowBias;
  float visibility = 0.0;
  float samples = 0.0;

  vec2 baseUV = projCoords.xy;
  for (int i = 0; i < 9; ++i) {
    vec2 offset = _POISSON_DISK[i] * texelSize * shadowFilterRadius;
    vec2 sampleUV = baseUV + offset;

    if (sampleUV.x < 0.0 || sampleUV.x > 1.0 ||
        sampleUV.y < 0.0 || sampleUV.y > 1.0) {
      visibility += 1.0;
    } else {
      float closestDepth = texture(shadowMap, sampleUV).r;
      visibility += currentDepth <= closestDepth ? 1.0 : 0.0;
    }
    samples += 1.0;
  }

  return samples > 0.0 ? visibility / samples : 1.0;
}

vec4 _TerrainBlend_4(highp vec4 samples[4]) {
  float depth = 0.2;
  float ma = max(
      samples[0].w,
      max(
          samples[1].w,
          max(samples[2].w, samples[3].w))) - depth;

  float b1 = max(samples[0].w - ma, 0.0);
  float b2 = max(samples[1].w - ma, 0.0);
  float b3 = max(samples[2].w - ma, 0.0);
  float b4 = max(samples[3].w - ma, 0.0);

  vec4 numer = (
      samples[0] * b1 + samples[1] * b2 +
      samples[2] * b3 + samples[3] * b4);
  float denom = (b1 + b2 + b3 + b4);
  
  // Protect against division by zero (Android WebGL strictness)
  if (denom < 0.0001) {
    return samples[0]; // Return first sample as fallback
  }
  
  return numer / denom;
}

vec4 _TerrainBlend_4_lerp(highp vec4 samples[4]) {
  return (
      samples[0] * samples[0].w + samples[1] * samples[1].w +
      samples[2] * samples[2].w + samples[3] * samples[3].w);
}

// Lifted from https://www.shadertoy.com/view/Xtl3zf
vec4 texture_UV(in sampler2DArray srcTexture, in vec3 x) {
  float k = texture(noiseMap, 0.0025*x.xy).x; // cheap (cache friendly) lookup
  float l = k*8.0;
  float f = fract(l);
  
  float ia = floor(l+0.5); // suslik's method (see comments)
  float ib = floor(l);
  f = min(f, 1.0-f)*2.0;

  vec2 offa = sin(vec2(3.0,7.0)*ia); // can replace with any other hash
  vec2 offb = sin(vec2(3.0,7.0)*ib); // can replace with any other hash

  vec4 cola = sRGBToLinearVec4(texture(srcTexture, vec3(x.xy + offa, x.z)));
  vec4 colb = sRGBToLinearVec4(texture(srcTexture, vec3(x.xy + offb, x.z)));

  return mix(cola, colb, smoothstep(0.2,0.8,f-0.1*sum(cola.xyz-colb.xyz)));
}

// Lifted from https://www.shadertoy.com/view/Xtl3zf
vec4 texture_UV_N(in sampler2DArray srcTexture, in vec3 x) {
  float k = texture(noiseMap, 0.0025*x.xy).x; // cheap (cache friendly) lookup
  float l = k*8.0;
  float f = fract(l);
  
  float ia = floor(l+0.5); // suslik's method (see comments)
  float ib = floor(l);
  f = min(f, 1.0-f)*2.0;

  vec2 offa = sin(vec2(3.0,7.0)*ia); // can replace with any other hash
  vec2 offb = sin(vec2(3.0,7.0)*ib); // can replace with any other hash

  vec4 cola = texture(srcTexture, vec3(x.xy + offa, x.z));
  vec4 colb = texture(srcTexture, vec3(x.xy + offb, x.z));

  return mix(cola, colb, smoothstep(0.2,0.8,f-0.1*sum(cola.xyz-colb.xyz)));
}

vec4 _Triplanar_UV(vec3 pos, vec3 normal, float texSlice, sampler2DArray tex) {
  vec4 dx = texture_UV(tex, vec3(pos.zy / _TRI_SCALE, texSlice));
  vec4 dy = texture_UV(tex, vec3(pos.xz / _TRI_SCALE, texSlice));
  vec4 dz = texture_UV(tex, vec3(pos.xy / _TRI_SCALE, texSlice));

  vec3 weights = abs(normal.xyz);
  float weightSum = weights.x + weights.y + weights.z;
  
  // Protect against division by zero (Android WebGL strictness)
  if (weightSum < 0.0001) {
    return dx; // Return first sample as fallback
  }
  
  weights = weights / weightSum;

  return dx * weights.x + dy * weights.y + dz * weights.z;
}

vec4 _TriplanarN_UV(vec3 pos, vec3 normal, float texSlice, sampler2DArray tex) {
  // Tangent Reconstruction
  // Triplanar uvs
  vec2 uvX = pos.zy; // x facing plane
  vec2 uvY = pos.xz; // y facing plane
  vec2 uvZ = pos.xy; // z facing plane
  // Tangent space normal maps
  vec3 tx = texture_UV_N(tex, vec3(uvX / _TRI_SCALE, texSlice)).xyz * vec3(2,2,2) - vec3(1,1,1);
  vec3 ty = texture_UV_N(tex, vec3(uvY / _TRI_SCALE, texSlice)).xyz * vec3(2,2,2) - vec3(1,1,1);
  vec3 tz = texture_UV_N(tex, vec3(uvZ / _TRI_SCALE, texSlice)).xyz * vec3(2,2,2) - vec3(1,1,1);

  vec3 weights = abs(normal.xyz);
  float weightSum = weights.x + weights.y + weights.z;
  
  // Protect against division by zero (Android WebGL strictness)
  if (weightSum < 0.0001) {
    return vec4(normal, 0.0); // Return base normal as fallback
  }
  
  weights = weights / weightSum;

  // Get the sign (-1 or 1) of the surface normal
  vec3 axis = sign(normal);
  // Construct tangent to world matrices for each axis
  vec3 tangentX = normalize(cross(normal, vec3(0.0, axis.x, 0.0)));
  vec3 bitangentX = normalize(cross(tangentX, normal)) * axis.x;
  mat3 tbnX = mat3(tangentX, bitangentX, normal);

  vec3 tangentY = normalize(cross(normal, vec3(0.0, 0.0, axis.y)));
  vec3 bitangentY = normalize(cross(tangentY, normal)) * axis.y;
  mat3 tbnY = mat3(tangentY, bitangentY, normal);

  vec3 tangentZ = normalize(cross(normal, vec3(0.0, -axis.z, 0.0)));
  vec3 bitangentZ = normalize(-cross(tangentZ, normal)) * axis.z;
  mat3 tbnZ = mat3(tangentZ, bitangentZ, normal);

  // Apply tangent to world matrix and triblend
  // Using clamp() because the cross products may be NANs
  vec3 worldNormal = normalize(
      clamp(tbnX * tx, -1.0, 1.0) * weights.x +
      clamp(tbnY * ty, -1.0, 1.0) * weights.y +
      clamp(tbnZ * tz, -1.0, 1.0) * weights.z
      );
  return vec4(worldNormal, 0.0);
}

vec4 _Triplanar(vec3 pos, vec3 normal, float texSlice, sampler2DArray tex) {
  vec4 dx = sRGBToLinearVec4(texture(tex, vec3(pos.zy / _TRI_SCALE, texSlice)));
  vec4 dy = sRGBToLinearVec4(texture(tex, vec3(pos.xz / _TRI_SCALE, texSlice)));
  vec4 dz = sRGBToLinearVec4(texture(tex, vec3(pos.xy / _TRI_SCALE, texSlice)));

  vec3 weights = abs(normal.xyz);
  float weightSum = weights.x + weights.y + weights.z;
  
  // Protect against division by zero (Android WebGL strictness)
  if (weightSum < 0.0001) {
    return dx; // Return first sample as fallback
  }
  
  weights = weights / weightSum;

  return dx * weights.x + dy * weights.y + dz * weights.z;
}

vec4 _TriplanarN(vec3 pos, vec3 normal, float texSlice, sampler2DArray tex) {
  vec2 uvx = pos.zy;
  vec2 uvy = pos.xz;
  vec2 uvz = pos.xy;
  vec3 tx = texture(tex, vec3(uvx / _TRI_SCALE, texSlice)).xyz * vec3(2,2,2) - vec3(1,1,1);
  vec3 ty = texture(tex, vec3(uvy / _TRI_SCALE, texSlice)).xyz * vec3(2,2,2) - vec3(1,1,1);
  vec3 tz = texture(tex, vec3(uvz / _TRI_SCALE, texSlice)).xyz * vec3(2,2,2) - vec3(1,1,1);

  vec3 weights = abs(normal.xyz);
  weights *= weights;
  float weightSum = weights.x + weights.y + weights.z;
  
  // Protect against division by zero (Android WebGL strictness)
  if (weightSum < 0.0001) {
    return vec4(normal, 0.0); // Return base normal as fallback
  }
  
  weights = weights / weightSum;

  vec3 axis = sign(normal);
  vec3 tangentX = normalize(cross(normal, vec3(0.0, axis.x, 0.0)));
  vec3 bitangentX = normalize(cross(tangentX, normal)) * axis.x;
  mat3 tbnX = mat3(tangentX, bitangentX, normal);

  vec3 tangentY = normalize(cross(normal, vec3(0.0, 0.0, axis.y)));
  vec3 bitangentY = normalize(cross(tangentY, normal)) * axis.y;
  mat3 tbnY = mat3(tangentY, bitangentY, normal);

  vec3 tangentZ = normalize(cross(normal, vec3(0.0, -axis.z, 0.0)));
  vec3 bitangentZ = normalize(-cross(tangentZ, normal)) * axis.z;
  mat3 tbnZ = mat3(tangentZ, bitangentZ, normal);

  vec3 worldNormal = normalize(
      clamp(tbnX * tx, -1.0, 1.0) * weights.x +
      clamp(tbnY * ty, -1.0, 1.0) * weights.y +
      clamp(tbnZ * tz, -1.0, 1.0) * weights.z);
  return vec4(worldNormal, 0.0);
}

void main() {
  vec3 worldPosition = vRepeatingCoords;
  // Compute eye direction from view space (camera is at origin in view space)
  vec3 eyeDirection = normalize(-vVSPos);
  vec3 sunDir = normalize(sunDirection);

  // Initialize arrays element by element (Android WebGL compatibility)
  highp float weightIndices[4];
  weightIndices[0] = vWeights1.x;
  weightIndices[1] = vWeights1.y;
  weightIndices[2] = vWeights1.z;
  weightIndices[3] = vWeights1.w;
  
  highp float weightValues[4];
  weightValues[0] = vWeights2.x;
  weightValues[1] = vWeights2.y;
  weightValues[2] = vWeights2.z;
  weightValues[3] = vWeights2.w;

  // TRIPLANAR SPLATTING w/ NORMALS & UVS
  vec3 worldSpaceNormal = normalize(vNormal);
  highp vec4 diffuseSamples[4];
  highp vec4 normalSamples[4];

  for (int i = 0; i < 4; ++i) {
    vec4 d = vec4(0.0);
    vec4 n = vec4(0.0);
    if (weightValues[i] > 0.0) {
      d = _Triplanar_UV(
        worldPosition, worldSpaceNormal, weightIndices[i], diffuseMap);
      n = _TriplanarN_UV(
        worldPosition, worldSpaceNormal, weightIndices[i], normalMap);

      d.w *= weightValues[i];
      n.w = d.w;
    }

    diffuseSamples[i] = d;
    normalSamples[i] = n;
  }

  vec4 diffuseBlended = _TerrainBlend_4(diffuseSamples);
  vec4 normalBlended = _TerrainBlend_4(normalSamples);
  vec3 diffuse = diffuseBlended.xyz;
  float blend = saturate(length(vVSPos) / 1000.0);
  worldSpaceNormal = mix(normalize(normalBlended.xyz), worldSpaceNormal, blend);

  // Bit of a hack to remove lighting on dark side of planet
  vec3 planetNormal = normalize(worldPosition);
  float planetLighting = saturate(dot(planetNormal, sunDir));

  vec4 lighting = _ComputeLighting(worldSpaceNormal, sunDir, -eyeDirection);
  float shadowVis = 1.0;
  if (shadowStrength > 0.001) {
    shadowVis = _ShadowVisibility(vShadowCoord);
  }
  float shadowFactor = mix(1.0, shadowVis, saturate(shadowStrength));
  vec3 ambientLight = vec3(ambientLightIntensity) + skyIrradiance;
  // Keep skylight on the day side; fade toward starlight on the night side.
  ambientLight *= mix(0.15, 1.0, planetLighting);
  vec3 directLight = max(lighting.xyz - (vec3(ambientLightIntensity) + skyIrradiance), vec3(0.0));
  directLight *= shadowFactor;
  vec3 combinedLighting = ambientLight + directLight;
  vec3 finalColour = mix(vec3(1.0, 1.0, 1.0), vColor.xyz, 0.25) * diffuse;
  // vec3 finalColour = mix(vec3(1.0, 1.0, 1.0), vColor.xyz, 0.25);

  finalColour *= combinedLighting;

  out_FragColor = vec4(finalColour, 1);
  gl_FragDepth = log2(vFragDepth) * logDepthBufFC * 0.5;
}

  `;

  return {
    VS: _VS,
    PS: _PS,
  };
})();
