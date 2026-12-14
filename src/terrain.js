import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.0/build/three.module.js";

import { noise } from "./noise.js";
import { quadtree } from "./quadtree.js";
import { terrain_shader } from "./terrain-shader.js";
import { terrain_builder_threaded } from "./terrain-builder-threaded.js";
import { terrain_constants } from "./terrain-constants.js";
import { texture_splatter } from "./texture-splatter.js";
import { textures } from "./textures.js";
import { utils } from "./utils.js";
import { ocean } from "./ocean.js";
import { scenery_controller } from "./scenery-controller.js";

export const terrain = (function () {
  class TerrainChunkManager {
    constructor(params) {
      this._Init(params);
    }

    _Init(params) {
      this._params = params;
      this._params.guiParams = this._params.guiParams || {};

      this._radius = params.radius || terrain_constants.PLANET_RADIUS;
      this._center = params.center
        ? params.center.clone()
        : new THREE.Vector3(0, 0, 0);
      this._shape = params.shape || "planet";
      this._shapeParams = params.shapeParams || {};

      const loader = new THREE.TextureLoader();
      const noiseUniform = { value: null };

      const diffuse = new textures.TextureAtlas(params);
      diffuse.Load("diffuse", [
        "./resources/dirt_01_diffuse-1024.png",
        "./resources/grass1-albedo3-1024.png",
        "./resources/sandyground-albedo-1024.png",
        "./resources/worn-bumpy-rock-albedo-1024.png",
        "./resources/rock-snow-ice-albedo-1024.png",
        "./resources/snow-packed-albedo-1024.png",
        "./resources/rough-wet-cobble-albedo-1024.png",
        "./resources/sandy-rocks1-albedo-1024.png",
      ]);
      diffuse.onLoad = () => {
        this._material.uniforms.diffuseMap.value =
          diffuse.Info["diffuse"].atlas;
      };

      const normal = new textures.TextureAtlas(params);
      normal.Load("normal", [
        "./resources/dirt_01_normal-1024.jpg",
        "./resources/grass1-normal-1024.jpg",
        "./resources/sandyground-normal-1024.jpg",
        "./resources/worn-bumpy-rock-normal-1024.jpg",
        "./resources/rock-snow-ice-normal-1024.jpg",
        "./resources/snow-packed-normal-1024.jpg",
        "./resources/rough-wet-cobble-normal-1024.jpg",
        "./resources/sandy-rocks1-normal-1024.jpg",
      ]);
      normal.onLoad = () => {
        this._material.uniforms.normalMap.value = normal.Info["normal"].atlas;
      };

      this._material = new THREE.ShaderMaterial({
        uniforms: {
          diffuseMap: { value: null },
          normalMap: { value: null },
          noiseMap: noiseUniform,
          logDepthBufFC: {
            value: 2.0 / (Math.log(params.camera.far + 1.0) / Math.LN2),
          },
          sunDirection: {
            value: new THREE.Vector3(1, 1, -1).normalize(),
          },
          ambientLightIntensity: {
            value:
              params.ambientLightIntensity ??
              terrain_constants.AMBIENT_LIGHT_INTENSITY,
          },
          skyIrradiance: {
            value: new THREE.Vector3(0, 0, 0),
          },
          shadowMap: {
            value: null,
          },
          shadowMatrix: {
            value: new THREE.Matrix4(),
          },
          shadowMapSize: {
            value: new THREE.Vector2(1, 1),
          },
          shadowBias: {
            value: 0.001,
          },
          shadowStrength: {
            value: 1.0,
          },
          shadowFilterRadius: {
            value: 1.5,
          },
        },
        vertexShader: terrain_shader.VS,
        fragmentShader: terrain_shader.PS,
        side: THREE.FrontSide,
        vertexColors: true,
        glslVersion: THREE.GLSL3,
      });

      loader.load(
        "./resources/simplex-noise.png",
        (texture) => {
          texture.wrapS = THREE.RepeatWrapping;
          texture.wrapT = THREE.RepeatWrapping;
          texture.name = "terrain:noiseMap";
          texture.userData = texture.userData || {};
          texture.userData.sourcePath = "./resources/simplex-noise.png";
          noiseUniform.value = texture;
        },
        undefined,
        (err) => {
          console.error(
            "Failed to load terrain noise texture",
            err,
            "./resources/simplex-noise.png"
          );
        }
      );

      this._builder =
        new terrain_builder_threaded.TerrainChunkRebuilder_Threaded();

      this._shadowParams = {
        bias: 0.0008,
        strength: 1.0,
        filterRadius: 2.0,
      };

      this._sunLight = this._FindSunLight(params.scene);

      this._InitNoise(params);
      this._InitBiomes(params);
      this._InitTerrain(params);

      // Initialize ocean for planet and ring-shaped terrain
      if (this._shape === "planet" || this._shape === "ring") {
        this._ocean = new ocean.OceanChunkManager({
          camera: params.camera,
          scene: params.scene,
          gui: params.gui,
          guiParams: params.guiParams,
          radius: this._radius,
          center: this._center,
          shape: this._shape,
          shapeParams: this._shapeParams,
        });

        // Initialize scenery controller for planet and ring-shaped terrain
        // Note: scenery controller needs the terrain manager (this) as a parameter
        if (this._shape === "planet" || this._shape === "ring") {
          this._scenery = new scenery_controller.SceneryController({
            camera: params.camera,
            scene: params.scene,
            terrainManager: this,
            radius: this._radius,
            center: this._center,
            shape: this._shape,
            shapeParams: this._shapeParams,
          });
        } else {
          this._scenery = null;
        }
      } else {
        this._ocean = null;
        this._scenery = null;
      }
    }

    _InitNoise(params) {
      params.guiParams.noise = {
        octaves: 13,
        persistence: 0.5,
        lacunarity: 1.6,
        exponentiation: 7.5,
        height: terrain_constants.NOISE_HEIGHT,
        scale: terrain_constants.NOISE_SCALE,
        seed: 1,
      };

      const onNoiseChanged = () => {
        // Pass updated noise params to rebuild
        this._builder.Rebuild(this._chunks, {
          noiseParams: this._noiseParams,
          biomesParams: this._biomesParams || {},
          colourNoiseParams: this._colourNoiseParams || {},
          colourGeneratorParams: {
            biomeGeneratorParams: this._biomesParams || {},
            colourNoiseParams: this._colourNoiseParams || {},
          },
        });
      };

      if (params.gui) {
        const noiseRollup = params.gui.addFolder("Terrain.Noise");
        noiseRollup
          .add(params.guiParams.noise, "scale", 32.0, 4096.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.noise, "octaves", 1, 20, 1)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.noise, "persistence", 0.25, 1.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.noise, "lacunarity", 0.01, 4.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.noise, "exponentiation", 0.1, 10.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.noise, "height", 0, 20000)
          .onChange(onNoiseChanged);
      }

      this._noise = new noise.Noise(params.guiParams.noise);
      this._noiseParams = params.guiParams.noise;

      params.guiParams.heightmap = {
        height: 16,
      };

      if (params.gui) {
        const heightmapRollup = params.gui.addFolder("Terrain.Heightmap");
        heightmapRollup
          .add(params.guiParams.heightmap, "height", 0, 128)
          .onChange(onNoiseChanged);
      }
    }

    _InitBiomes(params) {
      params.guiParams.biomes = {
        octaves: 2,
        persistence: 0.5,
        lacunarity: 2.0,
        scale: 2048.0,
        noiseType: "simplex",
        seed: 2,
        exponentiation: 1,
        height: 1.0,
      };

      const onNoiseChanged = () => {
        // Pass updated biome params to rebuild
        this._builder.Rebuild(this._chunks, {
          noiseParams: this._noiseParams || {},
          biomesParams: this._biomesParams,
          colourNoiseParams: this._colourNoiseParams || {},
          colourGeneratorParams: {
            biomeGeneratorParams: this._biomesParams,
            colourNoiseParams: this._colourNoiseParams || {},
          },
        });
      };

      if (params.gui) {
        const noiseRollup = params.gui.addFolder("Terrain.Biomes");
        noiseRollup
          .add(params.guiParams.biomes, "scale", 64.0, 4096.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.biomes, "octaves", 1, 20, 1)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.biomes, "persistence", 0.01, 1.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.biomes, "lacunarity", 0.01, 4.0)
          .onChange(onNoiseChanged);
        noiseRollup
          .add(params.guiParams.biomes, "exponentiation", 0.1, 10.0)
          .onChange(onNoiseChanged);
      }

      this._biomes = new noise.Noise(params.guiParams.biomes);
      this._biomesParams = params.guiParams.biomes;

      const colourParams = {
        octaves: 1,
        persistence: 0.5,
        lacunarity: 2.0,
        exponentiation: 1.0,
        scale: 256.0,
        noiseType: "simplex",
        seed: 2,
        height: 1.0,
      };
      this._colourNoise = new noise.Noise(colourParams);
      this._colourNoiseParams = colourParams;
    }

    _InitTerrain(params) {
      params.guiParams.terrain = {
        wireframe: false,
        shadowStrength: this._shadowParams.strength,
        shadowBias: this._shadowParams.bias,
        shadowFilterRadius: this._shadowParams.filterRadius,
      };

      this._groups = [...new Array(6)].map((_) => new THREE.Group());
      params.scene.add(...this._groups);

      if (params.gui) {
        const terrainRollup = params.gui.addFolder("Terrain");
        terrainRollup
          .add(params.guiParams.terrain, "wireframe")
          .onChange(() => {
            for (let k in this._chunks) {
              this._chunks[k].chunk._plane.material.wireframe =
                params.guiParams.terrain.wireframe;
            }
          });
        terrainRollup
          .add(params.guiParams.terrain, "shadowStrength", 0.0, 1.0)
          .onChange((value) => {
            this._shadowParams.strength = value;
            if (this._material && this._material.uniforms.shadowStrength) {
              this._material.uniforms.shadowStrength.value = value;
            }
          });
        terrainRollup
          .add(params.guiParams.terrain, "shadowBias", 0.0, 0.01)
          .onChange((value) => {
            this._shadowParams.bias = value;
            if (this._material && this._material.uniforms.shadowBias) {
              this._material.uniforms.shadowBias.value = value;
            }
          });
        terrainRollup
          .add(params.guiParams.terrain, "shadowFilterRadius", 0.0, 4.0)
          .onChange((value) => {
            this._shadowParams.filterRadius = value;
            if (this._material && this._material.uniforms.shadowFilterRadius) {
              this._material.uniforms.shadowFilterRadius.value = value;
            }
          });
      }

      this._chunks = {};
      this._params = params;
    }

    _FindSunLight(scene) {
      let result = null;
      if (!scene) {
        return result;
      }
      scene.traverse((obj) => {
        if (!result && obj instanceof THREE.DirectionalLight) {
          result = obj;
        }
      });
      return result;
    }

    _UpdateShadowUniforms() {
      if (!this._material || !this._material.uniforms) {
        return;
      }

      if (!this._sunLight || !this._sunLight.parent) {
        this._sunLight = this._FindSunLight(this._params.scene);
      }

      if (
        !this._sunLight ||
        !this._sunLight.castShadow ||
        !this._sunLight.shadow ||
        !this._sunLight.shadow.map
      ) {
        return;
      }

      const uniforms = this._material.uniforms;
      uniforms.shadowMap.value = this._sunLight.shadow.map.texture;
      uniforms.shadowMatrix.value.copy(this._sunLight.shadow.matrix);
      uniforms.shadowMapSize.value.set(
        this._sunLight.shadow.mapSize.x,
        this._sunLight.shadow.mapSize.y
      );
      uniforms.shadowBias.value = this._shadowParams.bias;
      uniforms.shadowStrength.value = this._shadowParams.strength;
      uniforms.shadowFilterRadius.value = this._shadowParams.filterRadius;
    }

    _CreateTerrainChunk(group, groupTransform, offset, width, resolution) {
      const params = {
        group: group,
        transform: groupTransform,
        material: this._material,
        width: width,
        offset: offset,
        origin: this._params.camera.position.clone(),
        radius: this._radius,
        center: this._center,
        shape: this._shape,
        shapeParams: this._shapeParams,
        resolution: resolution,
        biomeGenerator: this._biomes,
        colourGenerator: new texture_splatter.TextureSplatter({
          biomeGenerator: this._biomes,
          colourNoise: this._colourNoise,
        }),
        heightGenerators: [
          new texture_splatter.HeightGenerator(
            this._noise,
            offset,
            100000,
            100000 + 1
          ),
        ],
        noiseParams: this._noiseParams,
        colourNoiseParams: this._colourNoiseParams,
        biomesParams: this._biomesParams,
        colourGeneratorParams: {
          biomeGeneratorParams: this._biomesParams,
          colourNoiseParams: this._colourNoiseParams,
        },
        heightGeneratorsParams: {
          min: 100000,
          max: 100000 + 1,
        },
      };

      return this._builder.AllocateChunk(params);
    }

    Update(timeInSeconds) {
      this._builder.Update();
      if (!this._builder.Busy) {
        this._UpdateVisibleChunks_Quadtree();
      }

      this._UpdateShadowUniforms();

      const cameraPosition = this._params.camera.position;

      for (let k in this._chunks) {
        this._chunks[k].chunk.Update(cameraPosition);
      }
      for (let c of this._builder._old) {
        c.chunk.Update(cameraPosition);
      }

      if (this._params.scattering) {
        const atmosphereScale =
          this._params.atmosphereRadiusScale ??
          terrain_constants.ATMOSPHERE_RADIUS_SCALE;
        this._params.scattering.uniforms.planetRadius.value = this._radius;
        this._params.scattering.uniforms.atmosphereRadius.value =
          this._radius * atmosphereScale;
      }

      // Sky irradiance for daytime ground lighting (from atmosphere LUT pass).
      const graphics = this._params.game && this._params.game.graphics_;
      if (
        graphics &&
        graphics.SkyIrradiance &&
        this._material &&
        this._material.uniforms.skyIrradiance
      ) {
        this._material.uniforms.skyIrradiance.value.copy(graphics.SkyIrradiance);
        if (this._ocean && this._ocean.SetSkyIrradiance) {
          this._ocean.SetSkyIrradiance(graphics.SkyIrradiance);
        }
      }

      // Update ocean if it exists
      if (this._ocean) {
        this._ocean.Update(timeInSeconds);
      }

      // Update scenery if it exists
      if (this._scenery) {
        this._scenery.Update();
      }
    }

    _UpdateVisibleChunks_Quadtree() {
      function _Key(c) {
        return (
          c.position[0] +
          "/" +
          c.position[1] +
          " [" +
          c.size +
          "]" +
          " [" +
          c.index +
          "]"
        );
      }

      const q = new quadtree.CubeQuadTree({
        radius: this._radius,
        min_node_size: terrain_constants.QT_MIN_CELL_SIZE,
      });

      const cameraPosition = this._params.camera.position.clone();
      if (this._shape === "ring") {
        cameraPosition.sub(this._center);
      }
      q.Insert(cameraPosition);

      const sides = q.GetChildren();

      let newTerrainChunks = {};
      const center = new THREE.Vector3();
      const dimensions = new THREE.Vector3();
      for (let i = 0; i < sides.length; i++) {
        for (let c of sides[i].children) {
          c.bounds.getCenter(center);
          c.bounds.getSize(dimensions);

          const child = {
            index: i,
            group: this._groups[i],
            transform: sides[i].transform,
            position: [center.x, center.y, center.z],
            bounds: c.bounds,
            size: dimensions.x,
          };

          const k = _Key(child);
          newTerrainChunks[k] = child;
        }
      }

      // Store metadata from new quadtree chunks before intersection
      const newChunksMetadata = {};
      for (let k in newTerrainChunks) {
        newChunksMetadata[k] = {
          bounds: newTerrainChunks[k].bounds,
          transform: newTerrainChunks[k].transform,
        };
      }

      const intersection = utils.DictIntersection(
        this._chunks,
        newTerrainChunks
      );
      const difference = utils.DictDifference(newTerrainChunks, this._chunks);
      const recycle = Object.values(
        utils.DictDifference(this._chunks, newTerrainChunks)
      );

      this._builder.RetireChunks(recycle);

      newTerrainChunks = intersection;

      // Preserve bounds and transform for existing chunks from new quadtree data
      for (let k in newTerrainChunks) {
        if (newChunksMetadata[k]) {
          newTerrainChunks[k].bounds = newChunksMetadata[k].bounds;
          newTerrainChunks[k].transform = newChunksMetadata[k].transform;
        }
      }

      for (let k in difference) {
        const [xp, yp, zp] = difference[k].position;

        const offset = new THREE.Vector3(xp, yp, zp);
        newTerrainChunks[k] = {
          position: [xp, zp],
          bounds: difference[k].bounds,
          transform: difference[k].transform,
          chunk: this._CreateTerrainChunk(
            difference[k].group,
            difference[k].transform,
            offset,
            difference[k].size,
            terrain_constants.QT_MIN_CELL_RESOLUTION
          ),
        };
      }

      this._chunks = newTerrainChunks;
    }

    UpdateSunDirection(sunDirection) {
      if (this._material && this._material.uniforms.sunDirection) {
        this._material.uniforms.sunDirection.value.copy(sunDirection);
      }

      // Update ocean sun direction if it exists
      if (this._ocean && this._ocean.UpdateSunDirection) {
        this._ocean.UpdateSunDirection(sunDirection);
      }
    }

    GetChunks() {
      return this._chunks;
    }

    GetOcean() {
      return this._ocean;
    }

    GetScenery() {
      return this._scenery;
    }

    SetEnabled(enabled) {
      if (enabled) {
        // Add terrain groups back to scene
        this._params.scene.add(...this._groups);
      } else {
        // Remove terrain groups from scene
        this._params.scene.remove(...this._groups);
      }
    }

    IsReady() {
      // Terrain is ready when:
      // 1. Builder is not busy (no chunks being built)
      // 2. There are chunks available (initial chunks have been generated)
      return !this._builder.Busy && Object.keys(this._chunks).length > 0;
    }
  }

  return {
    TerrainChunkManager: TerrainChunkManager,
  };
})();
