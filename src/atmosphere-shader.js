// Atmosphere post-pass with Hillaire LUTs
// (transmittance, multi-scattering, sky-view).
import { ATM_COMMON, ATM_LUT_SIZE } from "./atmosphere-luts.js";

export const atmosphere_shader = (function () {
  const _VS = `precision highp float;

out vec2 vUv;

void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

  const _PS = `precision highp float;

#include <common>
#include <packing>

  #define AIR_STEPS 16

  in vec2 vUv;
  out vec4 out_FragColor;

  uniform sampler2D tDiffuse;
  uniform sampler2D tDepth;
  uniform float cameraNear;
  uniform float cameraFar;
  uniform vec3 cameraForward;
  uniform mat4 inverseProjection;
  uniform mat4 inverseView;

  uniform vec3 planetPosition;
  uniform float planetRadius;
  uniform float atmosphereRadius;

  uniform float logDepthBufFC;
  uniform vec3 sunDirection;

  uniform sampler2D tTransmittance;
  uniform sampler2D tMultiScat;
  uniform sampler2D tSkyView;
  uniform float skyViewHeight;
  uniform float useAtmosphereLuts;

${ATM_COMMON}

  vec3 _ScreenToWorld(vec3 posS) {
    float depthValue = posS.z;
    float v_depth = pow(2.0, depthValue / (logDepthBufFC * 0.5));
    float z_view = v_depth - 1.0;

    vec4 posCLIP = vec4(posS.xy * 2.0 - 1.0, 0.0, 1.0);
    vec4 posVS = inverseProjection * posCLIP;
    posVS = vec4(posVS.xyz / posVS.w, 1.0);
    posVS.xyz = normalize(posVS.xyz) * z_view;
    return (inverseView * posVS).xyz;
  }

  vec3 sunTransmittanceToLUT(vec3 p, float radiusKm, float heightKm, vec3 sunDir) {
    float r = length(p);
    float muS = dot(p, sunDir) / max(r, 1e-4);
    vec2 ground;
    if (sphereSpan(p, sunDir, radiusKm, ground) && ground.x > 0.0) {
      return vec3(0.0);
    }
    return sampleTransmittanceLUT(
        tTransmittance, radiusKm, radiusKm + heightKm, r, muS);
  }

  void airProperties(
      vec3 p, float r, float pathRamp, vec3 phase, vec3 sunlight,
      float radiusKm, float heightKm, float viewMu,
      out vec3 extinction, out vec3 source) {
    float h = max(0.0, r - radiusKm);
    vec2 density = exp(-h / SCALE_HEIGHT);
    vec3 rayleigh = BETA_RAYLEIGH * density.x;
    vec3 mie = BETA_MIE * density.y;

    float muS = dot(p, sunDirection) / max(r, 1e-4);
    float sunGate = smoothstep(-0.05, 0.35, muS);

    vec3 light = sunlight * SOLAR_EXPOSURE * SUN_LIGHT_COLOR * sunGate;
    extinction = rayleigh + mie * MIE_EXTINCTION_SCALE;
    source = (rayleigh * phase.x + mie * phase.y * pathRamp) * light;

    // Multi-scattering contribution (Hillaire isotropic multi-scatter).
    if (useAtmosphereLuts > 0.5) {
      vec3 multi = sampleMultiScatLUT(
          tMultiScat, radiusKm, radiusKm + heightKm, r, muS);
      source += (rayleigh + mie) * multi * sunGate;
    }

    // Ground fog: marched with the air in the bottom 6 km.
    vec3 fogScatter;
    vec3 fogExt;
    sampleGroundFog(p, h, viewMu, pathRamp, fogScatter, fogExt);
    extinction += fogExt;
    source += fogScatter * light;

    source *= AIR_TINT;
  }

  void integrate(
      vec3 extinction, vec3 source, float lengthKm,
      inout vec3 scatter, inout vec3 transmittance) {
    vec3 opticalDepth = extinction * lengthKm;
    vec3 stepTransmittance = exp(-opticalDepth);
    vec3 weight = (1.0 - stepTransmittance) / max(opticalDepth, vec3(0.00001));
    weight = mix(weight, vec3(1.0), lessThan(opticalDepth, vec3(0.0001)));
    scatter += transmittance * source * lengthKm * weight;
    transmittance *= stepTransmittance;
  }

  float marchSamplePoint(float previous, float next) {
    return mix(previous, next, 0.5);
  }

  void marchAir(
      vec3 eyeKm, vec3 ray, float start, float end, float pathRamp, vec3 phase,
      float radiusKm, float heightKm,
      inout vec3 scatter, inout vec3 transmittance) {
    if (end <= start) {
      return;
    }

    float distanceKm = end - start;
    bool denserAtStart = dot(eyeKm, ray) + (start + end) * 0.5 >= 0.0;
    float previous = 0.0;

    for (int i = 0; i < 20; i++) {
      if (i >= AIR_STEPS) {
        break;
      }
      float f = float(i + 1) / float(AIR_STEPS);
      float next = denserAtStart ? f * f : f * (2.0 - f);
      float sampleDistance = start + distanceKm * marchSamplePoint(previous, next);
      vec3 p = eyeKm + ray * sampleDistance;
      float r = length(p);

      vec3 sunlight = useAtmosphereLuts > 0.5
          ? sunTransmittanceToLUT(p, radiusKm, heightKm, sunDirection)
          : vec3(1.0);
      // Extra fog extinction toward the sun (same fog layer).
      float h = max(0.0, r - radiusKm);
      vec3 fogS;
      vec3 fogE;
      sampleGroundFog(p, h, 1.0, 1.0, fogS, fogE);
      sunlight *= exp(-fogE * min(h + 1.0, FOG_MAX_HEIGHT_KM) * 0.35);

      vec3 extinction;
      vec3 source;
      airProperties(
          p, r, pathRamp, phase, sunlight, radiusKm, heightKm,
          dot(ray, sunDirection), extinction, source);
      integrate(extinction, source, distanceKm * (next - previous), scatter, transmittance);
      previous = next;
    }
  }

  vec3 sampleSkyView(
      vec3 eyeKm, vec3 ray, vec3 sunDir, float radiusKm, float heightKm) {
    float viewHeight = clamp(
        skyViewHeight, radiusKm + 0.002, radiusKm + heightKm - 0.002);
    vec3 up = normalize(eyeKm);
    float viewZenith = dot(ray, up);

    // Light-view cos in the sky-view frame (sun projected on local horizon).
    vec3 sunHoriz = sunDir - up * dot(sunDir, up);
    vec3 viewHoriz = ray - up * viewZenith;
    float sunHorizLen = length(sunHoriz);
    float viewHorizLen = length(viewHoriz);
    float lightView = 0.0;
    if (sunHorizLen > 1e-5 && viewHorizLen > 1e-5) {
      lightView = dot(normalize(viewHoriz), normalize(sunHoriz));
    }

    vec2 ground;
    bool intersectGround =
        sphereSpan(eyeKm, ray, radiusKm, ground) && ground.x > 0.0;

    vec2 uv;
    skyViewLutParamsToUv(
        radiusKm, viewHeight, intersectGround, viewZenith, lightView, uv);
    return texture(tSkyView, clamp(uv, vec2(0.0), vec2(1.0))).rgb;
  }

  void main() {
    float z = texture(tDepth, vUv).x;
    vec3 posWS = _ScreenToWorld(vec3(vUv, z));
    vec3 eye = cameraPosition - planetPosition;
    vec3 ray = normalize(posWS - cameraPosition);

    vec3 eyeKm = eye * 0.001;
    float radiusKm = planetRadius * 0.001;
    float heightKm = max(0.001, (atmosphereRadius - planetRadius) * 0.001);
    float totalRadiusKm = radiusKm + heightKm;

    bool skyPixel = z >= 0.999999;
    float maxRayDistanceKm = skyPixel
        ? 1e9
        : length(posWS - cameraPosition) * 0.001;

    vec3 sceneColor = texture(tDiffuse, vUv).xyz;
    vec3 scatter = vec3(0.0);
    vec3 transmittance = vec3(1.0);

    vec3 sunDir = normalize(sunDirection);
    float eyeRadiusKm = length(eyeKm);
    float eyeHeightKm = eyeRadiusKm - radiusKm;
    // Sky-view is a surface daytime-sky tool. Using it in the upper
    // shell kills the orbit limb march and leaves a black gap under the stars.
    // Fade it in only once we are well below the top of the atmosphere.
    float skyViewStartKm = max(heightKm * 0.35, 8.0);
    float skyViewWeight = useAtmosphereLuts > 0.5
        ? 1.0 - saturate(eyeHeightKm / skyViewStartKm)
        : 0.0;
    skyViewWeight = smoothstep(0.0, 1.0, skyViewWeight);
    skyViewWeight *= step(-0.5, eyeHeightKm);

    vec2 atmSpan;
    if (sphereSpan(eyeKm, ray, totalRadiusKm, atmSpan)) {
      float start = max(atmSpan.x, 0.0);
      float end = min(atmSpan.y, maxRayDistanceKm);

      vec2 ground;
      bool hitGround = sphereSpan(eyeKm, ray, radiusKm, ground) && ground.x > 0.0;
      if (hitGround) {
        end = min(end, ground.x);
        // Soft orbit hole fill — hard replace made a black shelf under the limb
        // the moment depth missed the mesh.
        if (skyPixel) {
          float hole = smoothstep(heightKm * 0.15, heightKm * 0.85, eyeHeightKm);
          sceneColor = mix(sceneColor, vec3(0.01, 0.012, 0.02), hole);
        }
      }

      // Sky-view only for true sky (misses the planet) and only near the surface.
      bool skyViewPath = skyPixel && !hitGround && skyViewWeight > 0.001;

      // Always keep the live march through entry — it owns the orbital limb.
      vec3 marchScatter = vec3(0.0);
      vec3 marchT = vec3(1.0);
      if (end > start) {
        float pathKm = end - start;
        float pathRamp = mieRampAt(pathKm);
        float mu = dot(ray, sunDir);
        vec3 phase = vec3(rayleighPhase(mu), miePhase(mu, MIE_G), 0.0);

        float closest = clamp(-dot(eyeKm, ray), start, end);
        marchAir(
            eyeKm, ray, start, closest, pathRamp, phase,
            radiusKm, heightKm, marchScatter, marchT);
        marchAir(
            eyeKm, ray, closest, end, pathRamp, phase,
            radiusKm, heightKm, marchScatter, marchT);
      }

      if (skyViewPath) {
        vec3 skyL = sampleSkyView(eyeKm, ray, sunDir, radiusKm, heightKm);
        vec3 up = eyeKm / max(eyeRadiusKm, 1e-4);
        float viewZenith = dot(ray, up);
        vec3 skyT = sampleTransmittanceLUT(
            tTransmittance, radiusKm, totalRadiusKm, eyeRadiusKm, viewZenith);

        // Blend luminance only; keep march transmittance so stars do not pop
        // off when sky-view optical depth is thicker than the live path.
        scatter = mix(marchScatter, skyL, skyViewWeight);
        transmittance = marchT;
        // Near the ground, also pull transmittance toward the sky LUT.
        transmittance = mix(transmittance, min(transmittance, skyT), skyViewWeight * 0.85);
      } else {
        scatter = marchScatter;
        transmittance = marchT;
      }
    }

    vec3 color = sceneColor * transmittance + scatter;

    // Stronger LDR compress for SOLAR_EXPOSURE 8.
    color = color / (vec3(1.0) + color * 0.35);
    color = pow(max(color, vec3(0.0)), vec3(1.0 / 2.2));

    out_FragColor = vec4(color, 1.0);
  }
  `;

  return {
    VS: _VS,
    PS: _PS,
    LUT_SIZE: ATM_LUT_SIZE,
  };
})();
