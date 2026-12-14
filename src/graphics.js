import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.0/build/three.module.js";
import Stats from "https://cdn.jsdelivr.net/npm/three@0.181.0/examples/jsm/libs/stats.module.js";
import WebGL from "https://cdn.jsdelivr.net/npm/three@0.181.0/examples/jsm/capabilities/WebGL.js";

import { RenderPass } from "https://cdn.jsdelivr.net/npm/three@0.181.0/examples/jsm/postprocessing/RenderPass.js";
import { ShaderPass } from "https://cdn.jsdelivr.net/npm/three@0.181.0/examples/jsm/postprocessing/ShaderPass.js";
import { FXAAShader } from "https://cdn.jsdelivr.net/npm/three@0.181.0/examples/jsm/shaders/FXAAShader.js";
import { EffectComposer } from "https://cdn.jsdelivr.net/npm/three@0.181.0/examples/jsm/postprocessing/EffectComposer.js";

import { atmosphere_shader } from "./atmosphere-shader.js";
import { AtmosphereLUTs } from "./atmosphere-luts.js";
import { terrain_constants } from "./terrain-constants.js";

export const graphics = (function () {
  function _GetImageData(image) {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;

    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);

    return context.getImageData(0, 0, image.width, image.height);
  }

  function _GetPixel(imagedata, x, y) {
    const position = (x + imagedata.width * y) * 4;
    const data = imagedata.data;
    return {
      r: data[position],
      g: data[position + 1],
      b: data[position + 2],
      a: data[position + 3],
    };
  }

  class _Graphics {
    constructor(game) {}

    Initialize() {
      if (!WebGL.isWebGL2Available()) {
        return false;
      }

      this._resolutionScale = 1.0;
      this._shadowFocus = new THREE.Vector3(0, 0, 0);
      this._currentSunDirection = new THREE.Vector3(1, 1, -1).normalize();

      const canvas = document.createElement("canvas");
      const context = canvas.getContext("webgl2", { alpha: false });

      this._threejs = new THREE.WebGLRenderer({
        canvas: canvas,
        context: context,
        antialias: false,
        logarithmicDepthBuffer: true,
      });
      this._threejs.outputColorSpace = THREE.LinearSRGBColorSpace;
      this._threejs.setPixelRatio(window.devicePixelRatio);
      this._threejs.setSize(window.innerWidth, window.innerHeight);
      this._threejs.autoClear = false;
      this._threejs.shadowMap.enabled = true;
      this._threejs.shadowMap.type = THREE.PCFSoftShadowMap;

      const target = document.getElementById("target");
      target.appendChild(this._threejs.domElement);

      this._stats = new Stats();

      window.addEventListener(
        "resize",
        () => {
          this._OnWindowResize();
        },
        false
      );

      const fov = 60;
      const aspect = 1920 / 1080;
      const near = 0.1;
      const far = 10000000.0;
      this._camera = new THREE.PerspectiveCamera(fov, aspect, near, far);
      this._camera.position.set(75, 20, 0);

      this._scene = new THREE.Scene();
      this._scene.background = new THREE.Color(0xaaaaaa);

      const renderPass = new RenderPass(this._scene, this._camera);
      const fxaaPass = new ShaderPass(FXAAShader);

      this._composer = new EffectComposer(this._threejs);
      this._composer.addPass(renderPass);
      this._composer.addPass(fxaaPass);

      const params = {
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        format: THREE.RGBAFormat,
        type: THREE.FloatType,
        generateMipmaps: false,
      };

      const targetWidth = Math.floor(window.innerWidth * this._resolutionScale);
      const targetHeight = Math.floor(
        window.innerHeight * this._resolutionScale
      );
      this._target = new THREE.WebGLRenderTarget(
        targetWidth,
        targetHeight,
        params
      );
      this._target.stencilBuffer = false;
      this._target.depthBuffer = true;
      this._target.depthTexture = new THREE.DepthTexture();
      this._target.depthTexture.format = THREE.DepthFormat;
      this._target.depthTexture.type = THREE.FloatType;
      this._target.texture.colorSpace = THREE.LinearSRGBColorSpace;

      this._threejs.setRenderTarget(this._target);

      const logDepthBufFC = 2.0 / (Math.log(this._camera.far + 1.0) / Math.LN2);

      this._postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this._atmosphereLuts = new AtmosphereLUTs();
      this._skyIrradiance = new THREE.Vector3(0, 0, 0);
      this._planetPosition = new THREE.Vector3(0, 0, 0);
      this._depthPass = new THREE.ShaderMaterial({
        vertexShader: atmosphere_shader.VS,
        fragmentShader: atmosphere_shader.PS,
        glslVersion: THREE.GLSL3,
        uniforms: {
          cameraNear: { value: this.Camera.near },
          cameraFar: { value: this.Camera.far },
          cameraPosition: { value: this.Camera.position },
          cameraForward: { value: null },
          tDiffuse: { value: null },
          tDepth: { value: null },
          inverseProjection: { value: null },
          inverseView: { value: null },
          planetPosition: { value: null },
          planetRadius: { value: null },
          atmosphereRadius: { value: null },
          logDepthBufFC: { value: logDepthBufFC },
          sunDirection: { value: new THREE.Vector3(1, 1, -1).normalize() },
          tTransmittance: {
            value: this._atmosphereLuts.transmittance.texture,
          },
          tMultiScat: { value: this._atmosphereLuts.multiScat.texture },
          tSkyView: { value: this._atmosphereLuts.skyView.texture },
          skyViewHeight: { value: 400.1 },
          useAtmosphereLuts: { value: 1.0 },
        },
      });
      var postPlane = new THREE.PlaneGeometry(2, 2);
      var postQuad = new THREE.Mesh(postPlane, this._depthPass);
      this._postScene = new THREE.Scene();
      this._postScene.add(postQuad);

      this._CreateLights();

      this._atmosphereEnabled = true;

      return true;
    }

    get SkyIrradiance() {
      return this._skyIrradiance;
    }

    _CreateLights() {
      this._sunLight = new THREE.DirectionalLight(0xffffff, 2.4);
      this._sunLight.position.set(100, 100, -100);
      this._sunLight.target.position.copy(this._shadowFocus);
      this._sunLight.castShadow = true;

      const shadowCam = this._sunLight.shadow.camera;
      const shadowBounds = 500000;
      shadowCam.left = -shadowBounds;
      shadowCam.right = shadowBounds;
      shadowCam.top = shadowBounds;
      shadowCam.bottom = -shadowBounds;
      shadowCam.near = 5000;
      shadowCam.far = 1500000;
      this._sunLight.shadow.mapSize.set(4096, 4096);
      this._sunLight.shadow.bias = -0.0005;

      this._scene.add(this._sunLight);

      this._skyAmbient = new THREE.HemisphereLight(0xb7d7ff, 0x3b2a1a, 0.45);
      this._scene.add(this._skyAmbient);
    }

    UpdateLights(sunDirection) {
      const lightDistance = 1000000;
      this._sunLight.position
        .copy(sunDirection)
        .multiplyScalar(lightDistance)
        .add(this._shadowFocus);
      this._sunLight.target.position.copy(this._shadowFocus);
      this._sunLight.target.updateMatrixWorld();
      this._sunLight.updateMatrixWorld();
    }

    _OnWindowResize() {
      this._camera.aspect = window.innerWidth / window.innerHeight;
      this._camera.updateProjectionMatrix();
      this._threejs.setSize(window.innerWidth, window.innerHeight);
      this._composer.setSize(window.innerWidth, window.innerHeight);
      const targetWidth = Math.floor(window.innerWidth * this._resolutionScale);
      const targetHeight = Math.floor(
        window.innerHeight * this._resolutionScale
      );
      this._target.setSize(targetWidth, targetHeight);
    }

    get Scene() {
      return this._scene;
    }

    get Camera() {
      return this._camera;
    }

    UpdateSunDirection(sunDirection) {
      if (this._sunLight) {
        this._currentSunDirection.copy(sunDirection);
        this.UpdateLights(sunDirection);
      }
      if (this._depthPass && this._depthPass.uniforms.sunDirection) {
        this._depthPass.uniforms.sunDirection.value.copy(sunDirection);
      }
    }

    _UpdateAtmosphereLutsAndSkyLight() {
      if (!this._atmosphereLuts) {
        return;
      }

      const planetRadius = this._depthPass.uniforms.planetRadius.value;
      if (planetRadius == null || !(planetRadius > 0)) {
        return;
      }

      const atmosphereRadius =
        this._depthPass.uniforms.atmosphereRadius.value ??
        planetRadius * terrain_constants.ATMOSPHERE_RADIUS_SCALE;

      this._atmosphereLuts.update(this._threejs, {
        planetRadius,
        atmosphereRadius,
        sunDirection: this._currentSunDirection,
        cameraPosition: this._camera.position,
        planetPosition: this._planetPosition,
      });

      this._depthPass.uniforms.tTransmittance.value =
        this._atmosphereLuts.transmittance.texture;
      this._depthPass.uniforms.tMultiScat.value =
        this._atmosphereLuts.multiScat.texture;
      this._depthPass.uniforms.tSkyView.value =
        this._atmosphereLuts.skyView.texture;

      const eyeKm =
        this._camera.position.distanceTo(this._planetPosition) * 0.001;
      const bottomKm = planetRadius * 0.001;
      const topKm = atmosphereRadius * 0.001;
      this._depthPass.uniforms.skyViewHeight.value = THREE.MathUtils.clamp(
        eyeKm,
        bottomKm + 0.002,
        topKm - 0.002
      );

      this._skyIrradiance.copy(this._atmosphereLuts.skyIrradiance);
      if (this._skyAmbient) {
        const sky = this._skyIrradiance;
        this._skyAmbient.color.setRGB(sky.x, sky.y, sky.z);
        this._skyAmbient.groundColor.setRGB(
          sky.x * 0.35,
          sky.y * 0.25,
          sky.z * 0.15
        );
        this._skyAmbient.intensity = 1.0;
      }
    }

    Render(timeInSeconds) {
      if (this._atmosphereEnabled) {
        this._UpdateAtmosphereLutsAndSkyLight();

        this._threejs.setRenderTarget(this._target);

        this._threejs.clear();
        this._threejs.render(this._scene, this._camera);

        this._threejs.setRenderTarget(null);

        const forward = new THREE.Vector3();
        this._camera.getWorldDirection(forward);

        this._depthPass.uniforms.inverseProjection.value =
          this._camera.projectionMatrixInverse;
        this._depthPass.uniforms.inverseView.value = this._camera.matrixWorld;
        this._depthPass.uniforms.tDiffuse.value = this._target.texture;
        this._depthPass.uniforms.tDepth.value = this._target.depthTexture;
        this._depthPass.uniforms.cameraNear.value = this._camera.near;
        this._depthPass.uniforms.cameraFar.value = this._camera.far;
        this._depthPass.uniforms.cameraPosition.value = this._camera.position;
        this._depthPass.uniforms.cameraForward.value = forward;
        this._depthPass.uniforms.planetPosition.value = this._planetPosition;
        this._depthPass.uniformsNeedUpdate = true;

        this._threejs.render(this._postScene, this._postCamera);
      } else {
        this._threejs.setRenderTarget(null);
        this._threejs.clear();
        this._threejs.render(this._scene, this._camera);
      }

      this._stats.update();
    }

    SetAtmosphereEnabled(enabled) {
      this._atmosphereEnabled = enabled;
    }

    SetResolutionScale(scale) {
      this._resolutionScale = scale;
      const targetWidth = Math.floor(window.innerWidth * this._resolutionScale);
      const targetHeight = Math.floor(
        window.innerHeight * this._resolutionScale
      );
      this._target.setSize(targetWidth, targetHeight);
    }

    SetShadowFocus(focus) {
      this._shadowFocus.copy(focus);
      if (this._sunLight) {
        this.UpdateLights(this._currentSunDirection);
      }
    }
  }

  return {
    Graphics: _Graphics,
    GetPixel: _GetPixel,
    GetImageData: _GetImageData,
  };
})();
