// Hillaire-style atmosphere LUTs (transmittance, multi-scatter, sky-view).
import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.0/build/three.module.js";

// LUT sizes (transmittance 128x64, MS 64x32) + Hillaire sky-view.
export const ATM_LUT_SIZE = {
  transmittance: { width: 128, height: 64 },
  multiScat: { width: 64, height: 32 },
  skyView: { width: 192, height: 108 },
};

// Shared medium + helpers used by LUT passes and the composite shader.
// Planetary air coefficients (Earth-ref scale 6.36).
export const ATM_COMMON = `
  #define SOLAR_EXPOSURE 8.0
  #define MIE_EXTINCTION_SCALE 1.1111112
  #define MIE_G 0.6
  #define TRANSMITTANCE_STEPS 32
  #define MS_STEPS 16
  #define MS_DIR_SQRT 4
  #define SKY_VIEW_STEPS 24
  #define GROUND_ALBEDO 0.3
  #define BETA_SCALE 6.36
  #define MIE_RAMP_START 0.5
  #define MIE_RAMP_DISTANCE 3.0
  // Ground fog Rayleigh / Mie layer.
  #define FOG_MAX_HEIGHT_KM 6.0
  #define FOG_GRADIENT_LENGTH_KM 1.5
  #define FOG_MIE_G 0.8
  #define FOG_STRENGTH 1.25

  const vec2 SCALE_HEIGHT = vec2(7.0, 4.0);
  const vec3 BETA_RAYLEIGH = vec3(0.003, 0.0085, 0.01649999) * BETA_SCALE;
  const vec3 BETA_MIE = vec3(0.005, 0.005, 0.005) * BETA_SCALE;
  // No ozone absorption in this model.
  const vec3 BETA_OZONE = vec3(0.0);
  const float OZONE_HEIGHT_KM = 12.0;
  const float OZONE_FALLOFF_KM = 4.0;
  const vec3 AIR_TINT = vec3(0.6, 0.6, 1.0);
  const vec3 SUN_LIGHT_COLOR = vec3(0.87136712, 0.96468625, 1.0);
  const vec3 FOG_BETA_RAYLEIGH = vec3(0.004, 0.0085, 0.013);
  const vec3 FOG_BETA_MIE = vec3(0.004, 0.0035, 0.003);

  bool sphereSpan(vec3 origin, vec3 dir, float radius, out vec2 t) {
    float b = dot(origin, dir);
    float c = dot(origin, origin) - radius * radius;
    float disc = b * b - c;
    if (disc < 0.0) {
      t = vec2(0.0);
      return false;
    }
    float s = sqrt(disc);
    t = vec2(-b - s, -b + s);
    return t.y >= 0.0;
  }

  float rayleighPhase(float mu) {
    return (3.0 / (16.0 * PI)) * (1.0 + mu * mu);
  }

  float miePhase(float mu, float g) {
    float k = 1.0 + g * g;
    float edge = 1.0 - abs(g);
    float denominator = edge * edge + 2.0 * abs(g) * (1.0 - sign(g) * clamp(mu, -1.0, 1.0));
    return (3.0 / (8.0 * PI)) * (1.0 - g * g) * (1.0 + mu * mu)
      / ((k + 1.0) * pow(max(1e-12, denominator), 1.5));
  }

  float mieRampAt(float distanceKm) {
    if (MIE_RAMP_DISTANCE >= 0.001) {
      return clamp(
          distanceKm / MIE_RAMP_DISTANCE - MIE_RAMP_START / MIE_RAMP_DISTANCE,
          0.0, 1.0);
    }
    return clamp(distanceKm * 1001.0, 0.0, 1.0);
  }

  void sampleMedium(float h, out vec3 scattering, out vec3 extinction) {
    vec2 density = exp(-max(h, 0.0) / SCALE_HEIGHT);
    vec3 rayleigh = BETA_RAYLEIGH * density.x;
    vec3 mie = BETA_MIE * density.y;
    scattering = rayleigh + mie;
    extinction = rayleigh + mie * MIE_EXTINCTION_SCALE;
  }

  // Procedural fog coverage stand-in. Cheap planetary coverage.
  float groundFogMap(vec3 planetPosKm) {
    vec3 n = normalize(planetPosKm);
    float bands =
        sin(n.x * 18.0 + n.z * 7.0) *
        sin(n.y * 14.0 - n.x * 5.0) *
        sin(n.z * 11.0 + n.y * 9.0);
    float coverage = saturate(bands * 0.5 + 0.55);
    // Dissipation-like reshape (Bias 0.1, Scale 0.6, soft slope).
    return saturate((coverage - 0.1) / 0.6);
  }

  float groundFogHeightFactor(float hKm) {
    if (hKm >= FOG_MAX_HEIGHT_KM) {
      return 0.0;
    }
    // Height gradient — densest near the surface.
    float grad = 1.0 - saturate(hKm / FOG_GRADIENT_LENGTH_KM);
    float cap = 1.0 - saturate(hKm / FOG_MAX_HEIGHT_KM);
    return grad * grad * cap;
  }

  float groundFogDensity(vec3 planetPosKm, float hKm) {
    return groundFogMap(planetPosKm) * groundFogHeightFactor(hKm) * FOG_STRENGTH;
  }

  void sampleGroundFog(
      vec3 planetPosKm, float hKm, float mu, float pathRamp,
      out vec3 fogScatter, out vec3 fogExtinction) {
    float d = groundFogDensity(planetPosKm, hKm);
    if (d <= 1e-5) {
      fogScatter = vec3(0.0);
      fogExtinction = vec3(0.0);
      return;
    }
    vec3 rayleigh = FOG_BETA_RAYLEIGH * d;
    vec3 mie = FOG_BETA_MIE * d;
    fogExtinction = rayleigh + mie * MIE_EXTINCTION_SCALE;
    fogScatter =
        rayleigh * rayleighPhase(mu) +
        mie * miePhase(mu, FOG_MIE_G) * pathRamp;
  }

  float fromUnitToSubUvs(float u, float resolution) {
    return (u + 0.5 / resolution) * (resolution / (resolution + 1.0));
  }

  float fromSubUvsToUnit(float u, float resolution) {
    return (u - 0.5 / resolution) * (resolution / (resolution - 1.0));
  }

  void uvToTransmittanceParams(
      float bottomRadius, float topRadius, vec2 uv,
      out float viewHeight, out float viewZenithCosAngle) {
    float H = sqrt(max(topRadius * topRadius - bottomRadius * bottomRadius, 0.0));
    float rho = H * uv.y;
    viewHeight = sqrt(rho * rho + bottomRadius * bottomRadius);
    float dMin = topRadius - viewHeight;
    float dMax = rho + H;
    float d = dMin + uv.x * (dMax - dMin);
    viewZenithCosAngle = d <= 1e-6
        ? 1.0
        : clamp((H * H - rho * rho - d * d) / (2.0 * viewHeight * d), -1.0, 1.0);
  }

  void transmittanceParamsToUv(
      float bottomRadius, float topRadius,
      float viewHeight, float viewZenithCosAngle, out vec2 uv) {
    float H = sqrt(max(topRadius * topRadius - bottomRadius * bottomRadius, 0.0));
    float rho = sqrt(max(viewHeight * viewHeight - bottomRadius * bottomRadius, 0.0));
    float discriminant = viewHeight * viewHeight * (viewZenithCosAngle * viewZenithCosAngle - 1.0) +
        topRadius * topRadius;
    float d = max(0.0, -viewHeight * viewZenithCosAngle + sqrt(max(discriminant, 0.0)));
    float dMin = topRadius - viewHeight;
    float dMax = rho + H;
    uv.x = (d - dMin) / max(dMax - dMin, 1e-6);
    uv.y = rho / max(H, 1e-6);
  }

  vec3 opticalDepthToSpace(
      vec3 origin, vec3 dir, float bottomRadius, float topRadius, int steps) {
    vec2 span;
    if (!sphereSpan(origin, dir, topRadius, span) || span.y <= 0.0) {
      return vec3(1e20);
    }
    vec2 ground;
    if (sphereSpan(origin, dir, bottomRadius, ground) && ground.x > 0.0) {
      return vec3(1e20);
    }

    float t0 = max(span.x, 0.0);
    float t1 = span.y;
    float dt = (t1 - t0) / float(steps);
    vec3 optical = vec3(0.0);
    for (int i = 0; i < 64; i++) {
      if (i >= steps) break;
      vec3 p = origin + dir * (t0 + (float(i) + 0.5) * dt);
      float h = length(p) - bottomRadius;
      vec3 scattering;
      vec3 extinction;
      sampleMedium(h, scattering, extinction);
      optical += extinction * dt;
    }
    return optical;
  }

  vec3 sampleTransmittanceLUT(
      sampler2D lut, float bottomRadius, float topRadius,
      float viewHeight, float viewZenithCosAngle) {
    vec2 uv;
    transmittanceParamsToUv(
        bottomRadius, topRadius, viewHeight, viewZenithCosAngle, uv);
    uv = clamp(uv, vec2(0.0), vec2(1.0));
    return texture(lut, uv).rgb;
  }

  vec3 sampleMultiScatLUT(
      sampler2D lut, float bottomRadius, float topRadius,
      float viewHeight, float sunZenithCosAngle) {
    float u = sunZenithCosAngle * 0.5 + 0.5;
    float v = saturate((viewHeight - bottomRadius) / max(topRadius - bottomRadius, 1e-6));
    u = fromUnitToSubUvs(u, float(${ATM_LUT_SIZE.multiScat.width}));
    v = fromUnitToSubUvs(v, float(${ATM_LUT_SIZE.multiScat.height}));
    return texture(lut, vec2(u, v)).rgb;
  }

  void skyViewLutParamsToUv(
      float bottomRadius, float viewHeight,
      bool intersectGround, float viewZenithCosAngle, float lightViewCosAngle,
      out vec2 uv) {
    float Vhorizon = sqrt(max(viewHeight * viewHeight - bottomRadius * bottomRadius, 0.0));
    float CosBeta = clamp(Vhorizon / max(viewHeight, 1e-6), -1.0, 1.0);
    float Beta = acos(CosBeta);
    float ZenithHorizonAngle = PI - Beta;

    if (!intersectGround) {
      float coord = acos(clamp(viewZenithCosAngle, -1.0, 1.0)) / max(ZenithHorizonAngle, 1e-6);
      coord = 1.0 - coord;
      coord = sqrt(max(coord, 0.0));
      coord = 1.0 - coord;
      uv.y = coord * 0.5;
    } else {
      float coord = (acos(clamp(viewZenithCosAngle, -1.0, 1.0)) - ZenithHorizonAngle) /
          max(Beta, 1e-6);
      coord = sqrt(max(coord, 0.0));
      uv.y = coord * 0.5 + 0.5;
    }

    float coordX = -lightViewCosAngle * 0.5 + 0.5;
    uv.x = sqrt(clamp(coordX, 0.0, 1.0));
    uv.x = fromUnitToSubUvs(uv.x, float(${ATM_LUT_SIZE.skyView.width}));
    uv.y = fromUnitToSubUvs(uv.y, float(${ATM_LUT_SIZE.skyView.height}));
  }

  void uvToSkyViewLutParams(
      float bottomRadius, float viewHeight, vec2 uv,
      out float viewZenithCosAngle, out float lightViewCosAngle) {
    uv.x = fromSubUvsToUnit(uv.x, float(${ATM_LUT_SIZE.skyView.width}));
    uv.y = fromSubUvsToUnit(uv.y, float(${ATM_LUT_SIZE.skyView.height}));

    float Vhorizon = sqrt(max(viewHeight * viewHeight - bottomRadius * bottomRadius, 0.0));
    float CosBeta = clamp(Vhorizon / max(viewHeight, 1e-6), -1.0, 1.0);
    float Beta = acos(CosBeta);
    float ZenithHorizonAngle = PI - Beta;

    if (uv.y < 0.5) {
      float coord = 1.0 - 2.0 * uv.y;
      coord *= coord;
      coord = 1.0 - coord;
      viewZenithCosAngle = cos(ZenithHorizonAngle * coord);
    } else {
      float coord = uv.y * 2.0 - 1.0;
      coord *= coord;
      viewZenithCosAngle = cos(ZenithHorizonAngle + Beta * coord);
    }

    float coord = uv.x * uv.x;
    lightViewCosAngle = -(coord * 2.0 - 1.0);
  }
`;

