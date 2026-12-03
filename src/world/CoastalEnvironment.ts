import * as THREE from 'three';
import { Water } from 'three/addons/objects/Water.js';
import { Octree } from 'three/addons/math/Octree.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { InteractiveSeat, QualityPreset, SurfaceType } from '../types';
import { AssetManager } from '../assets/AssetManager';
import { ArchitectureBuilder } from './ArchitectureBuilder';
import { LightweightCoastalOcean } from './LightweightCoastalOcean';
import { TrafficSignalSystem } from './TrafficSignalSystem';
import {
  createStaticInstancedMesh,
  mergeStaticHierarchy,
  normalizeForMerge,
} from './StaticBatcher';
import {
  BEACH_STAIRS,
  PIER_SPEC,
  PROMENADE_START_Z,
  SEAWALL_Z,
  WATERLINE_Z,
  getSurfaceType,
  getTerrainHeight,
  getTownProfileY,
  isSeawallOpening,
} from './TerrainElevation';

const LAMP_POINT_LIGHT_POOL = 6;
const LAMP_ENTER_RADIUS = 24.5;
const LAMP_EXIT_RADIUS = 28.5;
const LAMP_FADE_START = 13.0;
const RAY_DOWN = new THREE.Vector3(0, -1, 0);

export class CoastalEnvironment {
  public readonly visualGroup = new THREE.Group();
  public readonly collisionGroup = new THREE.Group();
  public readonly worldOctree = new Octree();
  public readonly interactiveSeats: InteractiveSeat[] = [];
  public readonly treePositions: Array<{ x: number; z: number }> = [];
  public readonly trafficSignals: TrafficSignalSystem;

  private readonly assets: AssetManager;
  private readonly staticBuildGroup = new THREE.Group();
  private readonly colliderMat = new THREE.MeshBasicMaterial({ visible: false });
  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly walkableSurfaceMeshes: THREE.Mesh[] = [];
  private readonly surfaceRaycaster = new THREE.Raycaster();
  private readonly tmpRayOrigin = new THREE.Vector3();

  private readonly liteOcean: LightweightCoastalOcean;
  private reflectiveWater: Water | null = null;
  private useReflectiveWater = false;
  private waterFrameCount = 0;

  private readonly lampPositions: THREE.Vector3[] = [];
  private readonly activeLampPointLights: THREE.PointLight[] = [];
  private lampHalosInst: THREE.InstancedMesh | null = null;
  private lampPoolsInst: THREE.InstancedMesh | null = null;
  private shorelineFoamMesh!: THREE.Mesh;
  private elapsed = 0;

  // Smooth distance-hysteresis PointLight pool slots (zero snapping, zero GC!)
  private readonly slotLampIdx = new Int16Array(LAMP_POINT_LIGHT_POOL).fill(-1);
  private readonly slotAlpha = new Float32Array(LAMP_POINT_LIGHT_POOL);
  private readonly slotReleasing = new Uint8Array(LAMP_POINT_LIGHT_POOL);

