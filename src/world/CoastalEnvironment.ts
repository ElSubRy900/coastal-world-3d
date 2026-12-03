import * as THREE from 'three';
import { Water } from 'three/addons/objects/Water.js';
import { Octree } from 'three/addons/math/Octree.js';
import { AssetManager } from '../assets/AssetManager';
import { ArchitectureBuilder } from './ArchitectureBuilder';
import {
  BEACH_STAIRS,
  PIER_SPEC,
  PROMENADE_START_Z,
  SEAWALL_Z,
  WATERLINE_Z,
  getTerrainHeight,
  getTownProfileY,
  isSeawallOpening,
} from './TerrainElevation';

interface SwayingTree {
  crown: THREE.Object3D;
  phase: number;
  ampScale: number;
}

interface StreetlampInstance {
  bulbWorldPos: THREE.Vector3;
  halo: THREE.Sprite;
  pool: THREE.Mesh;
}

export class CoastalEnvironment {
  public readonly visualGroup = new THREE.Group();
  public readonly collisionGroup = new THREE.Group();
  public readonly worldOctree = new Octree();
  public water!: Water;

  private readonly assets: AssetManager;
  private readonly colliderMat = new THREE.MeshBasicMaterial({ visible: false });
  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);

  private readonly swayingTrees: SwayingTree[] = [];
  private readonly streetlamps: StreetlampInstance[] = [];
  private readonly activeLampPointLights: THREE.PointLight[] = [];
  private shorelineFoamMesh!: THREE.Mesh;
  private elapsed = 0;

  constructor(scene: THREE.Scene, assets: AssetManager) {
    this.assets = assets;
    scene.add(this.visualGroup);

    // Pool of 6 real dynamic PointLights assigned to nearest streetlamps each frame for 60 FPS mobile PBR lighting
    for (let i = 0; i < 6; i++) {
      const pl = new THREE.PointLight(0xffbd6b, 0, 22, 1.7);
      pl.castShadow = false;
      scene.add(pl);
      this.activeLampPointLights.push(pl);
    }

    this.buildBaseTerrainAndShoreline();
    this.buildRoadAndSidewalkNetwork();
    this.buildPromenadeSeawallStairsAndPier();
    this.buildOceanWater();
    this.buildNeighbourhoodAndTownBuildings();
    this.buildTreesBenchesAndStreetlamps();
    this.buildWorldBoundaryColliders();

    // Compute world matrices before building Octree
    this.collisionGroup.updateMatrixWorld(true);
    this.worldOctree.fromGraphNode(this.collisionGroup);
  }

  public update(
    dt: number,
    playerPos: THREE.Vector3,
    nightFactor: number,
    windStrength: number,
    sunDirection: THREE.Vector3,
    sunWaterColor: THREE.Color,
    deepWaterColor: THREE.Color
  ): void {
    this.elapsed += dt;

    // 1. Animate Three.js Water shader waves & dynamic sun/moon reflection
    const waterUniforms = this.water.material.uniforms;
    const waveSpeed = 0.42 + windStrength * 0.55;
    waterUniforms['time'].value += dt * waveSpeed;
    waterUniforms['sunDirection'].value.copy(sunDirection).normalize();
    waterUniforms['sunColor'].value.copy(sunWaterColor);
    waterUniforms['waterColor'].value.copy(deepWaterColor);
    waterUniforms['distortionScale'].value = THREE.MathUtils.lerp(2.4, 5.8, windStrength);

    // 2. Animate shoreline wave-foam ribbon washing gently onto wet sand
    if (this.shorelineFoamMesh) {
      const surge = Math.sin(this.elapsed * 0.95) * 0.85 + Math.sin(this.elapsed * 1.7) * 0.3;
      this.shorelineFoamMesh.position.z = WATERLINE_Z - 0.6 + surge;
      this.shorelineFoamMesh.position.y = Math.max(0.03, getTownProfileY(this.shorelineFoamMesh.position.z) + 0.035);
      const foamMat = this.shorelineFoamMesh.material as THREE.MeshBasicMaterial;
      const pulse = 0.48 + Math.sin(this.elapsed * 0.95 + 0.7) * 0.22 + windStrength * 0.18;
      foamMat.opacity = THREE.MathUtils.clamp(pulse * (1.0 - nightFactor * 0.45), 0.16, 0.85);
      this.assets.shorelineFoamTexture.offset.x = this.elapsed * 0.018;
    }

    // 3. Animate swaying coastal trees in wind
    const swayBase = 0.016 + windStrength * 0.065;
    for (const tree of this.swayingTrees) {
      const t = this.elapsed * (1.35 + windStrength * 1.4) + tree.phase;
      tree.crown.rotation.z = Math.sin(t) * swayBase * tree.ampScale;
      tree.crown.rotation.x = Math.cos(t * 0.78) * swayBase * 0.7 * tree.ampScale;
    }

    // 4. Assign the 6 real PointLights to the 6 closest streetlamps when dusk/night is active
    if (nightFactor <= 0.02) {
      for (const pl of this.activeLampPointLights) {
        if (pl.intensity !== 0) pl.intensity = 0;
      }
      return;
    }

    // Find 6 closest streetlamps to player without allocating large arrays
    const ranked = this.streetlamps
      .map((lamp) => ({
        lamp,
        distSq: lamp.bulbWorldPos.distanceToSquared(playerPos),
      }))
      .sort((a, b) => a.distSq - b.distSq);

    for (let i = 0; i < this.activeLampPointLights.length; i++) {
      const pl = this.activeLampPointLights[i];
      const entry = ranked[i];
      if (entry) {
        pl.position.copy(entry.lamp.bulbWorldPos);
        pl.position.y -= 0.25;
        pl.intensity = nightFactor * 26.0;
      } else {
        pl.intensity = 0;
      }
    }
  }

  private buildBaseTerrainAndShoreline(): void {
    // 1. Main Land Terrain (z = -114 to +40, x = -112 to +112)
    const landGeo = new THREE.PlaneGeometry(224, 154, 96, 76);
    landGeo.rotateX(-Math.PI * 0.5);
    const landPos = landGeo.attributes.position;
    for (let i = 0; i < landPos.count; i++) {
      const x = landPos.getX(i);
      const z = landPos.getZ(i) - 37.0; // shift [-77..+77] -> [-114..+40]
      landPos.setZ(i, z);
      landPos.setY(i, getTerrainHeight(x, z));
    }
    landGeo.computeVertexNormals();

    const landMesh = new THREE.Mesh(landGeo, this.assets.materials.grass);
    landMesh.receiveShadow = true;
    this.visualGroup.add(landMesh);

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
    const beachGeo = new THREE.PlaneGeometry(224, 42, 88, 28);
    beachGeo.rotateX(-Math.PI * 0.5);
    const bPos = beachGeo.attributes.position;
    for (let i = 0; i < bPos.count; i++) {
      const x = bPos.getX(i);
      const z = bPos.getZ(i) + 61.0; // [-21..+21] -> [+40..+82]
      bPos.setZ(i, z);
      bPos.setY(i, getTerrainHeight(x, z));
    }
    beachGeo.computeVertexNormals();

    const beachMesh = new THREE.Mesh(beachGeo, this.assets.materials.sandDry);
    beachMesh.receiveShadow = true;
    this.visualGroup.add(beachMesh);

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
    const wetGeo = new THREE.PlaneGeometry(180, 7.2, 60, 8);
    wetGeo.rotateX(-Math.PI * 0.5);
    const wPos = wetGeo.attributes.position;
    for (let i = 0; i < wPos.count; i++) {
      const x = wPos.getX(i);
      const z = wPos.getZ(i) + 58.0;
      wPos.setZ(i, z);
      wPos.setY(i, getTerrainHeight(x, z) + 0.015);
    }
    wetGeo.computeVertexNormals();
    const wetMesh = new THREE.Mesh(wetGeo, this.assets.materials.sandWet);
    wetMesh.receiveShadow = true;
    this.visualGroup.add(wetMesh);

    // Animated shoreline surf foam ribbon
    const foamGeo = new THREE.PlaneGeometry(184, 3.4, 64, 2);
    foamGeo.rotateX(-Math.PI * 0.5);
    const foamMat = new THREE.MeshBasicMaterial({
      map: this.assets.shorelineFoamTexture,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
    });
    this.shorelineFoamMesh = new THREE.Mesh(foamGeo, foamMat);
    this.shorelineFoamMesh.position.set(0, 0.05, WATERLINE_Z - 0.5);
    this.visualGroup.add(this.shorelineFoamMesh);

    // Decorative natural coastal boulders framing East & West headland coves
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
    for (const [rx, rz, sx, sy, sz] of rockPlacements) {
      const ry = getTerrainHeight(rx, rz);
      const rock = new THREE.Mesh(rockGeo, this.assets.materials.cliffRock);
      rock.position.set(rx, ry + sy * 0.35, rz);
      rock.scale.set(sx, sy, sz);
      rock.rotation.set(rx * 0.1, rz * 0.2, 0.15);
      rock.castShadow = true;
      rock.receiveShadow = true;
      this.visualGroup.add(rock);
      this.addBoxCollider(rx, ry + sy * 0.4, rz, sx * 1.5, sy * 1.5, sz * 1.5);
    }
  }

  private buildRoadAndSidewalkNetwork(): void {
    // 1. North-South Roads (contoured smoothly along Z!)
    // Central Coastal Avenue: x = 0, z = -98 to +24, width = 9.0m
    this.buildContouredNSRoad(0, -98, PROMENADE_START_Z, 9.0, 2.8, true);
    // West Cliff Lane: x = -52, z = -90 to +24, width = 7.4m
    this.buildContouredNSRoad(-52, -90, PROMENADE_START_Z, 7.4, 2.1, false);
    // East Bay Lane: x = +52, z = -90 to +24, width = 7.4m
    this.buildContouredNSRoad(52, -90, PROMENADE_START_Z, 7.4, 2.1, false);

    // 2. East-West Streets (on flat terraces!)
    // Town Main Street: z = -15, x = -84 to +84, width = 10.0m, 3.0m curbed sidewalks
    this.buildFlatEWRoad(-84, 84, -15.0, 10.0, 3.1, [-52, 0, 52], true);
    // Residential Cypress Way: z = -52, x = -78 to +78, width = 7.6m
    this.buildFlatEWRoad(-78, 78, -52.0, 7.6, 2.0, [-52, 0, 52], false);
    // Residential Harborview Lane: z = -84, x = -78 to +78, width = 7.6m
    this.buildFlatEWRoad(-78, 78, -84.0, 7.6, 2.0, [-52, 0, 52], false);

    // 3. Crisp White Zebra Crosswalks at Town & Neighbourhood Intersections
    this.buildCrosswalk(0, -21.2, 8.4, false);
    this.buildCrosswalk(0, -8.8, 8.4, false);
    this.buildCrosswalk(-6.2, -15.0, 9.2, true);
    this.buildCrosswalk(6.2, -15.0, 9.2, true);
    this.buildCrosswalk(-52, -21.0, 6.8, false);
    this.buildCrosswalk(52, -21.0, 6.8, false);
    this.buildCrosswalk(0, 22.2, 8.4, false); // Promenade waterfront crossing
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
    const segsZ = Math.ceil(length / 1.5);
    const roadGeo = new THREE.PlaneGeometry(roadWidth, length, 2, segsZ);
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
    roadMesh.receiveShadow = true;
    this.visualGroup.add(roadMesh);

    // Dashed centerline skipping EW intersections (-84, -52, -15)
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
          dp.setY(i, getTownProfileY(dz) + 0.045);
        }
        dashGeo.computeVertexNormals();
        const dash = new THREE.Mesh(dashGeo, this.assets.materials.roadYellowMarking);
        dash.receiveShadow = true;
        this.visualGroup.add(dash);
      }
    }

    // Raised curbed sidewalks segmented neatly between EW street intersections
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
    const segs = Math.max(4, Math.ceil(len / 2.0));

    // Top walkable slab + smooth beveled ramp ends for ADA curb cuts
    const topGeo = new THREE.PlaneGeometry(width, len, 2, segs);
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
    topMesh.receiveShadow = true;
    this.visualGroup.add(topMesh);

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

    // Curb vertical side ribbons
    for (const edge of [-1, 1]) {
      const sideGeo = new THREE.PlaneGeometry(len, curbH, segs, 1);
      sideGeo.rotateY(edge > 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
      const sp = sideGeo.attributes.position;
      for (let i = 0; i < sp.count; i++) {
        const localY = sp.getY(i); // [-curbH/2 .. +curbH/2]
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
      curbMesh.receiveShadow = true;
      this.visualGroup.add(curbMesh);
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
    const totalLen = xEnd - xStart;

    const roadGeo = new THREE.PlaneGeometry(totalLen, roadWidth);
    roadGeo.rotateX(-Math.PI * 0.5);
    const roadMesh = new THREE.Mesh(roadGeo, this.assets.materials.asphalt);
    roadMesh.position.set((xStart + xEnd) * 0.5, baseY + 0.032, centerZ);
    roadMesh.receiveShadow = true;
    this.visualGroup.add(roadMesh);

    // Center dashed lane markings skipping NS intersections
    for (let x = xStart + 4; x < xEnd - 4; x += 4.4) {
      if (nsCrossingsX.some((cx) => Math.abs(x - cx) < 6.8)) continue;
      const dash = new THREE.Mesh(
        new THREE.PlaneGeometry(2.1, 0.16),
        isMainStreet ? this.assets.materials.roadYellowMarking : this.assets.materials.roadMarking
      );
      dash.rotation.x = -Math.PI * 0.5;
      dash.position.set(x, baseY + 0.046, centerZ);
      dash.receiveShadow = true;
      this.visualGroup.add(dash);
    }

    // Sidewalk segments between NS roads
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
        sw.receiveShadow = true;
        this.visualGroup.add(sw);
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
      const y = getTownProfileY(z) + 0.048;
      const w = verticalStripes ? 2.4 : 0.46;
      const d = verticalStripes ? 0.46 : 2.4;
      const stripe = new THREE.Mesh(
        new THREE.PlaneGeometry(w, d),
        this.assets.materials.roadMarking
      );
      stripe.rotation.x = -Math.PI * 0.5;
      stripe.position.set(x, y, z);
      stripe.receiveShadow = true;
      this.visualGroup.add(stripe);
    }
  }

  private buildPromenadeSeawallStairsAndPier(): void {
    const promY = 2.6;
    const promDepth = SEAWALL_Z - PROMENADE_START_Z; // 16m
    const promCenterZ = (PROMENADE_START_Z + SEAWALL_Z) * 0.5; // +32m

    // 1. Timber Coastal Boardwalk Wings (West: -88..-18, East: +18..+88) + Central Stone Plaza (-18..+18)
    for (const [xa, xb, mat] of [
      [-88, -18, this.assets.materials.boardwalkWood],
      [-18, 18, this.assets.materials.plazaStone],
      [18, 88, this.assets.materials.boardwalkWood],
    ] as [number, number, THREE.MeshStandardMaterial][]) {
      const w = xb - xa;
      const deck = new THREE.Mesh(new THREE.BoxGeometry(w, 0.14, promDepth), mat);
      deck.position.set((xa + xb) * 0.5, promY + 0.02, promCenterZ);
      deck.receiveShadow = true;
      this.visualGroup.add(deck);
      this.addBoxCollider((xa + xb) * 0.5, promY + 0.02, promCenterZ, w, 0.14, promDepth);
    }

    // Decorative Promenade Compass Plaza Ring at (0, promY + 0.095, 32)
    const ringOuter = new THREE.Mesh(
      new THREE.RingGeometry(4.2, 4.65, 48),
      this.assets.materials.darkMetal
    );
    ringOuter.rotation.x = -Math.PI * 0.5;
    ringOuter.position.set(0, promY + 0.095, 32.0);
    this.visualGroup.add(ringOuter);

    const ringInner = new THREE.Mesh(
      new THREE.CircleGeometry(1.6, 32),
      this.assets.materials.seawallStone
    );
    ringInner.rotation.x = -Math.PI * 0.5;
    ringInner.position.set(0, promY + 0.095, 32.0);
    this.visualGroup.add(ringInner);

    // 2. Vertical Stone Seawall Retention Face along z = SEAWALL_Z (40.0m) from y = 0.9m up to y = 2.68m
    const wallH = 1.85;
    const seawallFace = new THREE.Mesh(
      new THREE.BoxGeometry(178, wallH, 0.55),
      this.assets.materials.seawallStone
    );
    seawallFace.position.set(0, 1.74, SEAWALL_Z - 0.15);
    seawallFace.castShadow = true;
    seawallFace.receiveShadow = true;
    this.visualGroup.add(seawallFace);

    // Seawall stone coping & brushed-metal oceanfront railings (skipping stair & pier openings!)
    const railSegStart = -88;
    const railSegEnd = 88;
    let curX = railSegStart;
    const step = 1.0;
    while (curX < railSegEnd) {
      if (isSeawallOpening(curX + step * 0.5)) {
        curX += step;
        continue;
      }
      let spanEnd = curX + step;
      while (spanEnd < railSegEnd && !isSeawallOpening(spanEnd + step * 0.5)) {
        spanEnd += step;
      }
      this.buildSeawallRailingSpan(curX, spanEnd, SEAWALL_Z - 0.12, promY + 0.08);
      curX = spanEnd;
    }

    // Also add seawall drop-off collider along non-opening spans so player never accidentally walks off the 1.44m seawall ledge
    curX = railSegStart;
    while (curX < railSegEnd) {
      if (isSeawallOpening(curX + 0.5)) {
        curX += 1.0;
        continue;
      }
      let spanEnd = curX + 1.0;
      while (spanEnd < railSegEnd && !isSeawallOpening(spanEnd + 0.5)) {
        spanEnd += 1.0;
      }
      const spanW = spanEnd - curX;
      this.addBoxCollider((curX + spanEnd) * 0.5, 2.25, SEAWALL_Z - 0.05, spanW, 3.0, 0.55);
      curX = spanEnd;
    }

    // 3. Three Grand Stone & Timber Staircases leading down to Sandy Shoreline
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
        stepMesh.position.set(st.centerX, (st.yBottom - 0.35) + blockH * 0.5, treadZ);
        stepMesh.castShadow = true;
        stepMesh.receiveShadow = true;
        this.visualGroup.add(stepMesh);
      }

      // Smooth angled ramp collider matching exact stair slope so player glides up/down stairs effortlessly!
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

      // Stone cheek-walls & brushed steel handrails flanking each staircase
      for (const side of [-1, 1]) {
        const rx = st.centerX + side * (st.width * 0.5 + 0.14);
        const rail = new THREE.Mesh(
          new THREE.BoxGeometry(0.08, 0.08, slopeLen + 0.2),
          this.assets.materials.brushedSteel
        );
        rail.position.set(rx, (st.yTop + st.yBottom) * 0.5 + 0.88, (st.zStart + st.zEnd) * 0.5);
        rail.rotation.x = slopeAngle;
        rail.castShadow = true;
        this.visualGroup.add(rail);

        // Cheek wall + rail posts + collider
        for (const t of [0.05, 0.5, 0.95]) {
          const pz = st.zStart + run * t;
          const py = st.yTop - rise * t;
          const post = new THREE.Mesh(
            new THREE.BoxGeometry(0.14, 0.95, 0.14),
            this.assets.materials.darkMetal
          );
          post.position.set(rx, py + 0.46, pz);
          post.castShadow = true;
          this.visualGroup.add(post);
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

    // 4. Scenic Wooden Ocean Viewing Pier (extending from z = 40 to z = 72 over the waves!)
    const pierLen = PIER_SPEC.zEnd - PIER_SPEC.zStart;
    const pierCenterZ = (PIER_SPEC.zStart + PIER_SPEC.zEnd) * 0.5;
    const pierDeck = new THREE.Mesh(
      new THREE.BoxGeometry(PIER_SPEC.width, 0.22, pierLen),
      this.assets.materials.pierWood
    );
    pierDeck.position.set(PIER_SPEC.centerX, PIER_SPEC.deckY - 0.03, pierCenterZ);
    pierDeck.castShadow = true;
    pierDeck.receiveShadow = true;
    this.visualGroup.add(pierDeck);
    this.addBoxCollider(
      PIER_SPEC.centerX,
      PIER_SPEC.deckY - 0.03,
      pierCenterZ,
      PIER_SPEC.width,
      0.24,
      pierLen
    );

    // Timber pier pilings driven into beach & ocean floor
    const pilingGeo = new THREE.CylinderGeometry(0.2, 0.22, 6.2, 10);
    for (let pz = PIER_SPEC.zStart + 2.5; pz <= PIER_SPEC.zEnd - 0.8; pz += 5.5) {
      for (const side of [-1, 1]) {
        const piling = new THREE.Mesh(pilingGeo, this.assets.materials.darkWood);
        piling.position.set(
          PIER_SPEC.centerX + side * (PIER_SPEC.width * 0.5 - 0.35),
          PIER_SPEC.deckY - 3.1,
          pz
        );
        piling.castShadow = true;
        this.visualGroup.add(piling);
      }
    }

    // Pier left/right/end protective timber & cable railings + Octree colliders
    const pierRailH = 1.05;
    for (const side of [-1, 1]) {
      const rx = PIER_SPEC.centerX + side * (PIER_SPEC.width * 0.5 - 0.08);
      const topRail = new THREE.Mesh(
        new THREE.BoxGeometry(0.1, 0.08, pierLen),
        this.assets.materials.darkWood
      );
      topRail.position.set(rx, PIER_SPEC.deckY + pierRailH, pierCenterZ);
      topRail.castShadow = true;
      this.visualGroup.add(topRail);

      const midRail = new THREE.Mesh(
        new THREE.BoxGeometry(0.05, 0.05, pierLen),
        this.assets.materials.brushedSteel
      );
      midRail.position.set(rx, PIER_SPEC.deckY + pierRailH * 0.52, pierCenterZ);
      this.visualGroup.add(midRail);

      for (let pz = PIER_SPEC.zStart + 0.5; pz <= PIER_SPEC.zEnd; pz += 3.2) {
        const post = new THREE.Mesh(
          new THREE.BoxGeometry(0.12, pierRailH, 0.12),
          this.assets.materials.darkWood
        );
        post.position.set(rx, PIER_SPEC.deckY + pierRailH * 0.5, pz);
        post.castShadow = true;
        this.visualGroup.add(post);
      }

      this.addBoxCollider(rx, PIER_SPEC.deckY + 0.6, pierCenterZ, 0.25, 1.35, pierLen);
    }

    // Pier seaward end railing + collider
    const endRail = new THREE.Mesh(
      new THREE.BoxGeometry(PIER_SPEC.width, 0.08, 0.1),
      this.assets.materials.darkWood
    );
    endRail.position.set(PIER_SPEC.centerX, PIER_SPEC.deckY + pierRailH, PIER_SPEC.zEnd - 0.06);
    this.visualGroup.add(endRail);
    const endMidRail = new THREE.Mesh(
      new THREE.BoxGeometry(PIER_SPEC.width, 0.05, 0.05),
      this.assets.materials.brushedSteel
    );
    endMidRail.position.set(
      PIER_SPEC.centerX,
      PIER_SPEC.deckY + pierRailH * 0.52,
      PIER_SPEC.zEnd - 0.06
    );
    this.visualGroup.add(endMidRail);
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

    // Low stone plinth curb
    const curb = new THREE.Mesh(
      new THREE.BoxGeometry(span, 0.24, 0.34),
      this.assets.materials.seawallStone
    );
    curb.position.set(cx, deckY + 0.12, z);
    curb.castShadow = true;
    curb.receiveShadow = true;
    this.visualGroup.add(curb);

    // Brushed steel top handrail & mid horizontal cables
    const topBar = new THREE.Mesh(
      new THREE.BoxGeometry(span, 0.07, 0.09),
      this.assets.materials.brushedSteel
    );
    topBar.position.set(cx, deckY + railH, z);
    topBar.castShadow = true;
    this.visualGroup.add(topBar);

    for (const hFrac of [0.46, 0.72]) {
      const cable = new THREE.Mesh(
        new THREE.BoxGeometry(span, 0.03, 0.03),
        this.assets.materials.darkMetal
      );
      cable.position.set(cx, deckY + railH * hFrac, z);
      this.visualGroup.add(cable);
    }

    // Stone bollards & metal stanchions every ~3.4m
    const count = Math.max(1, Math.round(span / 3.4));
    for (let i = 0; i <= count; i++) {
      const px = x1 + (i / count) * span;
      const isMajor = i === 0 || i === count || i % 3 === 0;
      const post = new THREE.Mesh(
        new THREE.BoxGeometry(isMajor ? 0.32 : 0.08, railH, isMajor ? 0.32 : 0.08),
        isMajor ? this.assets.materials.seawallStone : this.assets.materials.darkMetal
      );
      post.position.set(px, deckY + railH * 0.5, z);
      post.castShadow = true;
      this.visualGroup.add(post);
    }
  }

  private buildOceanWater(): void {
    const waterGeo = new THREE.PlaneGeometry(4600, 4600);
    this.water = new Water(waterGeo, {
      textureWidth: 512,
      textureHeight: 512,
      waterNormals: this.assets.waterNormalsTexture,
      sunDirection: new THREE.Vector3(0.4, 0.35, 0.85).normalize(),
      sunColor: 0xffd79e,
      waterColor: 0x0b4c68,
      distortionScale: 2.8,
      fog: true,
    });
    this.water.rotation.x = -Math.PI * 0.5;
    // Extend from z = +48 (cleanly tucked under the dry beach) out to z = +4648!
    this.water.position.set(0, 0.0, 2348.0);
    this.visualGroup.add(this.water);
  }

  private buildNeighbourhoodAndTownBuildings(): void {
    const arch = new ArchitectureBuilder(this.assets, this.visualGroup, this.collisionGroup);
    const m = this.assets.materials;

    // ---------------------------------------------------------
    // ZONE 1: RESIDENTIAL NEIGHBOURHOOD (12 Distinct 2-Story Houses)
    // ---------------------------------------------------------
    // North of Harborview Lane (z = -99, facing South +Z onto Harborview Lane z = -84)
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
      lotWidth: 14, lotDepth: 19, hasDriveway: false, fenceStyle: 'picket', windowStyleIndex: 2,
    });
    arch.buildResidentialHouse({
      x: 13.5, z: -98.5, width: 10.4, depth: 8.8, wallHeight: 5.9, facingAngle: 0,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 16, lotDepth: 19, hasDriveway: true, fenceStyle: 'stone', windowStyleIndex: 3,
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

    // Block between Harborview Lane (z = -84) and Cypress Way (z = -52):
    // Houses at z = -66 facing South (+Z) onto Cypress Way & z = -70 facing North (-Z) onto Harborview
    arch.buildResidentialHouse({
      x: -34, z: -72.5, width: 10.2, depth: 8.2, wallHeight: 5.7, facingAngle: Math.PI,
      wallMaterial: m.plasterSlate, roofMaterial: m.roofCharcoal, hasUpperBalcony: false,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 2,
    });
    arch.buildResidentialHouse({
      x: 34, z: -72.5, width: 10.4, depth: 8.2, wallHeight: 5.8, facingAngle: Math.PI,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofSlate, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'stone', windowStyleIndex: 3,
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
      lotWidth: 18, lotDepth: 18, hasDriveway: true, fenceStyle: 'stone', windowStyleIndex: 2,
    });
    arch.buildResidentialHouse({
      x: 68, z: -66.0, width: 11.0, depth: 9.0, wallHeight: 6.0, facingAngle: 0,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofSlate, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 18, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 3,
    });

    // South side of Cypress Way (z = -40, still on flat y = 5.40 plateau, facing North onto Cypress Way!)
    arch.buildResidentialHouse({
      x: -29, z: -40.5, width: 10.5, depth: 8.2, wallHeight: 5.8, facingAngle: Math.PI,
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'hedge', windowStyleIndex: 1,
    });
    arch.buildResidentialHouse({
      x: 29, z: -40.5, width: 10.5, depth: 8.2, wallHeight: 5.8, facingAngle: Math.PI,
      wallMaterial: m.plasterSeafoam, accentBrick: true, roofMaterial: m.roofCharcoal, hasUpperBalcony: true,
      lotWidth: 18, lotDepth: 14, hasDriveway: true, fenceStyle: 'picket', windowStyleIndex: 2,
    });

    // ---------------------------------------------------------
    // ZONE 2: TOWN & MAIN STREET (14 Multi-Story Storefronts & Cafes)
    // ---------------------------------------------------------
    // North Side of Main Street (z = -28.5, facing South +Z onto Main Street z = -15)
    arch.buildTownBuilding({
      x: -36, z: -28.2, width: 13.5, depth: 10.5, floors: 3, facingAngle: 0,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2b5c78, hasBalconies: true, hasOutdoorPatio: false, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: -17.5, z: -28.0, width: 14.5, depth: 10.8, floors: 3, facingAngle: 0,
      wallMaterial: m.brickWall, roofMaterial: m.roofSlate, roofStyle: 'flat-cornice',
      awningColor: 0x8d3b32, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 1,
    });
    arch.buildTownBuilding({
      x: 17.5, z: -28.0, width: 14.5, depth: 10.8, floors: 4, facingAngle: 0,
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2e6b56, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 2,
    });
    arch.buildTownBuilding({
      x: 36, z: -28.2, width: 13.5, depth: 10.5, floors: 3, facingAngle: 0,
      wallMaterial: m.plasterTerracotta, roofMaterial: m.roofCharcoal, roofStyle: 'flat-cornice',
      awningColor: 0xc27d38, hasBalconies: true, hasOutdoorPatio: false, windowStyleIndex: 3,
    });
    arch.buildTownBuilding({
      x: -68, z: -28.2, width: 14.0, depth: 10.5, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x356482, hasBalconies: false, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 68, z: -28.2, width: 14.0, depth: 10.5, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofSlate, roofStyle: 'pitched-tile',
      awningColor: 0x8b4639, hasBalconies: true, windowStyleIndex: 1,
    });

    // South Side of Main Street (z = -1.8, facing North -Z onto Main Street z = -15)
    arch.buildTownBuilding({
      x: -36, z: -1.8, width: 13.5, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterWhite, roofMaterial: m.roofSlate, roofStyle: 'flat-cornice',
      awningColor: 0x335d7a, hasBalconies: true, windowStyleIndex: 2,
    });
    arch.buildTownBuilding({
      x: -18.5, z: -1.8, width: 13.0, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterTerracotta, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2f6853, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 3,
    });
    arch.buildTownBuilding({
      x: 18.5, z: -1.8, width: 13.0, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x944034, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 36, z: -1.8, width: 13.5, depth: 10.2, floors: 3, facingAngle: Math.PI,
      wallMaterial: m.plasterSlate, roofMaterial: m.roofCharcoal, roofStyle: 'flat-cornice',
      awningColor: 0x2c5a75, hasBalconies: true, windowStyleIndex: 1,
    });

    // Lower Coastal Avenue Waterfront Boutiques & Cafés (z = +12.5, hugging Coastal Ave sidewalks!)
    // Flanking the player's opening vista down to the Promenade & Sea!
    arch.buildTownBuilding({
      x: -13.6, z: 12.5, width: 12.0, depth: 10.6, floors: 3, facingAngle: Math.PI * 0.5, // Faces +X onto Coastal Avenue!
      wallMaterial: m.plasterCream, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x265c78, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 2,
    });
    arch.buildTownBuilding({
      x: 13.6, z: 12.5, width: 12.0, depth: 10.6, floors: 3, facingAngle: -Math.PI * 0.5, // Faces -X onto Coastal Avenue!
      wallMaterial: m.plasterWhite, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0xa14939, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 3,
    });
    // Oceanfront Cafes facing South (+Z) directly onto the Waterfront Promenade!
    arch.buildTownBuilding({
      x: -36, z: 15.2, width: 14.0, depth: 10.0, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterSeafoam, roofMaterial: m.roofTerracotta, roofStyle: 'pitched-tile',
      awningColor: 0x2d6958, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 0,
    });
    arch.buildTownBuilding({
      x: 36, z: 15.2, width: 14.0, depth: 10.0, floors: 2, facingAngle: 0,
      wallMaterial: m.plasterWarm, roofMaterial: m.roofSlate, roofStyle: 'flat-cornice',
      awningColor: 0x2b5c78, hasBalconies: true, hasOutdoorPatio: true, windowStyleIndex: 1,
    });

    // Populate patio tabletops with procedural fallbacks immediately, then upgrade with real Khronos/Three.js GLB props!
    this.populateCafePatioProps(arch.patioTableTops);
  }

  private populateCafePatioProps(tableTops: THREE.Vector3[]): void {
    const placeholders: THREE.Object3D[] = [];
    for (let i = 0; i < tableTops.length; i++) {
      const pt = tableTops[i];
      const holder = new THREE.Group();
      holder.position.copy(pt);
      // Clean procedural fallback ceramic cup/vase
      const vase = new THREE.Mesh(
        new THREE.CylinderGeometry(0.06, 0.05, 0.14, 10),
        this.assets.materials.trimWhite
      );
      vase.position.y = 0.07;
      holder.add(vase);
      this.visualGroup.add(holder);
      placeholders.push(holder);
    }

    // Upgrade even-indexed tables with Khronos GlassVaseFlowers.glb & odd-indexed with Three.js coffeeMug.glb
    this.assets.loadGLTF('./assets/models/cafe_flowers.glb').then((gltf) => {
      if (!gltf) return;
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const size = new THREE.Vector3();
      box.getSize(size);
      const targetH = 0.28;
      const scale = size.y > 0.001 ? targetH / size.y : 1.0;

      for (let i = 0; i < placeholders.length; i += 2) {
        const holder = placeholders[i];
        holder.clear();
        const clone = gltf.scene.clone(true);
        clone.scale.setScalar(scale);
        const cloneBox = new THREE.Box3().setFromObject(clone);
        clone.position.y = -cloneBox.min.y;
        holder.add(clone);
      }
    });

    this.assets.loadGLTF('./assets/models/coffee_mug.glb').then((gltf) => {
      if (!gltf) return;
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const size = new THREE.Vector3();
      box.getSize(size);
      const targetH = 0.13;
      const scale = size.y > 0.001 ? targetH / size.y : 1.0;

      for (let i = 1; i < placeholders.length; i += 2) {
        const holder = placeholders[i];
        holder.clear();
        const clone = gltf.scene.clone(true);
        clone.scale.setScalar(scale);
        const cloneBox = new THREE.Box3().setFromObject(clone);
        clone.position.y = -cloneBox.min.y;
        holder.add(clone);
      }
    });
  }

  private buildTreesBenchesAndStreetlamps(): void {
    // 1. Classic Dark-Bronze Streetlamps along Coastal Ave, Main St, Residential Lanes, Promenade & Pier
    const lampCoords: [number, number][] = [
      // Coastal Avenue (flanking sidewalks down to the sea)
      [-6.2, -74], [6.2, -74],
      [-6.2, -38], [6.2, -38],
      [-6.4, -22], [6.4, -22],
      [-6.4, -6], [6.4, -6],
      [-6.4, 8], [6.4, 8],
      [-6.4, 21], [6.4, 21],
      // Main Street
      [-62, -21.6], [-42, -21.6], [-25, -21.6], [25, -21.6], [42, -21.6], [62, -21.6],
      [-62, -8.4], [-42, -8.4], [-25, -8.4], [25, -8.4], [42, -8.4], [62, -8.4],
      // Residential Lanes
      [-38, -46.8], [38, -46.8], [-38, -78.8], [38, -78.8],
      // Waterfront Promenade overlooking the Ocean
      [-72, 38.6], [-52, 38.6], [-28, 38.6], [-11, 38.6], [11, 38.6], [32, 38.6], [52, 38.6], [72, 38.6],
      // Pier Lookout Lamps
      [PIER_SPEC.centerX - 2.9, 55.0],
      [PIER_SPEC.centerX + 2.9, 55.0],
      [PIER_SPEC.centerX - 2.9, 70.5],
      [PIER_SPEC.centerX + 2.9, 70.5],
    ];

    for (const [lx, lz] of lampCoords) {
      const ly = lz > SEAWALL_Z ? PIER_SPEC.deckY : getTownProfileY(lz) + 0.14;
      this.addStreetlamp(lx, ly, lz);
    }

    // 2. Coastal Wood & Cast-Iron Benches (Promenade ocean-view benches + Main Street sidewalk benches + Pier end bench)
    const benchSpecs: [number, number, number, boolean][] = [
      [-60, 38.2, 0, false],
      [-20, 38.2, 0, false],
      [10, 38.2, 0, false],
      [31, 38.2, 0, false],
      [60, 38.2, 0, false],
      [-28, -21.4, 0, false],
      [28, -21.4, 0, false],
      [-6.8, 2.0, Math.PI * 0.5, false],
      [6.8, 2.0, -Math.PI * 0.5, false],
      [PIER_SPEC.centerX, PIER_SPEC.zEnd - 1.5, 0, true],
    ];
    for (const [bx, bz, rotY, onPier] of benchSpecs) {
      const by = onPier ? PIER_SPEC.deckY + 0.08 : getTownProfileY(bz) + (bz > PROMENADE_START_Z ? 0.09 : 0.15);
      this.addCoastalBench(bx, by, bz, rotY);
    }

    // 3. Swaying Coastal Pine, Mediterranean Cypress & Olive/Oak Trees
    const treePlacements: [number, number, 'pine' | 'cypress' | 'olive', number, boolean][] = [
      // Neighbourhood yards & street lawns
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
      // Town sidewalk stone planter trees
      [-27, -21.4, 'olive', 0.85, true],
      [-9.5, -21.4, 'olive', 0.82, true],
      [9.5, -21.4, 'olive', 0.82, true],
      [27, -21.4, 'olive', 0.85, true],
      [-6.8, -1.5, 'olive', 0.82, true],
      [6.8, -1.5, 'olive', 0.82, true],
      // Promenade Parkland / Green Belt behind Boardwalk
      [-58, 26.5, 'pine', 1.18, true],
      [-23, 26.5, 'olive', 0.92, true],
      [25, 26.5, 'olive', 0.92, true],
      [58, 26.5, 'pine', 1.18, true],
      [-78, 28.0, 'pine', 1.25, false],
      [78, 28.0, 'pine', 1.25, false],
      // Coastal Headland & Upland Background Grove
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

    treePlacements.forEach(([tx, tz, kind, scale, inPlanter], idx) => {
      const ty = getTerrainHeight(tx, tz) + (inPlanter ? 0.14 : 0.0);
      this.addCoastalTree(tx, ty, tz, kind, scale, inPlanter, idx * 1.37);
    });
  }

  private addStreetlamp(x: number, y: number, z: number): void {
    const group = new THREE.Group();
    group.position.set(x, y, z);

    // Cast-iron base plinth + tapered post + curved finial lantern head
    const base = new THREE.Mesh(
      new THREE.CylinderGeometry(0.16, 0.22, 0.55, 10),
      this.assets.materials.darkMetal
    );
    base.position.y = 0.275;
    base.castShadow = true;
    group.add(base);

    const poleH = 3.85;
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.09, poleH, 10),
      this.assets.materials.darkMetal
    );
    pole.position.y = 0.55 + poleH * 0.5;
    pole.castShadow = true;
    group.add(pole);

    const lanternY = 0.55 + poleH + 0.22;
    const bulb = new THREE.Mesh(
      new THREE.CylinderGeometry(0.19, 0.14, 0.38, 8),
      this.assets.lampBulbMaterial
    );
    bulb.position.y = lanternY;
    group.add(bulb);

    const cap = new THREE.Mesh(
      new THREE.ConeGeometry(0.26, 0.2, 8),
      this.assets.materials.darkMetal
    );
    cap.position.y = lanternY + 0.26;
    group.add(cap);

    // Warm volumetric night halo sprite
    const halo = new THREE.Sprite(this.assets.lampHaloMaterial);
    halo.position.set(0, lanternY, 0);
    halo.scale.set(2.6, 2.6, 1.0);
    group.add(halo);

    // Soft warm light pool projected on the ground below lamp
    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(7.2, 7.2),
      this.assets.lampPoolMaterial
    );
    pool.rotation.x = -Math.PI * 0.5;
    pool.position.set(0, 0.03, 0);
    group.add(pool);

    this.visualGroup.add(group);
    this.addBoxCollider(x, y + 1.8, z, 0.36, 3.6, 0.36);

    this.streetlamps.push({
      bulbWorldPos: new THREE.Vector3(x, y + lanternY, z),
      halo,
      pool,
    });
  }

  private addCoastalBench(x: number, y: number, z: number, rotY: number): void {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.rotation.y = rotY;

    const seat = new THREE.Mesh(
      new THREE.BoxGeometry(1.85, 0.07, 0.52),
      this.assets.materials.darkWood
    );
    seat.position.set(0, 0.44, 0);
    seat.castShadow = true;
    seat.receiveShadow = true;
    g.add(seat);

    // Backrest positioned on North (-Z) side when rotY=0 so sitter faces +Z toward the Ocean!
    const back = new THREE.Mesh(
      new THREE.BoxGeometry(1.85, 0.44, 0.06),
      this.assets.materials.darkWood
    );
    back.position.set(0, 0.72, -0.23);
    back.rotation.x = -0.14;
    back.castShadow = true;
    g.add(back);

    for (const side of [-0.78, 0.78]) {
      const leg = new THREE.Mesh(
        new THREE.BoxGeometry(0.08, 0.44, 0.48),
        this.assets.materials.darkMetal
      );
      leg.position.set(side, 0.22, 0);
      leg.castShadow = true;
      g.add(leg);
    }

    this.visualGroup.add(g);

    const col = new THREE.Mesh(this.unitBox, this.colliderMat);
    col.scale.set(1.9, 0.9, 0.62);
    col.position.set(x, y + 0.45, z);
    col.rotation.y = rotY;
    this.collisionGroup.add(col);
  }

  private addCoastalTree(
    x: number,
    y: number,
    z: number,
    kind: 'pine' | 'cypress' | 'olive',
    scale: number,
    inPlanter: boolean,
    phase: number
  ): void {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.scale.setScalar(scale);

    if (inPlanter) {
      const planter = new THREE.Mesh(
        new THREE.BoxGeometry(1.35, 0.36, 1.35),
        this.assets.materials.seawallStone
      );
      planter.position.y = 0.18;
      planter.castShadow = true;
      planter.receiveShadow = true;
      g.add(planter);
    }

    const crownGroup = new THREE.Group();

    if (kind === 'cypress') {
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.12, 0.19, 1.9, 8),
        this.assets.materials.treeBark
      );
      trunk.position.y = 0.95;
      trunk.castShadow = true;
      g.add(trunk);

      crownGroup.position.y = 1.6;
      const c1 = new THREE.Mesh(
        new THREE.ConeGeometry(0.95, 4.4, 9),
        this.assets.materials.foliageCypress
      );
      c1.position.y = 2.0;
      c1.castShadow = true;
      c1.receiveShadow = true;
      crownGroup.add(c1);

      const c2 = new THREE.Mesh(
        new THREE.ConeGeometry(0.72, 3.2, 9),
        this.assets.materials.foliageCypress
      );
      c2.position.y = 3.2;
      c2.castShadow = true;
      crownGroup.add(c2);
    } else if (kind === 'pine') {
      // Mediterranean umbrella stone pine with tall trunk & broad layered canopy
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.16, 0.26, 3.6, 8),
        this.assets.materials.treeBark
      );
      trunk.position.y = 1.8;
      trunk.castShadow = true;
      g.add(trunk);

      crownGroup.position.y = 3.4;
      const domeMain = new THREE.Mesh(
        new THREE.DodecahedronGeometry(2.15, 1),
        this.assets.materials.foliagePine
      );
      domeMain.scale.set(1.25, 0.56, 1.2);
      domeMain.position.y = 0.95;
      domeMain.castShadow = true;
      domeMain.receiveShadow = true;
      crownGroup.add(domeMain);

      for (const [ox, oy, oz, r] of [
        [-1.0, 0.72, 0.6, 1.35],
        [1.05, 0.78, -0.5, 1.4],
        [0.1, 1.35, 0.1, 1.45],
      ]) {
        const sub = new THREE.Mesh(
          new THREE.DodecahedronGeometry(r, 1),
          this.assets.materials.foliagePine
        );
        sub.scale.set(1.15, 0.55, 1.15);
        sub.position.set(ox, oy, oz);
        sub.castShadow = true;
        crownGroup.add(sub);
      }
    } else {
      // Coastal olive / holm oak
      const trunk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.14, 0.22, 2.3, 8),
        this.assets.materials.treeBark
      );
      trunk.position.y = 1.15;
      trunk.castShadow = true;
      g.add(trunk);

      crownGroup.position.y = 2.1;
      for (const [ox, oy, oz, r] of [
        [0, 0.9, 0, 1.55],
        [-0.85, 0.65, 0.45, 1.15],
        [0.85, 0.7, -0.4, 1.2],
        [0.2, 0.6, 0.85, 1.1],
      ]) {
        const puff = new THREE.Mesh(
          new THREE.DodecahedronGeometry(r, 1),
          this.assets.materials.foliageOlive
        );
        puff.scale.set(1.08, 0.78, 1.08);
        puff.position.set(ox, oy, oz);
        puff.castShadow = true;
        puff.receiveShadow = true;
        crownGroup.add(puff);
      }
    }

    g.add(crownGroup);
    this.visualGroup.add(g);

    this.swayingTrees.push({
      crown: crownGroup,
      phase,
      ampScale: kind === 'cypress' ? 1.2 : 0.85,
    });

    // Trunk / planter collision
    const colW = inPlanter ? 1.35 * scale : 0.55 * scale;
    this.addBoxCollider(x, y + 1.4, z, colW, 2.8, colW);
  }

  private buildWorldBoundaryColliders(): void {
    // 1. Shoreline Water Depth Barrier at z = WATERLINE_Z - 0.6 (y ≈ +0.06m ankle-shallow surf)
    // Guarantees the player can walk right down to the foaming shoreline without EVER walking underwater!
    // Split around the Wooden Pier (which passes cleanly overhead at y = 2.60m, while beneath the pier we still block deep water!)
    this.addBoxCollider(0, 0.55, WATERLINE_Z - 0.4, 210, 2.1, 0.6);

    // 2. Outer North, West, and East World Perimeter Walls (tucked naturally along headland ridges & upland park border)
    this.addBoxCollider(0, 8.0, -107.0, 216, 12.0, 1.5); // North upland boundary
    this.addBoxCollider(-96.0, 8.0, -24.0, 2.0, 14.0, 174.0); // West cliff boundary
    this.addBoxCollider(96.0, 8.0, -24.0, 2.0, 14.0, 174.0); // East cliff boundary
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