const _VS = `precision highp float;
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const _TRANSMITTANCE_PS = `precision highp float;
#include <common>
in vec2 vUv;
out vec4 out_FragColor;
uniform float bottomRadius;
uniform float topRadius;
${ATM_COMMON}
void main() {
  float viewHeight;
  float mu;
  uvToTransmittanceParams(bottomRadius, topRadius, vUv, viewHeight, mu);
  vec3 origin = vec3(0.0, viewHeight, 0.0);
  vec3 dir = vec3(sqrt(max(1.0 - mu * mu, 0.0)), mu, 0.0);
  vec3 optical = opticalDepthToSpace(
      origin, dir, bottomRadius, topRadius, TRANSMITTANCE_STEPS);
  out_FragColor = vec4(exp(-optical), 1.0);
}
`;

const _MULTISCAT_PS = `precision highp float;
#include <common>
in vec2 vUv;
out vec4 out_FragColor;
uniform float bottomRadius;
uniform float topRadius;
uniform sampler2D tTransmittance;
${ATM_COMMON}

void integrateMsDir(
    vec3 worldPos, vec3 worldDir, vec3 sunDir,
    float bottomRadius, float topRadius,
    out vec3 L2, out vec3 Fms) {
  L2 = vec3(0.0);
  Fms = vec3(0.0);

  vec2 span;
  if (!sphereSpan(worldPos, worldDir, topRadius, span) || span.y <= 0.0) {
    return;
  }
  float tMax = span.y;
  vec2 ground;
  bool hitGround = sphereSpan(worldPos, worldDir, bottomRadius, ground) && ground.x > 0.0;
  if (hitGround) {
    tMax = ground.x;
  }

  float dt = tMax / float(MS_STEPS);
  vec3 throughput = vec3(1.0);
  vec3 opticalDepth = vec3(0.0);

  for (int i = 0; i < 32; i++) {
    if (i >= MS_STEPS) break;
    float t = (float(i) + 0.5) * dt;
    vec3 p = worldPos + worldDir * t;
    float r = length(p);
    float h = r - bottomRadius;
    vec3 up = p / max(r, 1e-6);

    vec3 scattering;
    vec3 extinction;
    sampleMedium(h, scattering, extinction);

    vec3 sampleOptical = extinction * dt;
    vec3 sampleT = exp(-sampleOptical);
    opticalDepth += sampleOptical;

    vec3 msInt = (scattering - scattering * sampleT) / max(extinction, vec3(1e-6));
    Fms += throughput * msInt;

    float muLight = dot(sunDir, up);
    vec3 tToLight = sampleTransmittanceLUT(
        tTransmittance, bottomRadius, topRadius, r, muLight);
    vec2 sunGround;
    bool sunOccluded =
        sphereSpan(p, sunDir, bottomRadius, sunGround) && sunGround.x > 0.0;
    vec3 shadow = sunOccluded ? vec3(0.0) : tToLight;

    // Isotropic phase for multi-scatter accumulation.
    vec3 s = scattering * shadow * (1.0 / (4.0 * PI)) * SOLAR_EXPOSURE * SUN_LIGHT_COLOR;
    vec3 sInt = (s - s * sampleT) / max(extinction, vec3(1e-6));
    L2 += throughput * sInt;

    throughput *= sampleT;
    if (dot(throughput, vec3(1.0)) < 0.001) break;
  }

  if (hitGround) {
    vec3 p = worldPos + worldDir * tMax;
    vec3 up = normalize(p);
    float muLight = max(dot(sunDir, up), 0.0);
    vec3 tToLight = sampleTransmittanceLUT(
        tTransmittance, bottomRadius, topRadius, bottomRadius, muLight);
    L2 += throughput * tToLight * muLight * GROUND_ALBEDO * SOLAR_EXPOSURE * SUN_LIGHT_COLOR /
        PI;
  }
}

