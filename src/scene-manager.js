import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.0/build/three.module.js";
import { terrain } from "./terrain.js";
import { terrain_constants } from "./terrain-constants.js";

export const scene_manager = (function () {
  const VALID_SCENES = ["planet", "ring", "both"];

  class SceneManager {
    constructor() {}

    GetSceneTypeFromURL() {
      const urlParams = new URLSearchParams(window.location.search);
      const sceneType = urlParams.get("scene");
      if (VALID_SCENES.includes(sceneType)) {
        return sceneType;
      }
      return "both";
    }

    UsesPlanet(sceneType) {
      return sceneType === "planet" || sceneType === "both";
    }

    UsesRing(sceneType) {
      return sceneType === "ring" || sceneType === "both";
    }

    InitializeScene(sceneType, game, graphics, gui, guiParams) {
      const entities = {
        terrain: null,
        ringworld: null,
      };

      if (this.UsesPlanet(sceneType)) {
        const terrainManager = new terrain.TerrainChunkManager({
          camera: graphics.Camera,
          scene: graphics.Scene,
          scattering: graphics._depthPass,
          atmosphereRadiusScale: terrain_constants.ATMOSPHERE_RADIUS_SCALE,
          ambientLightIntensity: 0.04,
          gui: gui,
          guiParams: guiParams,
          game: game,
        });
        entities.terrain = terrainManager;
      }

      if (this.UsesRing(sceneType)) {
        const ringworldManager = new terrain.TerrainChunkManager({
          camera: graphics.Camera,
          scene: graphics.Scene,
          scattering: null,
          gui: null,
          guiParams: {},
          game: game,
          radius: terrain_constants.RING_MAJOR_RADIUS,
          center: new THREE.Vector3(terrain_constants.RING_OFFSET, 0, 0),
          shape: "ring",
          shapeParams: {
            latCutoff: terrain_constants.RING_LATITUDE_CUTOFF,
            latFade: terrain_constants.RING_LATITUDE_FADE,
            dropExponent: terrain_constants.RING_DROP_EXPONENT,
            cullLatitude: terrain_constants.RING_CULL_LATITUDE,
          },
        });
        entities.ringworld = ringworldManager;
      }

      return entities;
    }

    GetCameraPosition(sceneType) {
      if (sceneType === "ring") {
        const ringCenter = new THREE.Vector3(
          terrain_constants.RING_OFFSET,
          0,
          0
        );
        const ringRadius = terrain_constants.RING_MAJOR_RADIUS;
        const orbitDistance = ringRadius * 1.5;

        const cameraOffset = new THREE.Vector3(
          orbitDistance * 0.5,
          orbitDistance * 0.8,
          orbitDistance * 0.5
        );
        return ringCenter.clone().add(cameraOffset);
      }

      const targetPosition = new THREE.Vector3(
        355898.9978932907,
        -16169.249553939484,
        -181920.2108868533
      );
      const planetCenter = new THREE.Vector3(0, 0, 0);
      const directionToTarget = targetPosition
        .clone()
        .sub(planetCenter)
        .normalize();

      const planetRadius = terrain_constants.PLANET_RADIUS;
      const orbitDistance = planetRadius * 1.5;

      return directionToTarget.clone().multiplyScalar(orbitDistance);
    }

    GetCameraTarget(sceneType) {
      if (sceneType === "ring") {
        return new THREE.Vector3(terrain_constants.RING_OFFSET, 0, 0);
      }
      return new THREE.Vector3(
        355898.9978932907,
        -16169.249553939484,
        -181920.2108868533
      );
    }

    GetCameraQuaternion(sceneType) {
      const position = this.GetCameraPosition(sceneType);
      const target = this.GetCameraTarget(sceneType);

      const tempCamera = new THREE.PerspectiveCamera();
      tempCamera.position.copy(position);
      tempCamera.lookAt(target);
      return tempCamera.quaternion.clone();
    }

    GetCameraTrackDuration(sceneType) {
      if (sceneType === "planet") {
        return 6.0;
      }
      if (sceneType === "both") {
        return 3.0;
      }
      return 0.0;
    }
  }

  return {
    SceneManager: SceneManager,
  };
})();