  constructor(scene: THREE.Scene, assets: AssetManager) {
    this.assets = assets;
    this.visualGroup.matrixAutoUpdate = false;
    this.visualGroup.updateMatrix();
    scene.add(this.visualGroup);

    // 6 non-shadow-casting pooled PointLights with smooth distance-hysteresis fading at night
    for (let i = 0; i < LAMP_POINT_LIGHT_POOL; i++) {
      const pl = new THREE.PointLight(0xffbe6e, 0, 26, 1.6);
      pl.castShadow = false;
      scene.add(pl);
      this.activeLampPointLights.push(pl);
    }

    // 1. Build all static terrain, roads, promenade, seawall, pier & architecture into staticBuildGroup
    this.buildBaseTerrainAndShoreline();
    this.buildRoadAndSidewalkNetwork();
    this.buildPromenadeSeawallStairsAndPier();
    const patioTableTops = this.buildNeighbourhoodAndTownBuildings();

    // 2. Collapse thousands of static world meshes into ~30 single merged meshes by material!
    mergeStaticHierarchy(this.staticBuildGroup, this.visualGroup);
    this.staticBuildGroup.clear();

    // Collect merged walkable ground meshes tagged with userData.surfaceType for exact downward raycast detection
    for (const child of this.visualGroup.children) {
      if ((child as THREE.Mesh).isMesh && typeof child.userData?.surfaceType === 'string') {
        this.walkableSurfaceMeshes.push(child as THREE.Mesh);
      }
    }
    this.surfaceRaycaster.near = 0.01;
    this.surfaceRaycaster.far = 1.1;

    // 3. Build repeated world props as GPU InstancedMeshes (streetlamps, traffic signals, benches, trees, boulders)
    this.buildInstancedStreetlamps();
    this.trafficSignals = new TrafficSignalSystem(
      this.visualGroup,
      this.collisionGroup,
      this.colliderMat,
      this.unitBox,
      this.assets
    );
    this.buildInstancedBenches();
    this.buildInstancedTrees();
    this.buildInstancedCoastalRocks();
    this.populateHeroCafeProps(patioTableTops);

    // 4. Lightweight single-pass ocean shader (default on Low & Medium — zero second render pass!)
    this.liteOcean = new LightweightCoastalOcean(this.assets.waterNormalsTexture);
    this.visualGroup.add(this.liteOcean.mesh);

    // 5. Build simplified invisible Octree collision world
    this.buildWorldBoundaryColliders();
    this.collisionGroup.updateMatrixWorld(true);
    this.worldOctree.fromGraphNode(this.collisionGroup);

    // Free temporary collider meshes after Octree triangle tree is built
    this.collisionGroup.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        if (m.geometry !== this.unitBox) m.geometry.dispose();
      }
    });
    this.unitBox.dispose();
    this.collisionGroup.clear();
  }

  /**
   * Exact footstep surface detection directly beneath the player's feet using downward raycast
   * against tagged walkable ground meshes, falling back to spatial TerrainElevation classification.
   */
  public detectSurfaceAt(x: number, y: number, z: number): SurfaceType {
    if (this.walkableSurfaceMeshes.length > 0) {
      this.tmpRayOrigin.set(x, y + 0.38, z);
      this.surfaceRaycaster.set(this.tmpRayOrigin, RAY_DOWN);
      const hits = this.surfaceRaycaster.intersectObjects(this.walkableSurfaceMeshes, false);
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        if (h.face && h.face.normal.y < 0.45) continue;
        const tag = h.object.userData?.surfaceType as SurfaceType | undefined;
        if (tag) return tag;
      }
    }
    return getSurfaceType(x, y, z);
  }

  public setQuality(quality: QualityPreset): void {
    const wantsReflective = quality === 'high' || quality === 'ultra';
    this.useReflectiveWater = wantsReflective;

    if (wantsReflective && !this.reflectiveWater) {
      this.createThrottledReflectiveWater();
    }

    this.liteOcean.mesh.visible = !wantsReflective;
    if (this.reflectiveWater) {
      this.reflectiveWater.visible = wantsReflective;
    }
  }

  public update(
    dt: number,
    playerPos: THREE.Vector3,
    nightFactor: number,
    windStrength: number,
    sunDirection: THREE.Vector3,
    sunWaterColor: THREE.Color,
    deepWaterColor: THREE.Color,
    skyReflColor: THREE.Color,
    horizonReflColor: THREE.Color,
    fogColor: THREE.Color,
    fogDensity: number
  ): void {
    this.elapsed += dt;
    this.waterFrameCount++;

    // 0. Synchronized Interlocked Traffic Lights & Pedestrian Crossing Signals
    this.trafficSignals.update(dt, nightFactor);

    // 1. Update active ocean shader (Zero-GC!)
    if (this.useReflectiveWater && this.reflectiveWater) {
      const u = this.reflectiveWater.material.uniforms;
      u['time'].value += dt * (0.42 + windStrength * 0.55);
      u['sunDirection'].value.copy(sunDirection).normalize();
      u['sunColor'].value.copy(sunWaterColor);
      u['waterColor'].value.copy(deepWaterColor);
      u['distortionScale'].value = THREE.MathUtils.lerp(2.4, 5.4, windStrength);
    } else {
      this.liteOcean.update(
        dt,
        windStrength,
        sunDirection,
        sunWaterColor,
        deepWaterColor,
        skyReflColor,
        horizonReflColor,
        fogColor,
        fogDensity
      );
    }

    // 2. GPU wind sway for all 38 instanced trees (2 scalar uniform writes, zero JS loops!)
    this.assets.updateFoliageWind(dt, windStrength);

    // 3. Animate shoreline foam strip washing gently onto wet sand
    if (this.shorelineFoamMesh) {
      const surge = Math.sin(this.elapsed * 0.95) * 0.85 + Math.sin(this.elapsed * 1.7) * 0.3;
      const newZ = WATERLINE_Z - 0.6 + surge;
      this.shorelineFoamMesh.position.z = newZ;
      this.shorelineFoamMesh.position.y = Math.max(0.055, getTownProfileY(newZ) + 0.055);
      const foamMat = this.shorelineFoamMesh.material as THREE.MeshBasicMaterial;
      const pulse = 0.48 + Math.sin(this.elapsed * 0.95 + 0.7) * 0.22 + windStrength * 0.18;
      foamMat.opacity = THREE.MathUtils.clamp(pulse * (1.0 - nightFactor * 0.45), 0.16, 0.85);
      this.assets.shorelineFoamTexture.offset.x = this.elapsed * 0.018;
    }

    // 4. Smooth Distance-Hysteresis 6-Light Night Pool (100% steady, zero popping/flickering!)
    const lampsOn = nightFactor > 0.02;
    if (this.lampHalosInst) this.lampHalosInst.visible = lampsOn;
    if (this.lampPoolsInst) this.lampPoolsInst.visible = lampsOn;

    if (!lampsOn) {
      for (let s = 0; s < LAMP_POINT_LIGHT_POOL; s++) {
        this.slotLampIdx[s] = -1;
        this.slotAlpha[s] = 0;
        this.slotReleasing[s] = 0;
        if (this.activeLampPointLights[s].intensity !== 0) {
          this.activeLampPointLights[s].intensity = 0;
        }
      }
      return;
    }

    const px = playerPos.x;
    const pz = playerPos.z;
    const fadeStep = dt * 2.4;

    // 4a. Update existing slots: fade smoothly with distance & release only once intensity reaches 0
    for (let s = 0; s < LAMP_POINT_LIGHT_POOL; s++) {
      const lIdx = this.slotLampIdx[s];
      if (lIdx < 0) continue;

      const lp = this.lampPositions[lIdx];
      const dist = Math.hypot(lp.x - px, lp.z - pz);

      if (dist >= LAMP_EXIT_RADIUS) {
        // Radial smoothstep is already 0.0 at EXIT_RADIUS -> safe, invisible release!
        this.slotLampIdx[s] = -1;
        this.slotAlpha[s] = 0;
        this.slotReleasing[s] = 0;
        this.activeLampPointLights[s].intensity = 0;
        continue;
      }

      if (this.slotReleasing[s]) {
        this.slotAlpha[s] = Math.max(0, this.slotAlpha[s] - fadeStep);
        if (this.slotAlpha[s] <= 0.002) {
          this.slotLampIdx[s] = -1;
          this.slotAlpha[s] = 0;
          this.slotReleasing[s] = 0;
          this.activeLampPointLights[s].intensity = 0;
          continue;
        }
      } else {
        this.slotAlpha[s] = Math.min(1, this.slotAlpha[s] + fadeStep);
      }

      const radial = 1.0 - THREE.MathUtils.smoothstep(dist, LAMP_FADE_START, LAMP_EXIT_RADIUS);
      this.activeLampPointLights[s].intensity = nightFactor * 18.5 * this.slotAlpha[s] * radial;
    }

    // 4b. Assign any free slots to the closest unassigned lamp within ENTER_RADIUS (fading UP from 0)
    for (let s = 0; s < LAMP_POINT_LIGHT_POOL; s++) {
      if (this.slotLampIdx[s] >= 0) continue;

      let bestLamp = -1;
      let bestDist = LAMP_ENTER_RADIUS;
      for (let i = 0; i < this.lampPositions.length; i++) {
        // Skip lamps already owned by another slot
        let owned = false;
        for (let k = 0; k < LAMP_POINT_LIGHT_POOL; k++) {
          if (this.slotLampIdx[k] === i) {
            owned = true;
            break;
          }
        }
        if (owned) continue;

        const lp = this.lampPositions[i];
        const dist = Math.hypot(lp.x - px, lp.z - pz);
        if (dist < bestDist) {
          bestDist = dist;
          bestLamp = i;
        }
      }

      if (bestLamp >= 0) {
        this.slotLampIdx[s] = bestLamp;
        this.slotAlpha[s] = 0.0;
        this.slotReleasing[s] = 0;
        const lp = this.lampPositions[bestLamp];
        this.activeLampPointLights[s].position.set(lp.x, lp.y - 0.25, lp.z);
        this.activeLampPointLights[s].intensity = 0;
      }
    }

    // 4c. If pool is full and a closer lamp entered by >= 3.5m margin, smoothly fade out farthest slot first
    let anyFreeOrReleasing = false;
    let farthestSlot = -1;
    let farthestDist = -1;
    for (let s = 0; s < LAMP_POINT_LIGHT_POOL; s++) {
      if (this.slotLampIdx[s] < 0 || this.slotReleasing[s]) {
        anyFreeOrReleasing = true;
        break;
      }
      const lp = this.lampPositions[this.slotLampIdx[s]];
      const dist = Math.hypot(lp.x - px, lp.z - pz);
      if (dist > farthestDist) {
        farthestDist = dist;
        farthestSlot = s;
      }
    }

    if (!anyFreeOrReleasing && farthestSlot >= 0) {
      let closestUnassignedDist = LAMP_ENTER_RADIUS;
      for (let i = 0; i < this.lampPositions.length; i++) {
        let owned = false;
        for (let k = 0; k < LAMP_POINT_LIGHT_POOL; k++) {
          if (this.slotLampIdx[k] === i) {
            owned = true;
            break;
          }
        }
        if (owned) continue;
        const lp = this.lampPositions[i];
        const dist = Math.hypot(lp.x - px, lp.z - pz);
        if (dist < closestUnassignedDist) closestUnassignedDist = dist;
      }
      if (closestUnassignedDist < farthestDist - 3.5) {
        this.slotReleasing[farthestSlot] = 1;
      }
    }
  }

  public getLampPoolDebugState(): Array<{
    slot: number;
    lampIdx: number;
    alpha: number;
    releasing: boolean;
    intensity: number;
    x: number;
    z: number;
  }> {
    const out = [];
    for (let s = 0; s < LAMP_POINT_LIGHT_POOL; s++) {
      const light = this.activeLampPointLights[s];
      out.push({
        slot: s,
        lampIdx: this.slotLampIdx[s],
        alpha: Number(this.slotAlpha[s].toFixed(3)),
        releasing: this.slotReleasing[s] === 1,
        intensity: Number(light.intensity.toFixed(3)),
        x: Number(light.position.x.toFixed(2)),
        z: Number(light.position.z.toFixed(2)),
      });
    }
    return out;
  }

  private createThrottledReflectiveWater(): void {
    const waterGeo = new THREE.PlaneGeometry(2600, 2600);
    const water = new Water(waterGeo, {
      textureWidth: 256,
      textureHeight: 256,
      waterNormals: this.assets.waterNormalsTexture,
      sunDirection: new THREE.Vector3(0.4, 0.35, 0.85).normalize(),
      sunColor: 0xffd79e,
      waterColor: 0x094a68,
      distortionScale: 2.8,
      fog: true,
    });
    water.rotation.x = -Math.PI * 0.5;
    water.position.set(0, 0.0, 1348.0);
    water.castShadow = false;
    water.receiveShadow = false;
    water.matrixAutoUpdate = false;
    water.updateMatrix();

    // Throttle expensive Water planar reflection pass to every 2nd frame on High/Ultra
    const originalOnBeforeRender = water.onBeforeRender;
    let hasRenderedOnce = false;
    water.onBeforeRender = (renderer, scene, camera, geometry, material, group) => {
      if (!hasRenderedOnce || (this.waterFrameCount & 1) === 0) {
        hasRenderedOnce = true;
        originalOnBeforeRender.call(water, renderer, scene, camera, geometry, material, group);
      }
    };

    this.reflectiveWater = water;
    this.visualGroup.add(water);
  }

  private buildBaseTerrainAndShoreline(): void {
    // 1. Main Land Terrain (z = -114 to +40, x = -112 to +112) — optimized vertex density, castShadow = false
    const landGeo = new THREE.PlaneGeometry(224, 154, 48, 38);
    landGeo.rotateX(-Math.PI * 0.5);
    const landPos = landGeo.attributes.position;
    for (let i = 0; i < landPos.count; i++) {
      const x = landPos.getX(i);
      const z = landPos.getZ(i) - 37.0;
      landPos.setZ(i, z);
      landPos.setY(i, getTerrainHeight(x, z));
    }
    landGeo.computeVertexNormals();

    const landMesh = new THREE.Mesh(landGeo, this.assets.materials.grass);
    landMesh.castShadow = false;
    landMesh.receiveShadow = true;
    landMesh.userData.surfaceType = 'grass';
    this.staticBuildGroup.add(landMesh);

    const landColGeo = new THREE.PlaneGeometry(224, 154, 27, 29);
    landColGeo.rotateX(-Math.PI * 0.5);
    const lcPos = landColGeo.attributes.position;
    for (let i = 0; i < lcPos.count; i++) {
      const x = lcPos.getX(i);
      const z = lcPos.getZ(i) - 37.0;
      lcPos.setZ(i, z);
      lcPos.setY(i, getTerrainHeight(x, z));
    }
    this.collisionGroup.add(new THREE.Mesh(landColGeo, this.colliderMat));

    // 2. Sandy Shoreline Beach & Seabed (z = +40 to +82, x = -112 to +112)
    const beachGeo = new THREE.PlaneGeometry(224, 42, 44, 16);
    beachGeo.rotateX(-Math.PI * 0.5);
    const bPos = beachGeo.attributes.position;
    for (let i = 0; i < bPos.count; i++) {
      const x = bPos.getX(i);
      const z = bPos.getZ(i) + 61.0;
      bPos.setZ(i, z);
      bPos.setY(i, getTerrainHeight(x, z));
    }
    beachGeo.computeVertexNormals();

    const beachMesh = new THREE.Mesh(beachGeo, this.assets.materials.sandDry);
    beachMesh.castShadow = false;
    beachMesh.receiveShadow = true;
    beachMesh.userData.surfaceType = 'sand';
    this.staticBuildGroup.add(beachMesh);

    const beachColGeo = new THREE.PlaneGeometry(224, 42, 23, 9);
    beachColGeo.rotateX(-Math.PI * 0.5);
    const bcPos = beachColGeo.attributes.position;
    for (let i = 0; i < bcPos.count; i++) {
      const x = bcPos.getX(i);
      const z = bcPos.getZ(i) + 61.0;
      bcPos.setZ(i, z);
      bcPos.setY(i, getTerrainHeight(x, z));
    }
    this.collisionGroup.add(new THREE.Mesh(beachColGeo, this.colliderMat));

    // Glossy darkened wet-sand band where waves lap (z = 54.5 to 61.5, x = -90 to +90)
    const wetGeo = new THREE.PlaneGeometry(180, 7.2, 32, 4);
    wetGeo.rotateX(-Math.PI * 0.5);
    const wPos = wetGeo.attributes.position;
    for (let i = 0; i < wPos.count; i++) {
      const x = wPos.getX(i);
      const z = wPos.getZ(i) + 58.0;
      wPos.setZ(i, z);
      wPos.setY(i, getTerrainHeight(x, z) + 0.045);
    }
    wetGeo.computeVertexNormals();
    const wetMesh = new THREE.Mesh(wetGeo, this.assets.materials.sandWet);
    wetMesh.castShadow = false;
    wetMesh.receiveShadow = true;
    wetMesh.userData.surfaceType = 'sand';
    this.staticBuildGroup.add(wetMesh);

    // Animated shoreline surf foam ribbon (kept directly in visualGroup since it surges smoothly)
    const foamGeo = new THREE.PlaneGeometry(184, 3.4, 24, 1);
    foamGeo.rotateX(-Math.PI * 0.5);
    const foamMat = new THREE.MeshBasicMaterial({
      map: this.assets.shorelineFoamTexture,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.shorelineFoamMesh = new THREE.Mesh(foamGeo, foamMat);
    this.shorelineFoamMesh.position.set(0, 0.06, WATERLINE_Z - 0.5);
    this.shorelineFoamMesh.castShadow = false;
    this.shorelineFoamMesh.receiveShadow = false;
    this.visualGroup.add(this.shorelineFoamMesh);
  }

  private buildRoadAndSidewalkNetwork(): void {
    this.buildContouredNSRoad(0, -98, PROMENADE_START_Z, 9.0, 2.8, true);
    this.buildContouredNSRoad(-52, -90, PROMENADE_START_Z, 7.4, 2.1, false);
    this.buildContouredNSRoad(52, -90, PROMENADE_START_Z, 7.4, 2.1, false);

    this.buildFlatEWRoad(-84, 84, -15.0, 10.0, 3.1, [-52, 0, 52], true);
    this.buildFlatEWRoad(-78, 78, -52.0, 7.6, 2.0, [-52, 0, 52], false);
    this.buildFlatEWRoad(-78, 78, -84.0, 7.6, 2.0, [-52, 0, 52], false);

    this.buildCrosswalk(0, -21.2, 8.4, false);
    this.buildCrosswalk(0, -8.8, 8.4, false);
    this.buildCrosswalk(-6.2, -15.0, 9.2, true);
    this.buildCrosswalk(6.2, -15.0, 9.2, true);

    // West Main Street signalized intersection (-52, -15)
    this.buildCrosswalk(-52, -21.0, 6.8, false);
    this.buildCrosswalk(-52, -9.0, 6.8, false);
    this.buildCrosswalk(-57.4, -15.0, 9.2, true);
    this.buildCrosswalk(-46.6, -15.0, 9.2, true);

    // East Main Street signalized intersection (+52, -15)
    this.buildCrosswalk(52, -21.0, 6.8, false);
    this.buildCrosswalk(52, -9.0, 6.8, false);
    this.buildCrosswalk(46.6, -15.0, 9.2, true);
    this.buildCrosswalk(57.4, -15.0, 9.2, true);

    this.buildCrosswalk(0, 22.2, 8.4, false);
    this.buildCrosswalk(0, -47.0, 7.4, false);
    this.buildCrosswalk(0, -57.0, 7.4, false);
  }

  private buildContouredNSRoad(
    centerX: number,
    zStart: number,
    zEnd: number,
    roadWidth: number,
    sidewalkWidth: number,
    withDashedLine: boolean
  ): void {
    const length = zEnd - zStart;
    const segsZ = Math.ceil(length / 2.5);
    const roadGeo = new THREE.PlaneGeometry(roadWidth, length, 1, segsZ);
    roadGeo.rotateX(-Math.PI * 0.5);
    const pos = roadGeo.attributes.position;
    for (let i = 0; i < pos.count; i++) {
      const z = pos.getZ(i) + (zStart + zEnd) * 0.5;
      pos.setZ(i, z);
      pos.setX(i, pos.getX(i) + centerX);
      pos.setY(i, getTownProfileY(z) + 0.03);
    }
    roadGeo.computeVertexNormals();
    const roadMesh = new THREE.Mesh(roadGeo, this.assets.materials.asphalt);
    roadMesh.castShadow = false;
    roadMesh.receiveShadow = true;
    roadMesh.userData.surfaceType = 'asphalt';
    this.staticBuildGroup.add(roadMesh);

    if (withDashedLine) {
      const ewCrossZ = [-84, -52, -15];
      for (let z = zStart + 3; z < zEnd - 3; z += 4.2) {
        if (ewCrossZ.some((cz) => Math.abs(z - cz) < 6.8)) continue;
        const dashGeo = new THREE.PlaneGeometry(0.16, 2.1, 1, 2);
        dashGeo.rotateX(-Math.PI * 0.5);
        const dp = dashGeo.attributes.position;
        for (let i = 0; i < dp.count; i++) {
          const dz = dp.getZ(i) + z;
          dp.setZ(i, dz);
          dp.setX(i, dp.getX(i) + centerX);
          dp.setY(i, getTownProfileY(dz) + 0.072);
        }
        dashGeo.computeVertexNormals();
        const dash = new THREE.Mesh(dashGeo, this.assets.materials.roadYellowMarking);
        dash.castShadow = false;
        dash.receiveShadow = true;
        dash.userData.surfaceType = 'asphalt';
        this.staticBuildGroup.add(dash);
      }
    }

    const intervals: [number, number][] = [
      [zStart, -88.2],
      [-79.8, -56.2],
      [-47.8, -20.4],
      [-9.6, zEnd],
    ];

    const curbH = 0.13;
    for (const [za, zb] of intervals) {
      if (zb - za < 2.0) continue;
      for (const side of [-1, 1]) {
        const swCenterX = centerX + side * (roadWidth * 0.5 + sidewalkWidth * 0.5);
        this.buildContouredSidewalkStrip(swCenterX, za, zb, sidewalkWidth, curbH);
      }
    }
  }

  private buildContouredSidewalkStrip(
    centerX: number,
    zStart: number,
    zEnd: number,
    width: number,
    curbH: number
  ): void {
    const len = zEnd - zStart;
    const segs = Math.max(4, Math.ceil(len / 3.0));

    const topGeo = new THREE.PlaneGeometry(width, len, 1, segs);
    topGeo.rotateX(-Math.PI * 0.5);
    const p = topGeo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const z = p.getZ(i) + (zStart + zEnd) * 0.5;
      p.setZ(i, z);
      p.setX(i, p.getX(i) + centerX);
      const endDist = Math.min(z - zStart, zEnd - z);
      const ramp = Math.min(1, Math.max(0, endDist / 0.9));
      p.setY(i, getTownProfileY(z) + 0.03 + curbH * ramp);
    }
    topGeo.computeVertexNormals();
    const topMesh = new THREE.Mesh(topGeo, this.assets.materials.sidewalk);
    topMesh.castShadow = false;
    topMesh.receiveShadow = true;
    topMesh.userData.surfaceType = 'concrete';
    this.staticBuildGroup.add(topMesh);

    const colGeo = new THREE.PlaneGeometry(width, len, 1, Math.min(6, segs));
    colGeo.rotateX(-Math.PI * 0.5);
    const cp = colGeo.attributes.position;
    for (let i = 0; i < cp.count; i++) {
      const z = cp.getZ(i) + (zStart + zEnd) * 0.5;
      cp.setZ(i, z);
      cp.setX(i, cp.getX(i) + centerX);
      const endDist = Math.min(z - zStart, zEnd - z);
      const ramp = Math.min(1, Math.max(0, endDist / 0.9));
      cp.setY(i, getTownProfileY(z) + 0.03 + curbH * ramp);
    }
    this.collisionGroup.add(new THREE.Mesh(colGeo, this.colliderMat));

    for (const edge of [-1, 1]) {
      const sideGeo = new THREE.PlaneGeometry(len, curbH, segs, 1);
      sideGeo.rotateY(edge > 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
      const sp = sideGeo.attributes.position;
      for (let i = 0; i < sp.count; i++) {
        const localY = sp.getY(i);
        const z = sp.getZ(i) + (zStart + zEnd) * 0.5;
        sp.setZ(i, z);
        sp.setX(i, centerX + edge * width * 0.5);
        const endDist = Math.min(z - zStart, zEnd - z);
        const ramp = Math.min(1, Math.max(0, endDist / 0.9));
        const base = getTownProfileY(z) + 0.02;
        sp.setY(i, localY > 0 ? base + curbH * ramp : base - 0.03);
      }
      sideGeo.computeVertexNormals();
      const curbMesh = new THREE.Mesh(sideGeo, this.assets.materials.curb);
      curbMesh.castShadow = false;
      curbMesh.receiveShadow = true;
      curbMesh.userData.surfaceType = 'concrete';
      this.staticBuildGroup.add(curbMesh);
    }
  }

  private buildFlatEWRoad(
    xStart: number,
    xEnd: number,
    centerZ: number,
    roadWidth: number,
    sidewalkWidth: number,
    nsCrossingsX: number[],
    isMainStreet: boolean
  ): void {
    const baseY = getTownProfileY(centerZ);

    // Segment EW asphalt cleanly between NS roads so zero asphalt triangles overlap at intersections!
    const roadCuts = [xStart, -55.7, -48.3, -4.5, 4.5, 48.3, 55.7, xEnd];
    for (let i = 0; i < roadCuts.length; i += 2) {
      const xa = roadCuts[i];
      const xb = roadCuts[i + 1];
      if (xb - xa < 0.5) continue;
      const segGeo = new THREE.PlaneGeometry(xb - xa, roadWidth);
      segGeo.rotateX(-Math.PI * 0.5);
      const segMesh = new THREE.Mesh(segGeo, this.assets.materials.asphalt);
      segMesh.position.set((xa + xb) * 0.5, baseY + 0.03, centerZ);
      segMesh.castShadow = false;
      segMesh.receiveShadow = true;
      segMesh.userData.surfaceType = 'asphalt';
      this.staticBuildGroup.add(segMesh);
    }

    for (let x = xStart + 4; x < xEnd - 4; x += 4.4) {
      if (nsCrossingsX.some((cx) => Math.abs(x - cx) < 6.8)) continue;
      const dash = new THREE.Mesh(
        new THREE.PlaneGeometry(2.1, 0.16),
        isMainStreet ? this.assets.materials.roadYellowMarking : this.assets.materials.roadMarking
      );
      dash.rotation.x = -Math.PI * 0.5;
      dash.position.set(x, baseY + 0.072, centerZ);
      dash.castShadow = false;
      dash.receiveShadow = true;
      dash.userData.surfaceType = 'asphalt';
      this.staticBuildGroup.add(dash);
    }

    const cuts = [xStart, -57.8, -46.2, -6.8, 6.8, 46.2, 57.8, xEnd];
    const curbH = 0.13;
    for (let i = 0; i < cuts.length; i += 2) {
      const xa = cuts[i];
      const xb = cuts[i + 1];
      if (xb - xa < 2.0) continue;
      const span = xb - xa;
      const cx = (xa + xb) * 0.5;
      for (const side of [-1, 1]) {
        const cz = centerZ + side * (roadWidth * 0.5 + sidewalkWidth * 0.5);
        const sw = new THREE.Mesh(
          new THREE.BoxGeometry(span, curbH, sidewalkWidth),
          this.assets.materials.sidewalk
        );
        sw.position.set(cx, baseY + 0.025 + curbH * 0.5, cz);
        sw.castShadow = false;
        sw.receiveShadow = true;
        sw.userData.surfaceType = 'concrete';
        this.staticBuildGroup.add(sw);
        this.addBoxCollider(cx, baseY + 0.025 + curbH * 0.5, cz, span, curbH, sidewalkWidth);
      }
    }
  }

  private buildCrosswalk(cx: number, cz: number, span: number, verticalStripes: boolean): void {
    const stripeCount = Math.floor(span / 0.95);
    const startOffset = -((stripeCount - 1) * 0.95) * 0.5;
    for (let i = 0; i < stripeCount; i++) {
      const offset = startOffset + i * 0.95;
      const x = verticalStripes ? cx : cx + offset;
      const z = verticalStripes ? cz + offset : cz;
      const y = getTownProfileY(z) + 0.072;
      const w = verticalStripes ? 2.4 : 0.46;
      const d = verticalStripes ? 0.46 : 2.4;
      const stripe = new THREE.Mesh(
        new THREE.PlaneGeometry(w, d),
        this.assets.materials.roadMarking
      );
      stripe.rotation.x = -Math.PI * 0.5;
      stripe.position.set(x, y, z);
      stripe.castShadow = false;
      stripe.receiveShadow = true;
      stripe.userData.surfaceType = 'asphalt';
      this.staticBuildGroup.add(stripe);
    }
  }

  private buildPromenadeSeawallStairsAndPier(): void {
    const promY = 2.6;
    const promDepth = SEAWALL_Z - PROMENADE_START_Z;
    const promCenterZ = (PROMENADE_START_Z + SEAWALL_Z) * 0.5;

    for (const [xa, xb, mat, surfaceTag] of [
      [-88, -18, this.assets.materials.boardwalkWood, 'wood'],
      [-18, 18, this.assets.materials.plazaStone, 'concrete'],
      [18, 88, this.assets.materials.boardwalkWood, 'wood'],
    ] as [number, number, THREE.MeshStandardMaterial, SurfaceType][]) {
      const w = xb - xa;
      const deck = new THREE.Mesh(new THREE.BoxGeometry(w, 0.14, promDepth), mat);
      deck.position.set((xa + xb) * 0.5, promY + 0.02, promCenterZ);
      deck.castShadow = false;
      deck.receiveShadow = true;
      deck.userData.surfaceType = surfaceTag;
      this.staticBuildGroup.add(deck);
      this.addBoxCollider((xa + xb) * 0.5, promY + 0.02, promCenterZ, w, 0.14, promDepth);
    }

    // Compass rings cleanly raised 0.038m proud of plaza stone deck (promY + 0.09) -> zero Z-fighting!
    const ringOuter = new THREE.Mesh(
      new THREE.RingGeometry(4.2, 4.65, 36),
      this.assets.materials.darkMetal
    );
    ringOuter.rotation.x = -Math.PI * 0.5;
    ringOuter.position.set(0, promY + 0.128, 32.0);
    ringOuter.castShadow = false;
    ringOuter.receiveShadow = true;
    this.staticBuildGroup.add(ringOuter);

    const ringInner = new THREE.Mesh(
      new THREE.CircleGeometry(1.6, 24),
      this.assets.materials.seawallStone
    );
    ringInner.rotation.x = -Math.PI * 0.5;
    ringInner.position.set(0, promY + 0.128, 32.0);
    ringInner.castShadow = false;
    ringInner.receiveShadow = true;
    ringInner.userData.surfaceType = 'concrete';
    this.staticBuildGroup.add(ringInner);

    // Vertical Stone Seawall Retention Face
    const seawallFace = new THREE.Mesh(
      new THREE.BoxGeometry(178, 1.85, 0.55),
      this.assets.materials.seawallStone
    );
    seawallFace.position.set(0, 1.74, SEAWALL_Z - 0.15);
    seawallFace.castShadow = true;
    seawallFace.receiveShadow = true;
    this.staticBuildGroup.add(seawallFace);

    const railSegStart = -88;
    const railSegEnd = 88;
    let curX = railSegStart;
    while (curX < railSegEnd) {
      if (isSeawallOpening(curX + 0.5)) {
        curX += 1.0;
        continue;
      }
      let spanEnd = curX + 1.0;
      while (spanEnd < railSegEnd && !isSeawallOpening(spanEnd + 0.5)) {
        spanEnd += 1.0;
      }
      this.buildSeawallRailingSpan(curX, spanEnd, SEAWALL_Z - 0.12, promY + 0.08);
      const spanW = spanEnd - curX;
      this.addBoxCollider((curX + spanEnd) * 0.5, 2.25, SEAWALL_Z - 0.05, spanW, 3.0, 0.55);
      curX = spanEnd;
    }

    // 3 Grand Stone Staircases leading down to Sandy Shoreline
    for (const st of BEACH_STAIRS) {
      const stepDepth = (st.zEnd - st.zStart) / st.steps;
      const stepDrop = (st.yTop - st.yBottom) / st.steps;

      for (let s = 0; s < st.steps; s++) {
        const treadY = st.yTop - (s + 0.5) * stepDrop;
        const treadZ = st.zStart + (s + 0.5) * stepDepth;
        const blockH = treadY - (st.yBottom - 0.35);
        const stepMesh = new THREE.Mesh(
          new THREE.BoxGeometry(st.width, blockH, stepDepth + 0.04),
          s % 2 === 0 ? this.assets.materials.plazaStone : this.assets.materials.seawallStone
        );
        stepMesh.position.set(st.centerX, st.yBottom - 0.35 + blockH * 0.5, treadZ);
        stepMesh.castShadow = false;
        stepMesh.receiveShadow = true;
        stepMesh.userData.surfaceType = 'concrete';
        this.staticBuildGroup.add(stepMesh);
      }

      const run = st.zEnd - st.zStart;
      const rise = st.yTop - st.yBottom;
      const slopeLen = Math.hypot(run, rise);
      const slopeAngle = Math.atan2(rise, run);
      const rampCollider = new THREE.Mesh(
        new THREE.BoxGeometry(st.width, 0.25, slopeLen + 0.3),
        this.colliderMat
      );
      rampCollider.position.set(
        st.centerX,
        (st.yTop + st.yBottom) * 0.5 - 0.1,
        (st.zStart + st.zEnd) * 0.5
      );
      rampCollider.rotation.x = slopeAngle;
      this.collisionGroup.add(rampCollider);

      for (const side of [-1, 1]) {
        const rx = st.centerX + side * (st.width * 0.5 + 0.14);
        const rail = new THREE.Mesh(
          new THREE.BoxGeometry(0.08, 0.08, slopeLen + 0.2),
          this.assets.materials.brushedSteel
        );
        rail.position.set(rx, (st.yTop + st.yBottom) * 0.5 + 0.88, (st.zStart + st.zEnd) * 0.5);
        rail.rotation.x = slopeAngle;
        rail.castShadow = false;
        rail.receiveShadow = true;
        this.staticBuildGroup.add(rail);

        for (const t of [0.05, 0.5, 0.95]) {
          const pz = st.zStart + run * t;
          const py = st.yTop - rise * t;
          const post = new THREE.Mesh(
            new THREE.BoxGeometry(0.14, 0.95, 0.14),
            this.assets.materials.darkMetal
          );
          post.position.set(rx, py + 0.46, pz);
          post.castShadow = false;
          this.staticBuildGroup.add(post);
        }
        const sideGuard = new THREE.Mesh(
          new THREE.BoxGeometry(0.24, 1.3, slopeLen),
          this.colliderMat
        );
        sideGuard.position.set(rx, (st.yTop + st.yBottom) * 0.5 + 0.5, (st.zStart + st.zEnd) * 0.5);
        sideGuard.rotation.x = slopeAngle;
        this.collisionGroup.add(sideGuard);
      }
    }

    // Scenic Wooden Ocean Viewing Pier
    const pierLen = PIER_SPEC.zEnd - PIER_SPEC.zStart;
    const pierCenterZ = (PIER_SPEC.zStart + PIER_SPEC.zEnd) * 0.5;
    const pierDeck = new THREE.Mesh(
      new THREE.BoxGeometry(PIER_SPEC.width, 0.22, pierLen),
      this.assets.materials.pierWood
    );
    pierDeck.position.set(PIER_SPEC.centerX, PIER_SPEC.deckY - 0.03, pierCenterZ);
    pierDeck.castShadow = true;
    pierDeck.receiveShadow = true;
    pierDeck.userData.surfaceType = 'wood';
    this.staticBuildGroup.add(pierDeck);
    this.addBoxCollider(
      PIER_SPEC.centerX,
      PIER_SPEC.deckY - 0.03,
      pierCenterZ,
      PIER_SPEC.width,
      0.24,
      pierLen
    );

    const pilingGeo = new THREE.CylinderGeometry(0.2, 0.22, 6.2, 8);
    for (let pz = PIER_SPEC.zStart + 2.5; pz <= PIER_SPEC.zEnd - 0.8; pz += 5.5) {
      for (const side of [-1, 1]) {
        const piling = new THREE.Mesh(pilingGeo, this.assets.materials.darkWood);
        piling.position.set(
          PIER_SPEC.centerX + side * (PIER_SPEC.width * 0.5 - 0.35),
          PIER_SPEC.deckY - 3.1,
          pz
        );
        piling.castShadow = false;
        piling.receiveShadow = true;
        this.staticBuildGroup.add(piling);
      }
    }

    const pierRailH = 1.05;
    for (const side of [-1, 1]) {
      const rx = PIER_SPEC.centerX + side * (PIER_SPEC.width * 0.5 - 0.08);
      const topRail = new THREE.Mesh(
        new THREE.BoxGeometry(0.1, 0.08, pierLen),
        this.assets.materials.darkWood
      );
      topRail.position.set(rx, PIER_SPEC.deckY + pierRailH, pierCenterZ);
      topRail.castShadow = false;
      this.staticBuildGroup.add(topRail);

      const midRail = new THREE.Mesh(
        new THREE.BoxGeometry(0.05, 0.05, pierLen),
        this.assets.materials.brushedSteel
      );
      midRail.position.set(rx, PIER_SPEC.deckY + pierRailH * 0.52, pierCenterZ);
      this.staticBuildGroup.add(midRail);

      for (let pz = PIER_SPEC.zStart + 0.5; pz <= PIER_SPEC.zEnd; pz += 3.2) {
        const post = new THREE.Mesh(
          new THREE.BoxGeometry(0.12, pierRailH, 0.12),
          this.assets.materials.darkWood
        );
        post.position.set(rx, PIER_SPEC.deckY + pierRailH * 0.5, pz);
        post.castShadow = false;
        this.staticBuildGroup.add(post);
      }

      this.addBoxCollider(rx, PIER_SPEC.deckY + 0.6, pierCenterZ, 0.25, 1.35, pierLen);
    }

    const endRail = new THREE.Mesh(
      new THREE.BoxGeometry(PIER_SPEC.width, 0.08, 0.1),
      this.assets.materials.darkWood
    );
    endRail.position.set(PIER_SPEC.centerX, PIER_SPEC.deckY + pierRailH, PIER_SPEC.zEnd - 0.06);
    this.staticBuildGroup.add(endRail);
    const endMidRail = new THREE.Mesh(
      new THREE.BoxGeometry(PIER_SPEC.width, 0.05, 0.05),
      this.assets.materials.brushedSteel
    );
    endMidRail.position.set(
      PIER_SPEC.centerX,
      PIER_SPEC.deckY + pierRailH * 0.52,
      PIER_SPEC.zEnd - 0.06
    );
    this.staticBuildGroup.add(endMidRail);
    this.addBoxCollider(
      PIER_SPEC.centerX,
      PIER_SPEC.deckY + 0.6,
      PIER_SPEC.zEnd - 0.06,
      PIER_SPEC.width,
      1.35,
      0.28
    );
  }

  private buildSeawallRailingSpan(x1: number, x2: number, z: number, deckY: number): void {
    const span = x2 - x1;
    if (span < 0.4) return;
    const cx = (x1 + x2) * 0.5;
    const railH = 1.02;

    const curb = new THREE.Mesh(
      new THREE.BoxGeometry(span, 0.24, 0.34),
      this.assets.materials.seawallStone
    );
    curb.position.set(cx, deckY + 0.12, z);
    curb.castShadow = false;
    curb.receiveShadow = true;
    this.staticBuildGroup.add(curb);

    const topBar = new THREE.Mesh(
      new THREE.BoxGeometry(span, 0.07, 0.09),
      this.assets.materials.brushedSteel
    );
    topBar.position.set(cx, deckY + railH, z);
    topBar.castShadow = false;
    this.staticBuildGroup.add(topBar);

    for (const hFrac of [0.46, 0.72]) {
      const cable = new THREE.Mesh(
        new THREE.BoxGeometry(span, 0.03, 0.03),
        this.assets.materials.darkMetal
      );
      cable.position.set(cx, deckY + railH * hFrac, z);
      this.staticBuildGroup.add(cable);
    }

    const count = Math.max(1, Math.round(span / 3.4));
    for (let i = 0; i <= count; i++) {
      const px = x1 + (i / count) * span;
      const isMajor = i === 0 || i === count || i % 3 === 0;
      const post = new THREE.Mesh(
        new THREE.BoxGeometry(isMajor ? 0.32 : 0.08, railH, isMajor ? 0.32 : 0.08),
        isMajor ? this.assets.materials.seawallStone : this.assets.materials.darkMetal
      );
      post.position.set(px, deckY + railH * 0.5, z);
      post.castShadow = false;
      post.receiveShadow = true;
      this.staticBuildGroup.add(post);
    }
  }

  private buildNeighbourhoodAndTownBuildings(): THREE.Vector3[] {
    const arch = new ArchitectureBuilder(this.assets, this.staticBuildGroup, this.collisionGroup);
    const m = this.assets.materials;

    // ZONE 1: RESIDENTIAL NEIGHBOURHOOD (14 Distinct 2-Story Houses)
    arch.buildResidentialHouse({
      x: -68, z: -98.5, width: 10.5, depth: 8.8, wallHeight: 5.8, facingAngle: 0,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofSlate, hasUpperBalcony: true,
      lotWidth: 19, lotDepth: 19, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: -28, z: -98.0, width: 11.2, depth: 9.2, wallHeight: 6.0, facingAngle: 0,
      wallMaterial: m.plasterCream, accentBrick: true, roofMaterial: m.roofTerracotta, hasUpperBalcony: false,
      lotWidth: 20, lotDepth: 18, hasDriveway: true, fenceStyle: 'hedge', windowStyleIndex: 1,
    });
    arch.buildResidentialHouse({
      x: -11.5, z: -98.5, width: 9.8, depth: 8.6, wallHeight: 5.7, facingAngle: 0,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofCharcoal, hasUpperBalcony: true,
      lotWidth: 14, lotDepth: 19, hasDriveway: false, fenceStyle: 'picket', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: 13.5, z: -98.5, width: 10.4, depth: 8.8, wallHeight: 5.9, facingAngle: 0,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 16, lotDepth: 19, hasDriveway: true, fenceStyle: 'stone', windowStyleIndex: 1,
    });
    arch.buildResidentialHouse({
      x: 33.5, z: -98.0, width: 11.0, depth: 9.0, wallHeight: 5.8, facingAngle: 0,
      wallMaterial: m.plasterWhite, accentBrick: true, roofMaterial: m.roofSlate, hasUpperBalcony: false,
      lotWidth: 19, lotDepth: 18, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: 68, z: -98.5, width: 10.8, depth: 9.0, wallHeight: 6.0, facingAngle: 0,
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 19, lotDepth: 19, hasDriveway: true, fenceStyle: 'hedge', windowStyleIndex: 1,
    });

    arch.buildResidentialHouse({
      x: -34, z: -72.5, width: 10.2, depth: 8.2, wallHeight: 5.7, facingAngle: Math.PI,
      wallMaterial: m.plasterSlate, roofMaterial: m.roofCharcoal, hasUpperBalcony: false,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: 34, z: -72.5, width: 10.4, depth: 8.2, wallHeight: 5.8, facingAngle: Math.PI,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofSlate, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'stone', windowStyleIndex: 1,
    });
    arch.buildResidentialHouse({
      x: -16, z: -63.5, width: 10.6, depth: 8.4, wallHeight: 5.9, facingAngle: 0,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 17, lotDepth: 14, hasDriveway: false, fenceStyle: 'picket', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: 16, z: -63.5, width: 10.6, depth: 8.4, wallHeight: 5.9, facingAngle: 0,
      wallMaterial: m.plasterWarm, accentBrick: true, roofMaterial: m.roofSlate, hasUpperBalcony: true,
      lotWidth: 17, lotDepth: 14, hasDriveway: false, fenceStyle: 'hedge', windowStyleIndex: 1,
    });
    arch.buildResidentialHouse({
      x: -68, z: -66.0, width: 11.0, depth: 9.0, wallHeight: 6.0, facingAngle: 0,
      wallMaterial: m.plasterTerracotta, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 18, hasDriveway: true, fenceStyle: 'stone', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: 68, z: -66.0, width: 11.0, depth: 9.0, wallHeight: 6.0, facingAngle: 0,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofSlate, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 18, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 1,
    });

    arch.buildResidentialHouse({
      x: -29, z: -40.5, width: 10.5, depth: 8.2, wallHeight: 5.8, facingAngle: Math.PI,
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'hedge', windowStyleIndex: 0,
    });
    arch.buildResidentialHouse({
      x: 29, z: -40.5, width: 10.5, depth: 8.2, wallHeight: 5.8, facingAngle: Math.PI,
      wallMaterial: m.plasterSeafoam, accentBrick: true, roofMaterial: m.roofCharcoal, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 1,
    });

    // ZONE 2: TOWN & MAIN STREET (14 Multi-Story Storefronts & Cafes)
    arch.buildTownBuilding({
      x: -36, z: -28.2, width: 13.5, depth: 10.5, floors: 3, facingAngle: 0,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2b5c78, hasBalconies: true, hasOutdoorPatio: false, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: -17.5, z: -28.0, width: 14.5, depth: 10.8, floors: 3, facingAngle: 0,
      wallMaterial: m.brickWall, roofMaterial: m.roofSlate, roofStyle: 'flat-cornice',
      awningColor: 0x944034, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 1,
    });
    arch.buildTownBuilding({
      x: 17.5, z: -28.0, width: 14.5, depth: 10.8, floors: 4, facingAngle: 0,
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2e6b56, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 36, z: -28.2, width: 13.5, depth: 10.5, floors: 3, facingAngle: 0,
      wallMaterial: m.plasterTerracotta, roofMaterial: m.roofCharcoal, roofStyle: 'flat-cornice',
      awningColor: 0xc27d38, hasBalconies: true, hasOutdoorPatio: false, windowStyleIndex: 1,
    });
    arch.buildTownBuilding({
      x: -68, z: -28.2, width: 14.0, depth: 10.5, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2b5c78, hasBalconies: false, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 68, z: -28.2, width: 14.0, depth: 10.5, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofSlate, roofStyle: 'pitched-tile',
      awningColor: 0x944034, hasBalconies: true, windowStyleIndex: 1,
    });

    arch.buildTownBuilding({
      x: -36, z: -1.8, width: 13.5, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofSlate, roofStyle: 'flat-cornice',
      awningColor: 0x2b5c78, hasBalconies: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: -18.5, z: -1.8, width: 13.0, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterTerracotta, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2e6b56, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 1,
    });
    arch.buildTownBuilding({
      x: 18.5, z: -1.8, width: 13.0, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x944034, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 36, z: -1.8, width: 13.5, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterSlate, roofMaterial: m.roofCharcoal, roofStyle: 'flat-cornice',
      awningColor: 0x2b5c78, hasBalconies: true, windowStyleIndex: 1,
    });

    arch.buildTownBuilding({
      x: -13.6, z: 12.5, width: 12.0, depth: 10.6, floors: 3, facingAngle: Math.PI * 0.5,
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2b5c78, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 13.6, z: 12.5, width: 12.0, depth: 10.6, floors: 3, facingAngle: -Math.PI * 0.5,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x944034, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 1,
    });
    arch.buildTownBuilding({
      x: -36, z: 15.2, width: 14.0, depth: 10.0, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2e6b56, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 36, z: 15.2, width: 14.0, depth: 10.0, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofSlate, roofStyle: 'flat-cornice',
      awningColor: 0x2b5c78, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 1,
    });

    // Add batched ceramic patio vases/cups directly into staticBuildGroup (zero extra draw calls!)
    const cupGeo = new THREE.CylinderGeometry(0.06, 0.05, 0.14, 8);
    for (const pt of arch.patioTableTops) {
      const cup = new THREE.Mesh(cupGeo, this.assets.materials.trimWhite);
      cup.position.set(pt.x, pt.y + 0.07, pt.z);
      cup.castShadow = false;
      this.staticBuildGroup.add(cup);
    }

    // Collect interactive cafe patio chairs so players can sit at storefront bistro tables!
    for (const s of arch.patioSeats) {
      this.interactiveSeats.push(s);
    }

    return arch.patioTableTops;
  }

  private populateHeroCafeProps(tableTops: THREE.Vector3[]): void {
    // Place 2 lightweight verified GLB coffee mugs on the front Coastal Avenue café entrance tables
    const heroTables = tableTops.filter((p) => Math.abs(p.x) < 12 && p.z > 6 && p.z < 20).slice(0, 2);
    if (heroTables.length === 0) return;

    this.assets.loadGLTF('./assets/models/coffee_mug.glb').then((gltf) => {
      if (!gltf) return;
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const size = new THREE.Vector3();
      box.getSize(size);
      const scale = size.y > 0.001 ? 0.13 / size.y : 1.0;

      for (const pt of heroTables) {
        const clone = gltf.scene.clone(true);
        clone.scale.setScalar(scale);
        const cloneBox = new THREE.Box3().setFromObject(clone);
        clone.position.set(pt.x + 0.18, pt.y - cloneBox.min.y, pt.z - 0.12);
        clone.traverse((o) => {
          if ((o as THREE.Mesh).isMesh) {
            o.castShadow = false;
            o.receiveShadow = false;
          }
          o.matrixAutoUpdate = false;
          o.updateMatrix();
        });
        this.visualGroup.add(clone);
      }
    });
  }

  private buildInstancedStreetlamps(): void {
    const lampCoords: [number, number][] = [
      [-6.2, -74], [6.2, -74],
      [-6.2, -38], [6.2, -38],
      [-6.4, -22], [6.4, -22],
      [-6.4, -6], [6.4, -6],
      [-6.4, 8], [6.4, 8],
      [-6.4, 21], [6.4, 21],
      [-62, -21.6], [-42, -21.6], [-25, -21.6], [25, -21.6], [42, -21.6], [62, -21.6],
      [-62, -8.4], [-42, -8.4], [-25, -8.4], [25, -8.4], [42, -8.4], [62, -8.4],
      [-38, -46.8], [38, -46.8], [-38, -78.8], [38, -78.8],
      [-72, 38.6], [-52, 38.6], [-28, 38.6], [-11, 38.6], [11, 38.6], [32, 38.6], [52, 38.6], [72, 38.6],
      [PIER_SPEC.centerX - 2.9, 55.0],
      [PIER_SPEC.centerX + 2.9, 55.0],
      [PIER_SPEC.centerX - 2.9, 70.5],
      [PIER_SPEC.centerX + 2.9, 70.5],
    ];

    const poleH = 3.85;
    const lanternY = 0.55 + poleH + 0.22;

    // 1. Merged dark-metal lamp post template (base + pole + cap) -> 1 InstancedMesh!
    const baseG = new THREE.CylinderGeometry(0.16, 0.22, 0.55, 8);
    baseG.translate(0, 0.275, 0);
    const poleG = new THREE.CylinderGeometry(0.055, 0.09, poleH, 8);
    poleG.translate(0, 0.55 + poleH * 0.5, 0);
    const capG = new THREE.ConeGeometry(0.26, 0.2, 8);
    capG.translate(0, lanternY + 0.26, 0);
    const bodyGeo = mergeGeometries(
      [normalizeForMerge(baseG), normalizeForMerge(poleG), normalizeForMerge(capG)],
      false
    )!;
    baseG.dispose();
    poleG.dispose();
    capG.dispose();

    // 2. Emissive lantern bulb template -> 1 InstancedMesh!
    const bulbGeo = new THREE.CylinderGeometry(0.19, 0.14, 0.38, 8);
    bulbGeo.translate(0, lanternY, 0);

    // 3. Crossed-quad additive halo template (visible from 360° in 1 InstancedMesh!)
    const h1 = new THREE.PlaneGeometry(2.6, 2.6);
    h1.translate(0, lanternY, 0);
    const h2 = new THREE.PlaneGeometry(2.6, 2.6);
    h2.rotateY(Math.PI * 0.5);
    h2.translate(0, lanternY, 0);
    const haloGeo = mergeGeometries([normalizeForMerge(h1), normalizeForMerge(h2)], false)!;
    h1.dispose();
    h2.dispose();

    // 4. Static warm ground light-pool decal beneath EVERY streetlamp (raised 0.035m above exact deck/sidewalk!)
    const poolGeo = new THREE.PlaneGeometry(7.6, 7.6);
    poolGeo.rotateX(-Math.PI * 0.5);

    const matrices: THREE.Matrix4[] = [];
    const poolMatrices: THREE.Matrix4[] = [];
    for (const [lx, lz] of lampCoords) {
      const onPier = lz > SEAWALL_Z;
      const onPromenade = lz >= PROMENADE_START_Z && lz <= SEAWALL_Z;
      const surfaceY = onPier
        ? PIER_SPEC.deckY + 0.08
        : onPromenade
          ? 2.69
          : getTownProfileY(lz) + 0.16;

      matrices.push(new THREE.Matrix4().makeTranslation(lx, surfaceY, lz));
      poolMatrices.push(new THREE.Matrix4().makeTranslation(lx, surfaceY + 0.035, lz));
      this.lampPositions.push(new THREE.Vector3(lx, surfaceY + lanternY, lz));
      this.addBoxCollider(lx, surfaceY + 1.8, lz, 0.36, 3.6, 0.36);
    }

    this.visualGroup.add(
      createStaticInstancedMesh(bodyGeo, this.assets.materials.darkMetal, matrices, true, true)
    );
    this.visualGroup.add(
      createStaticInstancedMesh(bulbGeo, this.assets.lampBulbMaterial, matrices, false, false)
    );
    this.lampHalosInst = createStaticInstancedMesh(
      haloGeo,
      this.assets.lampHaloMaterial,
      matrices,
      false,
      false
    );
    this.lampHalosInst.visible = false;
    this.visualGroup.add(this.lampHalosInst);

    this.lampPoolsInst = createStaticInstancedMesh(
      poolGeo,
      this.assets.lampPoolMaterial,
      poolMatrices,
      false,
      false
    );
    this.lampPoolsInst.visible = false;
    this.visualGroup.add(this.lampPoolsInst);
  }

  private buildInstancedBenches(): void {
    // [x, z, rotY (0 = faces +Z Ocean!), onPier, label]
    const benchSpecs: [number, number, number, boolean, string][] = [
      // Scenic Waterfront Boardwalk & Promenade benches overlooking the sea view (+Z)
      [-64, 37.2, 0, false, 'Sit & Rest'],
      [-42, 37.2, 0, false, 'Sit & Rest'],
      [-21, 37.2, 0, false, 'Sit & Rest'],
      [15.5, 37.2, 0, false, 'Sit & Rest'],
      [24.5, 37.2, 0, false, 'Sit & Rest'],
      [42.0, 37.2, 0, false, 'Sit & Rest'],
      [64.0, 37.2, 0, false, 'Sit & Rest'],
      // Ocean Pier benches
      [PIER_SPEC.centerX, PIER_SPEC.zEnd - 2.3, 0, true, 'Sit & Watch Sea'],
      [PIER_SPEC.centerX - 2.35, 58.0, Math.PI * 0.5, true, 'Sit & Rest'],
      // Park lawns & Town Main Street / Coastal Ave sidewalks
      [-28, -21.4, 0, false, 'Sit & Rest'],
      [28, -21.4, 0, false, 'Sit & Rest'],
      [-6.8, 2.0, Math.PI * 0.5, false, 'Sit & Rest'],
      [6.8, 2.0, -Math.PI * 0.5, false, 'Sit & Rest'],
      [-22, -41.5, 0, false, 'Sit & Rest'],
      [22, -41.5, 0, false, 'Sit & Rest'],
    ];

    // 1. Varnished Wooden Slats Geometry (4 contoured seat slats + 3 angled backrest slats with crisp gaps!)
    const woodParts: THREE.BufferGeometry[] = [];
    const addWood = (g: THREE.BufferGeometry) => {
      woodParts.push(normalizeForMerge(g));
      g.dispose();
    };
    const benchLen = 1.92;
    // 4 seat slats gently tilted back 3°
    for (let i = 0; i < 4; i++) {
      const sz = -0.18 + i * 0.125;
      const sy = 0.435 + i * 0.005;
      const slat = new THREE.BoxGeometry(benchLen, 0.036, 0.098);
      slat.rotateX(-0.05);
      slat.translate(0, sy, sz);
      addWood(slat);
    }
    // 3 ergonomic angled backrest slats (-15° recline) with visible gaps
    for (let i = 0; i < 3; i++) {
      const by = 0.58 + i * 0.132;
      const bz = -0.235 - i * 0.028;
      const slat = new THREE.BoxGeometry(benchLen, 0.102, 0.034);
      slat.rotateX(-0.18);
      slat.translate(0, by, bz);
      addWood(slat);
    }
    const woodGeo = mergeGeometries(woodParts, false)!;
    woodParts.forEach((g) => g.dispose());

    // 2. Sculpted Matte Cast-Iron Curved Legs, Supports & Armrests Geometry (1 InstancedMesh!)
    const metalParts: THREE.BufferGeometry[] = [];
    const addMetal = (g: THREE.BufferGeometry) => {
      metalParts.push(normalizeForMerge(g));
      g.dispose();
    };

    for (const lx of [-0.82, 0.0, 0.82]) {
      const isEnd = lx !== 0.0;
      // Gently splayed front cast-iron leg
      const frontLeg = new THREE.BoxGeometry(0.052, 0.46, 0.055);
      frontLeg.rotateX(0.12);
      frontLeg.translate(lx, 0.22, 0.21);
      addMetal(frontLeg);

      // Gently splayed rear cast-iron leg
      const rearLeg = new THREE.BoxGeometry(0.052, 0.46, 0.055);
      rearLeg.rotateX(-0.14);
      rearLeg.translate(lx, 0.22, -0.22);
      addMetal(rearLeg);

      // Foot pads
      for (const fz of [0.23, -0.24]) {
        const foot = new THREE.BoxGeometry(0.08, 0.025, 0.09);
        foot.translate(lx, 0.0125, fz);
        addMetal(foot);
      }

      // Horizontal seat cradle rail
      const rail = new THREE.BoxGeometry(0.05, 0.052, 0.48);
      rail.translate(lx, 0.415, 0.0);
      addMetal(rail);

      // Curved diagonal under-seat scroll brace
      const brace = new THREE.BoxGeometry(0.036, 0.26, 0.038);
      brace.rotateX(0.68);
      brace.translate(lx, 0.30, 0.0);
      addMetal(brace);

      // Angled backrest support spine
      const backSpine = new THREE.BoxGeometry(0.048, 0.50, 0.048);
      backSpine.rotateX(-0.18);
      backSpine.translate(lx, 0.66, -0.255);
      addMetal(backSpine);

      // Sculpted rounded armrests on left & right ends
      if (isEnd) {
        const armPost = new THREE.BoxGeometry(0.048, 0.22, 0.048);
        armPost.translate(lx, 0.53, 0.19);
        addMetal(armPost);

        const armTop = new THREE.BoxGeometry(0.068, 0.042, 0.48);
        armTop.translate(lx, 0.64, -0.02);
        addMetal(armTop);
      }
    }
    // Lower longitudinal cast-iron stretcher tie-bar
    const tieBar = new THREE.BoxGeometry(1.66, 0.032, 0.032);
    tieBar.translate(0, 0.16, -0.02);
    addMetal(tieBar);

    const metalGeo = mergeGeometries(metalParts, false)!;
    metalParts.forEach((g) => g.dispose());

    const matrices: THREE.Matrix4[] = [];
    const rotMat = new THREE.Matrix4();
    const posMat = new THREE.Matrix4();

    benchSpecs.forEach(([bx, bz, rotY, onPier, label], idx) => {
      const by = onPier
        ? PIER_SPEC.deckY + 0.08
        : getTownProfileY(bz) + (bz > PROMENADE_START_Z ? 0.09 : 0.15);
      posMat.makeTranslation(bx, by, bz);
      rotMat.makeRotationY(rotY);
      matrices.push(new THREE.Matrix4().multiplyMatrices(posMat, rotMat));

      const col = new THREE.Mesh(this.unitBox, this.colliderMat);
      col.scale.set(1.94, 0.92, 0.62);
      col.position.set(bx, by + 0.46, bz);
      col.rotation.y = rotY;
      this.collisionGroup.add(col);

      // Register bench as an interactive Sit & Rest location
      const fwdX = Math.sin(rotY);
      const fwdZ = Math.cos(rotY);
      const seatPos = new THREE.Vector3(bx + fwdX * 0.06, by + 0.45, bz + fwdZ * 0.06);
      const standPos = new THREE.Vector3(bx + fwdX * 0.88, by, bz + fwdZ * 0.88);
      this.interactiveSeats.push({
        id: `bench-${idx}`,
        label,
        seatPos,
        standPos,
        facingYaw: rotY,
        seatHeight: 0.45,
        kind: 'bench',
      });
    });

    this.visualGroup.add(
      createStaticInstancedMesh(woodGeo, this.assets.materials.darkWood, matrices, false, true)
    );
    this.visualGroup.add(
      createStaticInstancedMesh(metalGeo, this.assets.materials.darkMetal, matrices, false, true)
    );
  }

  private buildInstancedTrees(): void {
    const treePlacements: [number, number, 'pine' | 'cypress' | 'olive', number, boolean][] = [
      [-43, -93, 'pine', 1.15, false],
      [-20, -92, 'olive', 0.95, false],
      [23, -93, 'pine', 1.1, false],
      [45, -92, 'cypress', 1.15, false],
      [-79, -92, 'pine', 1.25, false],
      [79, -92, 'pine', 1.2, false],
      [-44, -64, 'cypress', 1.1, false],
      [44, -64, 'cypress', 1.1, false],
      [-25, -60, 'olive', 0.92, false],
      [25, -60, 'olive', 0.96, false],
      [-79, -62, 'pine', 1.2, false],
      [79, -62, 'pine', 1.18, false],
      [-44, -40, 'pine', 1.08, false],
      [44, -40, 'pine', 1.08, false],
      [-14, -40, 'cypress', 1.05, false],
      [14, -40, 'cypress', 1.05, false],
      [-27, -21.4, 'olive', 0.85, true],
      [-9.5, -21.4, 'olive', 0.82, true],
      [9.5, -21.4, 'olive', 0.82, true],
      [27, -21.4, 'olive', 0.85, true],
      [-6.8, -1.5, 'olive', 0.82, true],
      [6.8, -1.5, 'olive', 0.82, true],
      [-58, 26.5, 'pine', 1.18, true],
      [-23, 26.5, 'olive', 0.92, true],
      [25, 26.5, 'olive', 0.92, true],
      [58, 26.5, 'pine', 1.18, true],
      [-78, 28.0, 'pine', 1.25, false],
      [78, 28.0, 'pine', 1.25, false],
      [-88, -20, 'pine', 1.3, false],
      [-92, 8, 'pine', 1.35, false],
      [-90, 32, 'cypress', 1.2, false],
      [88, -20, 'pine', 1.3, false],
      [92, 8, 'pine', 1.35, false],
      [90, 32, 'cypress', 1.2, false],
      [-55, -106, 'pine', 1.35, false],
      [-18, -107, 'cypress', 1.3, false],
      [18, -107, 'pine', 1.35, false],
      [55, -106, 'cypress', 1.3, false],
    ];
    for (const [tx, tz] of treePlacements) {
      this.treePositions.push({ x: tx, z: tz });
    }

    // Build merged canopy templates per tree species (castShadow = false, GPU wind sway!)
    const pineParts: THREE.BufferGeometry[] = [];
    const domeMain = new THREE.DodecahedronGeometry(2.15, 1);
    domeMain.scale(1.25, 0.56, 1.2);
    domeMain.translate(0, 4.35, 0);
    pineParts.push(normalizeForMerge(domeMain));
    domeMain.dispose();
    for (const [ox, oy, oz, r] of [
      [-1.0, 4.12, 0.6, 1.35],
      [1.05, 4.18, -0.5, 1.4],
      [0.1, 4.75, 0.1, 1.45],
    ]) {
      const sub = new THREE.DodecahedronGeometry(r, 1);
      sub.scale(1.15, 0.55, 1.15);
      sub.translate(ox, oy, oz);
      pineParts.push(normalizeForMerge(sub));
      sub.dispose();
    }
    const pineCanopyGeo = mergeGeometries(pineParts, false)!;
    pineParts.forEach((g) => g.dispose());

    const c1 = new THREE.ConeGeometry(0.95, 4.4, 8);
    c1.translate(0, 3.6, 0);
    const c2 = new THREE.ConeGeometry(0.72, 3.2, 8);
    c2.translate(0, 4.8, 0);
    const cypressCanopyGeo = mergeGeometries([normalizeForMerge(c1), normalizeForMerge(c2)], false)!;
    c1.dispose();
    c2.dispose();

    const oliveParts: THREE.BufferGeometry[] = [];
    for (const [ox, oy, oz, r] of [
      [0, 3.0, 0, 1.55],
      [-0.85, 2.75, 0.45, 1.15],
      [0.85, 2.8, -0.4, 1.2],
      [0.2, 2.7, 0.85, 1.1],
    ]) {
      const puff = new THREE.DodecahedronGeometry(r, 1);
      puff.scale(1.08, 0.78, 1.08);
      puff.translate(ox, oy, oz);
      oliveParts.push(normalizeForMerge(puff));
      puff.dispose();
    }
    const oliveCanopyGeo = mergeGeometries(oliveParts, false)!;
    oliveParts.forEach((g) => g.dispose());

    // Reusable unit trunk & stone planter geometries
    const trunkUnitGeo = new THREE.CylinderGeometry(0.15, 0.24, 1.0, 7);
    trunkUnitGeo.translate(0, 0.5, 0);
    const planterGeo = new THREE.BoxGeometry(1.35, 0.36, 1.35);
    planterGeo.translate(0, 0.18, 0);

    const pineMatrices: THREE.Matrix4[] = [];
    const cypressMatrices: THREE.Matrix4[] = [];
    const oliveMatrices: THREE.Matrix4[] = [];
    const trunkMatrices: THREE.Matrix4[] = [];
    const planterMatrices: THREE.Matrix4[] = [];

    const posV = new THREE.Vector3();
    const quatV = new THREE.Quaternion();
    const scaleV = new THREE.Vector3();

    treePlacements.forEach(([tx, tz, kind, scale, inPlanter], idx) => {
      const ty = getTerrainHeight(tx, tz) + (inPlanter ? 0.14 : 0.0);
      posV.set(tx, ty, tz);
      quatV.setFromAxisAngle(new THREE.Vector3(0, 1, 0), idx * 1.13);
      scaleV.setScalar(scale);
      const treeMat = new THREE.Matrix4().compose(posV, quatV, scaleV);

      if (kind === 'pine') pineMatrices.push(treeMat);
      else if (kind === 'cypress') cypressMatrices.push(treeMat);
      else oliveMatrices.push(treeMat);

      const trunkH = kind === 'pine' ? 3.6 : kind === 'cypress' ? 1.9 : 2.3;
      const trunkS = new THREE.Vector3(scale, trunkH * scale, scale);
      trunkMatrices.push(new THREE.Matrix4().compose(posV, quatV, trunkS));

      if (inPlanter) {
        planterMatrices.push(
          new THREE.Matrix4().compose(posV, new THREE.Quaternion(), new THREE.Vector3(scale, scale, scale))
        );
      }

      const colW = inPlanter ? 1.35 * scale : 0.55 * scale;
      this.addBoxCollider(tx, ty + 1.4, tz, colW, 2.8, colW);
    });

    // Strictly castShadow = false on foliage to keep mobile shadow pass fast!
    this.visualGroup.add(
      createStaticInstancedMesh(pineCanopyGeo, this.assets.materials.foliagePine, pineMatrices, false, true)
    );
    this.visualGroup.add(
      createStaticInstancedMesh(cypressCanopyGeo, this.assets.materials.foliageCypress, cypressMatrices, false, true)
    );
    this.visualGroup.add(
      createStaticInstancedMesh(oliveCanopyGeo, this.assets.materials.foliageOlive, oliveMatrices, false, true)
    );
    this.visualGroup.add(
      createStaticInstancedMesh(trunkUnitGeo, this.assets.materials.treeBark, trunkMatrices, true, true)
    );
    if (planterMatrices.length > 0) {
      this.visualGroup.add(
        createStaticInstancedMesh(planterGeo, this.assets.materials.seawallStone, planterMatrices, false, true)
      );
    }
  }

  private buildInstancedCoastalRocks(): void {
    const rockGeo = new THREE.DodecahedronGeometry(1, 1);
    const rockPlacements: [number, number, number, number, number][] = [
      [-92, 46, 3.8, 2.2, 3.4],
      [-86, 53, 2.6, 1.5, 2.4],
      [-95, 58, 4.5, 2.8, 4.1],
      [-80, 59, 1.9, 1.1, 1.8],
      [92, 46, 3.9, 2.4, 3.5],
      [87, 54, 2.8, 1.6, 2.5],
      [96, 59, 4.8, 3.0, 4.2],
      [81, 60, 2.1, 1.2, 1.9],
    ];

    const matrices: THREE.Matrix4[] = [];
    const eul = new THREE.Euler();
    const quat = new THREE.Quaternion();
    for (const [rx, rz, sx, sy, sz] of rockPlacements) {
      const ry = getTerrainHeight(rx, rz);
      eul.set(rx * 0.1, rz * 0.2, 0.15);
      quat.setFromEuler(eul);
      matrices.push(
        new THREE.Matrix4().compose(
          new THREE.Vector3(rx, ry + sy * 0.35, rz),
          quat,
          new THREE.Vector3(sx, sy, sz)
        )
      );
      this.addBoxCollider(rx, ry + sy * 0.4, rz, sx * 1.5, sy * 1.5, sz * 1.5);
    }

    this.visualGroup.add(
      createStaticInstancedMesh(rockGeo, this.assets.materials.cliffRock, matrices, false, true)
    );
  }

  private buildWorldBoundaryColliders(): void {
    this.addBoxCollider(0, 0.55, WATERLINE_Z - 0.4, 210, 2.1, 0.6);
    this.addBoxCollider(0, 8.0, -107.0, 216, 12.0, 1.5);
    this.addBoxCollider(-96.0, 8.0, -24.0, 2.0, 14.0, 174.0);
    this.addBoxCollider(96.0, 8.0, -24.0, 2.0, 14.0, 174.0);
  }

  private addBoxCollider(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number
  ): void {
    const m = new THREE.Mesh(this.unitBox, this.colliderMat);
    m.scale.set(w, h, d);
    m.position.set(x, y, z);
    this.collisionGroup.add(m);
  }
}