void main() {
  float u = fromSubUvsToUnit(vUv.x, float(${ATM_LUT_SIZE.multiScat.width}));
  float v = fromSubUvsToUnit(vUv.y, float(${ATM_LUT_SIZE.multiScat.height}));
  float cosSunZenith = u * 2.0 - 1.0;
  float viewHeight = bottomRadius + saturate(v) * (topRadius - bottomRadius);
  vec3 worldPos = vec3(0.0, viewHeight, 0.0);
  vec3 sunDir = vec3(
      sqrt(max(1.0 - cosSunZenith * cosSunZenith, 0.0)),
      cosSunZenith,
      0.0);

  vec3 Laccum = vec3(0.0);
  vec3 Faccum = vec3(0.0);
  float invSample = 1.0 / float(MS_DIR_SQRT * MS_DIR_SQRT);
  float sphereSolidAngle = 4.0 * PI;

  for (int j = 0; j < MS_DIR_SQRT; j++) {
    for (int i = 0; i < MS_DIR_SQRT; i++) {
      float randA = (float(i) + 0.5) / float(MS_DIR_SQRT);
      float randB = (float(j) + 0.5) / float(MS_DIR_SQRT);
      float theta = 2.0 * PI * randA;
      float phi = acos(1.0 - 2.0 * randB);
      vec3 worldDir = vec3(
          cos(theta) * sin(phi),
          cos(phi),
          sin(theta) * sin(phi));

      vec3 L2;
      vec3 Fms;
      integrateMsDir(worldPos, worldDir, sunDir, bottomRadius, topRadius, L2, Fms);
      Laccum += L2 * sphereSolidAngle * invSample;
      Faccum += Fms * sphereSolidAngle * invSample;
    }
  }

  vec3 fMs = Faccum * (1.0 / (4.0 * PI));
  vec3 l2 = Laccum * (1.0 / (4.0 * PI));
  vec3 psi = l2 / max(vec3(1.0) - fMs, vec3(0.0001));
  out_FragColor = vec4(psi, 1.0);
}
`;

const _SKYVIEW_PS = `precision highp float;
#include <common>
in vec2 vUv;
out vec4 out_FragColor;
uniform float bottomRadius;
uniform float topRadius;
uniform float viewHeight;
uniform vec3 sunDirection;
uniform sampler2D tTransmittance;
uniform sampler2D tMultiScat;
${ATM_COMMON}

void main() {
  float viewZenith;
  float lightView;
  float height = clamp(viewHeight, bottomRadius + 0.001, topRadius - 0.001);
  uvToSkyViewLutParams(bottomRadius, height, vUv, viewZenith, lightView);

  vec3 sunDir = normalize(sunDirection);

  float cosLightView = lightView;
  float sinLightView = sqrt(max(1.0 - cosLightView * cosLightView, 0.0));
  float cosViewZenith = viewZenith;
  float sinViewZenith = sqrt(max(1.0 - cosViewZenith * cosViewZenith, 0.0));

  vec3 worldDir = vec3(
      sinViewZenith * cosLightView,
      cosViewZenith,
      sinViewZenith * sinLightView);
  vec3 worldPos = vec3(0.0, height, 0.0);

  vec2 span;
  if (!sphereSpan(worldPos, worldDir, topRadius, span) || span.y <= 0.0) {
    out_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  float tMax = span.y;
  vec2 ground;
  bool hitGround = sphereSpan(worldPos, worldDir, bottomRadius, ground) && ground.x > 0.0;
  if (hitGround) {
    tMax = ground.x;
  }

  float pathKm = tMax;
  float pathRamp = mieRampAt(pathKm);
  float dt = tMax / float(SKY_VIEW_STEPS);
  vec3 scatter = vec3(0.0);
  vec3 transmittance = vec3(1.0);

  for (int i = 0; i < 48; i++) {
    if (i >= SKY_VIEW_STEPS) break;
    float t = (float(i) + 0.5) * dt;
    vec3 p = worldPos + worldDir * t;
    float r = length(p);
    float h = r - bottomRadius;
    vec3 up = p / max(r, 1e-6);

    vec3 scattering;
    vec3 extinction;
    sampleMedium(h, scattering, extinction);

    float mu = dot(worldDir, sunDir);
    float muS = dot(up, sunDir);
    vec3 tSun = sampleTransmittanceLUT(
        tTransmittance, bottomRadius, topRadius, r, muS);
    vec2 sunGround;
    if (sphereSpan(p, sunDir, bottomRadius, sunGround) && sunGround.x > 0.0) {
      tSun = vec3(0.0);
    }

    vec2 density = exp(-max(h, 0.0) / SCALE_HEIGHT);
    vec3 rayleigh = BETA_RAYLEIGH * density.x;
    vec3 mie = BETA_MIE * density.y;
    vec3 phaseScatter =
        (rayleigh * rayleighPhase(mu) + mie * miePhase(mu, MIE_G) * pathRamp) *
        tSun * SOLAR_EXPOSURE * SUN_LIGHT_COLOR;

    vec3 multi = sampleMultiScatLUT(
        tMultiScat, bottomRadius, topRadius, r, muS);
    phaseScatter += scattering * multi;

    // Ground fog in the sky-view bake.
    vec3 fogScatter;
    vec3 fogExt;
    sampleGroundFog(p, h, mu, pathRamp, fogScatter, fogExt);
    phaseScatter += fogScatter * tSun * SOLAR_EXPOSURE * SUN_LIGHT_COLOR;
    extinction += fogExt;

    phaseScatter *= AIR_TINT;

    vec3 optical = extinction * dt;
    vec3 stepT = exp(-optical);
    vec3 weight = (1.0 - stepT) / max(optical, vec3(1e-5));
    weight = mix(weight, vec3(1.0), lessThan(optical, vec3(1e-4)));
    scatter += transmittance * phaseScatter * dt * weight;
    transmittance *= stepT;
  }

  out_FragColor = vec4(scatter, 1.0);
}
`;

const _IRRADIANCE_PS = `precision highp float;
#include <common>
in vec2 vUv;
out vec4 out_FragColor;
uniform float bottomRadius;
uniform float topRadius;
uniform vec3 sunDirection;
uniform sampler2D tMultiScat;
uniform sampler2D tSkyView;
${ATM_COMMON}

void main() {
  float muS = clamp(sunDirection.y, -1.0, 1.0);
  vec3 multi = sampleMultiScatLUT(
      tMultiScat, bottomRadius, topRadius, bottomRadius + 0.01, muS);

  // Average the upper half of the sky-view LUT (above the horizon).
  vec3 skySum = vec3(0.0);
  const int NX = 8;
  const int NY = 4;
  for (int y = 0; y < NY; y++) {
    for (int x = 0; x < NX; x++) {
      vec2 uv = vec2(
          (float(x) + 0.5) / float(NX),
          (float(y) + 0.5) / float(NY) * 0.5);
      skySum += texture(tSkyView, uv).rgb;
    }
  }
  vec3 skyAvg = skySum / float(NX * NY);

  // Skylight: sky luminance + isotropic multi-scatter near the ground.
  float day = smoothstep(-0.05, 0.2, muS);
  vec3 irradiance = (skyAvg * 0.55 + multi * PI * 0.25) * day;
  out_FragColor = vec4(irradiance, 1.0);
}
`;

function _makeTarget(width, height) {
  const target = new THREE.WebGLRenderTarget(width, height, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    format: THREE.RGBAFormat,
    type: THREE.FloatType,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  target.texture.colorSpace = THREE.LinearSRGBColorSpace;
  return target;
}

export class AtmosphereLUTs {
  constructor() {
    this._ready = false;
    this._camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this._scene = new THREE.Scene();
    this._mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this._scene.add(this._mesh);

    this.transmittance = _makeTarget(
      ATM_LUT_SIZE.transmittance.width,
      ATM_LUT_SIZE.transmittance.height
    );
    this.multiScat = _makeTarget(
      ATM_LUT_SIZE.multiScat.width,
      ATM_LUT_SIZE.multiScat.height
    );
    this.skyView = _makeTarget(
      ATM_LUT_SIZE.skyView.width,
      ATM_LUT_SIZE.skyView.height
    );
    this.irradiance = _makeTarget(1, 1);

    this._transmittanceMat = new THREE.ShaderMaterial({
      vertexShader: _VS,
      fragmentShader: _TRANSMITTANCE_PS,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        bottomRadius: { value: 400.0 },
        topRadius: { value: 412.0 },
      },
    });

    this._multiScatMat = new THREE.ShaderMaterial({
      vertexShader: _VS,
      fragmentShader: _MULTISCAT_PS,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        bottomRadius: { value: 400.0 },
        topRadius: { value: 412.0 },
        tTransmittance: { value: this.transmittance.texture },
      },
    });

    this._skyViewMat = new THREE.ShaderMaterial({
      vertexShader: _VS,
      fragmentShader: _SKYVIEW_PS,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        bottomRadius: { value: 400.0 },
        topRadius: { value: 412.0 },
        viewHeight: { value: 400.1 },
        sunDirection: { value: new THREE.Vector3(0, 1, 0) },
        tTransmittance: { value: this.transmittance.texture },
        tMultiScat: { value: this.multiScat.texture },
      },
    });

    this._irradianceMat = new THREE.ShaderMaterial({
      vertexShader: _VS,
      fragmentShader: _IRRADIANCE_PS,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        bottomRadius: { value: 400.0 },
        topRadius: { value: 412.0 },
        sunDirection: { value: new THREE.Vector3(0, 1, 0) },
        tMultiScat: { value: this.multiScat.texture },
        tSkyView: { value: this.skyView.texture },
      },
    });

    this._lastBottom = -1;
    this._lastTop = -1;
    this._lastSun = new THREE.Vector3(Infinity, Infinity, Infinity);
    this._skyIrradiance = new THREE.Vector3(0.05, 0.08, 0.14);
    this._irradiancePixel = new Float32Array(4);
    this._tmpUp = new THREE.Vector3();
    this._tmpSunLocal = new THREE.Vector3();
  }

  get skyIrradiance() {
    return this._skyIrradiance;
  }

  get irradianceMap() {
    return this.irradiance.texture;
  }

  _render(renderer, material, target) {
    this._mesh.material = material;
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = true;
    renderer.setRenderTarget(target);
    renderer.clear();
    renderer.render(this._scene, this._camera);
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;
  }

  _readSkyIrradiance(renderer) {
    renderer.readRenderTargetPixels(
      this.irradiance,
      0,
      0,
      1,
      1,
      this._irradiancePixel
    );
    this._skyIrradiance.set(
      Math.max(this._irradiancePixel[0], 0),
      Math.max(this._irradiancePixel[1], 0),
      Math.max(this._irradiancePixel[2], 0)
    );
  }

  update(renderer, params) {
    const bottomRadiusKm = params.planetRadius * 0.001;
    const topRadiusKm = params.atmosphereRadius * 0.001;
    const sun = params.sunDirection;

    const radiiChanged =
      Math.abs(bottomRadiusKm - this._lastBottom) > 1e-4 ||
      Math.abs(topRadiusKm - this._lastTop) > 1e-4;
    const sunChanged = this._lastSun.distanceToSquared(sun) > 1e-8;

    const setRadii = (mat) => {
      mat.uniforms.bottomRadius.value = bottomRadiusKm;
      mat.uniforms.topRadius.value = topRadiusKm;
    };

    if (radiiChanged || !this._ready) {
      setRadii(this._transmittanceMat);
      this._render(renderer, this._transmittanceMat, this.transmittance);
      this._lastBottom = bottomRadiusKm;
      this._lastTop = topRadiusKm;
    }

    if (radiiChanged || sunChanged || !this._ready) {
      setRadii(this._multiScatMat);
      this._multiScatMat.uniforms.tTransmittance.value =
        this.transmittance.texture;
      this._render(renderer, this._multiScatMat, this.multiScat);
      this._lastSun.copy(sun);
    }

    // Sky-view: camera-relative height + sun in local up frame.
    this._tmpUp.copy(params.cameraPosition).sub(params.planetPosition);
    const eyeKm = this._tmpUp.length() * 0.001;
    let viewHeight = eyeKm;
    if (viewHeight < bottomRadiusKm + 0.002) {
      viewHeight = bottomRadiusKm + 0.002;
    }
    if (viewHeight > topRadiusKm - 0.002) {
      // Outside atmosphere: bake sky-view just under the top for limb lookups.
      viewHeight = topRadiusKm - 0.002;
    }

    this._tmpSunLocal.copy(sun);
    // Build a sun direction in a frame where +Y is planet up.
    const up = this._tmpUp.normalize();
    const sunZenith = THREE.MathUtils.clamp(sun.dot(up), -1, 1);
    this._tmpSunLocal.set(
      Math.sqrt(Math.max(1 - sunZenith * sunZenith, 0)),
      sunZenith,
      0
    );

    setRadii(this._skyViewMat);
    this._skyViewMat.uniforms.viewHeight.value = viewHeight;
    this._skyViewMat.uniforms.sunDirection.value.copy(this._tmpSunLocal);
    this._skyViewMat.uniforms.tTransmittance.value = this.transmittance.texture;
    this._skyViewMat.uniforms.tMultiScat.value = this.multiScat.texture;
    this._render(renderer, this._skyViewMat, this.skyView);

    setRadii(this._irradianceMat);
    this._irradianceMat.uniforms.sunDirection.value.copy(this._tmpSunLocal);
    this._irradianceMat.uniforms.tMultiScat.value = this.multiScat.texture;
    this._irradianceMat.uniforms.tSkyView.value = this.skyView.texture;
    this._render(renderer, this._irradianceMat, this.irradiance);
    this._readSkyIrradiance(renderer);

    this._ready = true;
  }

  dispose() {
    this.transmittance.dispose();
    this.multiScat.dispose();
    this.skyView.dispose();
    this.irradiance.dispose();
    this._transmittanceMat.dispose();
    this._multiScatMat.dispose();
    this._skyViewMat.dispose();
    this._irradianceMat.dispose();
  }
}
