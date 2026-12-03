import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { AssetManager } from '../assets/AssetManager';
import { getTownProfileY } from './TerrainElevation';
import { createStaticInstancedMesh, normalizeForMerge } from './StaticBatcher';

export interface TrafficPhaseDebug {
  cycleTime: number;
  phase: 'ns-green' | 'ns-amber' | 'all-red-1' | 'ew-green' | 'ew-amber' | 'all-red-2';
  nsVehicle: 'green' | 'amber' | 'red';
  ewVehicle: 'green' | 'amber' | 'red';
  nsPed: 'walk' | 'walk-flash' | 'dont-walk';
  ewPed: 'walk' | 'walk-flash' | 'dont-walk';
  nsPedGreenLit: boolean;
  ewPedGreenLit: boolean;
}

export interface CrosswalkAudioQuery {
  dist: number;
  poleX: number;
  poleZ: number;
  walkActive: boolean;
}

interface IntersectionSpec {
  cx: number;
  cz: number;
  nsHalfW: number;
  ewHalfW: number;
}

// Synchronized real-life 33.0s interlocked cycle:
// 0..12s NS Green (9..12s NS Ped flashes) | 12..15s NS Amber | 15..16.5s All-Red
// 16.5..28.5s EW Green (25.5..28.5s EW Ped flashes) | 28.5..31.5s EW Amber | 31.5..33s All-Red
const CYCLE_DURATION = 33.0;

export class TrafficSignalSystem {
  public readonly polePositions: Array<{ x: number; y: number; z: number }> = [];

  private cycleTime = 2.0; // Start cleanly inside NS Green so player immediately sees vibrant Green + Red signals!

  // Shared PBR lens materials (instantaneous zero-GC emissive state switching across all 3 intersections!)
  private readonly nsRedMat: THREE.MeshStandardMaterial;
  private readonly nsAmberMat: THREE.MeshStandardMaterial;
  private readonly nsGreenMat: THREE.MeshStandardMaterial;
  private readonly ewRedMat: THREE.MeshStandardMaterial;
  private readonly ewAmberMat: THREE.MeshStandardMaterial;
  private readonly ewGreenMat: THREE.MeshStandardMaterial;

  // Shared Pedestrian Red Standing Man & Green Walking Man materials
  private readonly nsPedRedMat: THREE.MeshStandardMaterial;
  private readonly nsPedGreenMat: THREE.MeshStandardMaterial;
  private readonly ewPedRedMat: THREE.MeshStandardMaterial;
  private readonly ewPedGreenMat: THREE.MeshStandardMaterial;

  // Lightweight subtle colored ground-reflection / lens glow decals (zero PointLight spam!)
  private nsRedGlowInst!: THREE.InstancedMesh;
  private nsGreenGlowInst!: THREE.InstancedMesh;
  private ewRedGlowInst!: THREE.InstancedMesh;
  private ewGreenGlowInst!: THREE.InstancedMesh;

  private lastState: TrafficPhaseDebug = {
    cycleTime: 2.0,
    phase: 'ns-green',
    nsVehicle: 'green',
    ewVehicle: 'red',
    nsPed: 'walk',
    ewPed: 'dont-walk',
    nsPedGreenLit: true,
    ewPedGreenLit: false,
  };

  private readonly tmpQuery: CrosswalkAudioQuery = {
    dist: 999,
    poleX: 0,
    poleZ: 0,
    walkActive: false,
  };

  constructor(
    visualGroup: THREE.Group,
    collisionGroup: THREE.Group,
    colliderMat: THREE.Material,
    unitBox: THREE.BoxGeometry,
    assets: AssetManager
  ) {
    const pedRedTex = this.createPedestrianManTexture('red-stand');
    const pedGreenTex = this.createPedestrianManTexture('green-walk');
    const lensTex = this.createTrafficLensTexture();

    const makeLensMat = (darkHex: number, emissiveHex: number) =>
      new THREE.MeshStandardMaterial({
        color: darkHex,
        map: lensTex,
        emissive: emissiveHex,
        emissiveMap: lensTex,
        emissiveIntensity: 0.0,
        roughness: 0.18,
        metalness: 0.25,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });

    this.nsRedMat = makeLensMat(0x2d0c0c, 0xff2b24);
    this.nsAmberMat = makeLensMat(0x2e2108, 0xffb31a);
    this.nsGreenMat = makeLensMat(0x092919, 0x1ae874);
    this.ewRedMat = makeLensMat(0x2d0c0c, 0xff2b24);
    this.ewAmberMat = makeLensMat(0x2e2108, 0xffb31a);
    this.ewGreenMat = makeLensMat(0x092919, 0x1ae874);

    const makePedMat = (tex: THREE.CanvasTexture, darkHex: number, emissiveHex: number) =>
      new THREE.MeshStandardMaterial({
        color: darkHex,
        map: tex,
        emissive: emissiveHex,
        emissiveMap: tex,
        emissiveIntensity: 0.0,
        roughness: 0.24,
        metalness: 0.15,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });

    this.nsPedRedMat = makePedMat(pedRedTex, 0x220808, 0xff2c24);
    this.nsPedGreenMat = makePedMat(pedGreenTex, 0x072414, 0x18f078);
    this.ewPedRedMat = makePedMat(pedRedTex, 0x220808, 0xff2c24);
    this.ewPedGreenMat = makePedMat(pedGreenTex, 0x072414, 0x18f078);

    const intersections: IntersectionSpec[] = [
      { cx: 0, cz: -15.0, nsHalfW: 4.5, ewHalfW: 5.0 },
      { cx: -52, cz: -15.0, nsHalfW: 3.7, ewHalfW: 5.0 },
      { cx: 52, cz: -15.0, nsHalfW: 3.7, ewHalfW: 5.0 },
    ];

    this.buildAllIntersections(intersections, visualGroup, collisionGroup, colliderMat, unitBox, assets);
    this.applySignalMaterials(0);
  }

  public update(dt: number, nightFactor: number): void {
    this.cycleTime = (this.cycleTime + dt) % CYCLE_DURATION;
    this.applySignalMaterials(nightFactor);
  }

  public setCycleTimeForTest(sec: number, nightFactor = 0): void {
    this.cycleTime = ((sec % CYCLE_DURATION) + CYCLE_DURATION) % CYCLE_DURATION;
    this.applySignalMaterials(nightFactor);
  }

  public getDebugState(): TrafficPhaseDebug {
    return { ...this.lastState };
  }

  /**
   * Zero-GC spatial query for localized crosswalk acoustic tick/pulse (strictly <= 10m).
   */
  public queryNearestCrosswalkPole(px: number, pz: number): CrosswalkAudioQuery {
    let bestDistSq = 999999;
    let bestX = 0;
    let bestZ = 0;
    for (let i = 0; i < this.polePositions.length; i++) {
      const p = this.polePositions[i];
      const dx = p.x - px;
      const dz = p.z - pz;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestX = p.x;
        bestZ = p.z;
      }
    }
    this.tmpQuery.dist = Math.sqrt(bestDistSq);
    this.tmpQuery.poleX = bestX;
    this.tmpQuery.poleZ = bestZ;
    this.tmpQuery.walkActive =
      this.lastState.nsPed === 'walk' ||
      this.lastState.nsPed === 'walk-flash' ||
      this.lastState.ewPed === 'walk' ||
      this.lastState.ewPed === 'walk-flash';
    return this.tmpQuery;
  }

  private applySignalMaterials(nightFactor: number): void {
    const t = this.cycleTime;
    let phase: TrafficPhaseDebug['phase'];
    let nsVehicle: TrafficPhaseDebug['nsVehicle'];
    let ewVehicle: TrafficPhaseDebug['ewVehicle'];
    let nsPed: TrafficPhaseDebug['nsPed'];
    let ewPed: TrafficPhaseDebug['ewPed'];

    if (t < 12.0) {
      phase = 'ns-green';
      nsVehicle = 'green';
      ewVehicle = 'red';
      nsPed = t < 9.0 ? 'walk' : 'walk-flash';
      ewPed = 'dont-walk';
    } else if (t < 15.0) {
      phase = 'ns-amber';
      nsVehicle = 'amber';
      ewVehicle = 'red';
      nsPed = 'dont-walk';
      ewPed = 'dont-walk';
    } else if (t < 16.5) {
      phase = 'all-red-1';
      nsVehicle = 'red';
      ewVehicle = 'red';
      nsPed = 'dont-walk';
      ewPed = 'dont-walk';
    } else if (t < 28.5) {
      phase = 'ew-green';
      nsVehicle = 'red';
      ewVehicle = 'green';
      nsPed = 'dont-walk';
      ewPed = t < 25.5 ? 'walk' : 'walk-flash';
    } else if (t < 31.5) {
      phase = 'ew-amber';
      nsVehicle = 'red';
      ewVehicle = 'amber';
      nsPed = 'dont-walk';
      ewPed = 'dont-walk';
    } else {
      phase = 'all-red-2';
      nsVehicle = 'red';
      ewVehicle = 'red';
      nsPed = 'dont-walk';
      ewPed = 'dont-walk';
    }

    // Crisp 2.5 Hz flashing during final 3 seconds of Green Walking Man
    const flashOn = Math.floor(t * 5.0) % 2 === 0;
    const nsPedGreenLit = nsPed === 'walk' || (nsPed === 'walk-flash' && flashOn);
    const ewPedGreenLit = ewPed === 'walk' || (ewPed === 'walk-flash' && flashOn);
    const nsPedRedLit = nsPed === 'dont-walk';
    const ewPedRedLit = ewPed === 'dont-walk';

    // Crisp daytime visibility + rich night emissive glow
    const vehGlow = 3.4 + nightFactor * 2.2;
    const pedGlow = 3.2 + nightFactor * 2.0;

    this.setLensLit(this.nsRedMat, nsVehicle === 'red', 0xff3b30, 0x260909, vehGlow);
    this.setLensLit(this.nsAmberMat, nsVehicle === 'amber', 0xffbb22, 0x281c07, vehGlow);
    this.setLensLit(this.nsGreenMat, nsVehicle === 'green', 0x20f27c, 0x072414, vehGlow);

    this.setLensLit(this.ewRedMat, ewVehicle === 'red', 0xff3b30, 0x260909, vehGlow);
    this.setLensLit(this.ewAmberMat, ewVehicle === 'amber', 0xffbb22, 0x281c07, vehGlow);
    this.setLensLit(this.ewGreenMat, ewVehicle === 'green', 0x20f27c, 0x072414, vehGlow);

    this.setLensLit(this.nsPedRedMat, nsPedRedLit, 0xff3b30, 0x1a0707, pedGlow);
    this.setLensLit(this.nsPedGreenMat, nsPedGreenLit, 0x22f582, 0x061c10, pedGlow);

    this.setLensLit(this.ewPedRedMat, ewPedRedLit, 0xff3b30, 0x1a0707, pedGlow);
    this.setLensLit(this.ewPedGreenMat, ewPedGreenLit, 0x22f582, 0x061c10, pedGlow);

    // Subtle colored ground reflections at dusk/night (zero PointLight cost!)
    const showNightGlow = nightFactor > 0.15;
    if (this.nsRedGlowInst) this.nsRedGlowInst.visible = showNightGlow && nsVehicle === 'red';
    if (this.nsGreenGlowInst) this.nsGreenGlowInst.visible = showNightGlow && nsVehicle === 'green';
    if (this.ewRedGlowInst) this.ewRedGlowInst.visible = showNightGlow && ewVehicle === 'red';
    if (this.ewGreenGlowInst) this.ewGreenGlowInst.visible = showNightGlow && ewVehicle === 'green';

    this.lastState.cycleTime = Number(t.toFixed(2));
    this.lastState.phase = phase;
    this.lastState.nsVehicle = nsVehicle;
    this.lastState.ewVehicle = ewVehicle;
    this.lastState.nsPed = nsPed;
    this.lastState.ewPed = ewPed;
    this.lastState.nsPedGreenLit = nsPedGreenLit;
    this.lastState.ewPedGreenLit = ewPedGreenLit;
  }

  private setLensLit(
    mat: THREE.MeshStandardMaterial,
    lit: boolean,
    litColorHex: number,
    darkColorHex: number,
    intensity: number
  ): void {
    mat.color.setHex(lit ? litColorHex : darkColorHex);
    mat.emissiveIntensity = lit ? intensity : 0.0;
  }

  private buildAllIntersections(
    intersections: IntersectionSpec[],
    visualGroup: THREE.Group,
    collisionGroup: THREE.Group,
    colliderMat: THREE.Material,
    unitBox: THREE.BoxGeometry,
    assets: AssetManager
  ): void {
    // 1. Build reusable dark-metallic hardware templates (pole + mast arm + housings + visors)
    const poleArmGeo = this.createPoleAndMastArmTemplate();
    const vehicleHeadGeo = this.createVehicleHeadHousingTemplate();
    const pedBoxGeo = this.createPedestrianBoxHousingTemplate();
    const pushBtnGeo = this.createPushButtonTemplate();

    const lensDiskGeo = new THREE.CircleGeometry(0.115, 16);
    const pedPanelGeo = new THREE.PlaneGeometry(0.24, 0.24);
    const groundGlowGeo = new THREE.PlaneGeometry(4.2, 4.2);
    groundGlowGeo.rotateX(-Math.PI * 0.5);

    const poleMatrices: THREE.Matrix4[] = [];
    const vehHeadMatrices: THREE.Matrix4[] = [];
    const pedBoxMatrices: THREE.Matrix4[] = [];
    const pushBtnMatrices: THREE.Matrix4[] = [];

    const nsRedM: THREE.Matrix4[] = [];
    const nsAmberM: THREE.Matrix4[] = [];
    const nsGreenM: THREE.Matrix4[] = [];
    const ewRedM: THREE.Matrix4[] = [];
    const ewAmberM: THREE.Matrix4[] = [];
    const ewGreenM: THREE.Matrix4[] = [];

    const nsPedRedM: THREE.Matrix4[] = [];
    const nsPedGreenM: THREE.Matrix4[] = [];
    const ewPedRedM: THREE.Matrix4[] = [];
    const ewPedGreenM: THREE.Matrix4[] = [];

    const nsGlowM: THREE.Matrix4[] = [];
    const ewGlowM: THREE.Matrix4[] = [];

    const makeTransform = (x: number, y: number, z: number, rotY: number) =>
      new THREE.Matrix4()
        .makeTranslation(x, y, z)
        .multiply(new THREE.Matrix4().makeRotationY(rotY));

    const addVehicleHead = (
      x: number,
      y: number,
      z: number,
      faceRotY: number,
      axis: 'ns' | 'ew'
    ) => {
      const headMat = makeTransform(x, y, z, faceRotY);
      vehHeadMatrices.push(headMat);

      // Local lens positions proud of housing front face (z = +0.135) inside cylindrical visors
      const redLocal = new THREE.Matrix4().makeTranslation(0, 0.30, 0.138);
      const amberLocal = new THREE.Matrix4().makeTranslation(0, 0.0, 0.138);
      const greenLocal = new THREE.Matrix4().makeTranslation(0, -0.30, 0.138);

      const rW = new THREE.Matrix4().multiplyMatrices(headMat, redLocal);
      const aW = new THREE.Matrix4().multiplyMatrices(headMat, amberLocal);
      const gW = new THREE.Matrix4().multiplyMatrices(headMat, greenLocal);

      if (axis === 'ns') {
        nsRedM.push(rW);
        nsAmberM.push(aW);
        nsGreenM.push(gW);
      } else {
        ewRedM.push(rW);
        ewAmberM.push(aW);
        ewGreenM.push(gW);
      }
    };

    const addPedBox = (
      x: number,
      y: number,
      z: number,
      faceRotY: number,
      axis: 'ns' | 'ew'
    ) => {
      const boxMat = makeTransform(x, y, z, faceRotY);
      pedBoxMatrices.push(boxMat);

      // Dual-panel illuminated display: Red Standing Man (top) & Green Walking Man (bottom)
      const topLocal = new THREE.Matrix4().makeTranslation(0, 0.155, 0.128);
      const botLocal = new THREE.Matrix4().makeTranslation(0, -0.155, 0.128);

      const topW = new THREE.Matrix4().multiplyMatrices(boxMat, topLocal);
      const botW = new THREE.Matrix4().multiplyMatrices(boxMat, botLocal);

      if (axis === 'ns') {
        nsPedRedM.push(topW);
        nsPedGreenM.push(botW);
      } else {
        ewPedRedM.push(topW);
        ewPedGreenM.push(botW);
      }
    };

    // Each corner mounts 1 cantilevered mast arm over its approach lane + 2 vehicle heads + 2 pedestrian boxes!
    const corners: Array<{
      sx: number;
      sz: number;
      armRotY: number; // local +X of poleArmGeo extends along mast arm
      vehFaceRotY: number; // faces approaching drivers
      vehAxis: 'ns' | 'ew';
      armDirX: number;
      armDirZ: number;
    }> = [
      // NE corner (+1, -1): controls Northbound NS traffic (faces +Z South), arm extends West (-X)
      { sx: 1, sz: -1, armRotY: Math.PI, vehFaceRotY: 0, vehAxis: 'ns', armDirX: -1, armDirZ: 0 },
      // SW corner (-1, +1): controls Southbound NS traffic (faces -Z North), arm extends East (+X)
      { sx: -1, sz: 1, armRotY: 0, vehFaceRotY: Math.PI, vehAxis: 'ns', armDirX: 1, armDirZ: 0 },
      // SE corner (+1, +1): controls Eastbound EW traffic (faces -X West), arm extends North (-Z)
      {
        sx: 1,
        sz: 1,
        armRotY: Math.PI * 0.5,
        vehFaceRotY: -Math.PI * 0.5,
        vehAxis: 'ew',
        armDirX: 0,
        armDirZ: -1,
      },
      // NW corner (-1, -1): controls Westbound EW traffic (faces +X East), arm extends South (+Z)
      {
        sx: -1,
        sz: -1,
        armRotY: -Math.PI * 0.5,
        vehFaceRotY: Math.PI * 0.5,
        vehAxis: 'ew',
        armDirX: 0,
        armDirZ: 1,
      },
    ];

    for (const inter of intersections) {
      for (const c of corners) {
        const px = inter.cx + c.sx * (inter.nsHalfW + 1.15);
        const pz = inter.cz + c.sz * (inter.ewHalfW + 1.15);
        const py = getTownProfileY(pz) + 0.15;

        this.polePositions.push({ x: px, y: py, z: pz });

        // Pole + cantilevered overhead mast arm
        poleMatrices.push(makeTransform(px, py, pz, c.armRotY));

        // Pole collider
        const col = new THREE.Mesh(unitBox, colliderMat);
        col.scale.set(0.42, 5.2, 0.42);
        col.position.set(px, py + 2.6, pz);
        collisionGroup.add(col);

        // Overhead vehicle 3-aspect signal head hanging from mast arm (at 3.4m reach, y = +5.05m)
        const ox = px + c.armDirX * 3.45;
        const oz = pz + c.armDirZ * 3.45;
        addVehicleHead(ox, py + 5.02, oz, c.vehFaceRotY, c.vehAxis);

        // Secondary pole-mounted vehicle 3-aspect head (at y = +3.35m)
        const fwdX = Math.sin(c.vehFaceRotY);
        const fwdZ = Math.cos(c.vehFaceRotY);
        addVehicleHead(px + fwdX * 0.22, py + 3.35, pz + fwdZ * 0.22, c.vehFaceRotY, c.vehAxis);

        // Pedestrian crossing signal box 1: facing across EW street (North-South crosswalk -> synced with 'ns' Green!)
        const pedNsYaw = c.sz < 0 ? 0 : Math.PI; // North corners face South (+Z), South corners face North (-Z)
        addPedBox(px, py + 2.22, pz - c.sz * 0.24, pedNsYaw, 'ns');

        // Pedestrian crossing signal box 2: facing across NS street (East-West crosswalk -> synced with 'ew' Green!)
        const pedEwYaw = c.sx < 0 ? Math.PI * 0.5 : -Math.PI * 0.5; // West corners face East (+X), East corners face West (-X)
        addPedBox(px - c.sx * 0.24, py + 2.22, pz, pedEwYaw, 'ew');

        // Small realistic pedestrian push-button box mounted on pole at chest/hand height (1.15m)
        pushBtnMatrices.push(makeTransform(px - c.sx * 0.18, py + 1.15, pz, pedEwYaw));

        // Subtle colored ground reflection under pole at night
        const glowM = new THREE.Matrix4().makeTranslation(px + c.armDirX * 0.8, py + 0.036, pz + c.armDirZ * 0.8);
        if (c.vehAxis === 'ns') nsGlowM.push(glowM);
        else ewGlowM.push(glowM);
      }
    }

    // Add instanced static hardware (just 4 InstancedMeshes total across ALL 3 town intersections!)
    const pushBtnMat = new THREE.MeshStandardMaterial({
      color: 0xd9a834,
      roughness: 0.42,
      metalness: 0.35,
    });
    visualGroup.add(createStaticInstancedMesh(poleArmGeo, assets.materials.darkMetal, poleMatrices, true, true));
    visualGroup.add(createStaticInstancedMesh(vehicleHeadGeo, assets.materials.darkMetal, vehHeadMatrices, false, true));
    visualGroup.add(createStaticInstancedMesh(pedBoxGeo, assets.materials.darkMetal, pedBoxMatrices, false, true));
    visualGroup.add(createStaticInstancedMesh(pushBtnGeo, pushBtnMat, pushBtnMatrices, false, true));

    // Add shared-material instanced vehicle lenses (6 tiny InstancedMeshes)
    visualGroup.add(createStaticInstancedMesh(lensDiskGeo, this.nsRedMat, nsRedM, false, false));
    visualGroup.add(createStaticInstancedMesh(lensDiskGeo, this.nsAmberMat, nsAmberM, false, false));
    visualGroup.add(createStaticInstancedMesh(lensDiskGeo, this.nsGreenMat, nsGreenM, false, false));
    visualGroup.add(createStaticInstancedMesh(lensDiskGeo, this.ewRedMat, ewRedM, false, false));
    visualGroup.add(createStaticInstancedMesh(lensDiskGeo, this.ewAmberMat, ewAmberM, false, false));
    visualGroup.add(createStaticInstancedMesh(lensDiskGeo, this.ewGreenMat, ewGreenM, false, false));

    // Add shared-material instanced pedestrian Red Standing Man & Green Walking Man panels (4 tiny InstancedMeshes)
    visualGroup.add(createStaticInstancedMesh(pedPanelGeo, this.nsPedRedMat, nsPedRedM, false, false));
    visualGroup.add(createStaticInstancedMesh(pedPanelGeo, this.nsPedGreenMat, nsPedGreenM, false, false));
    visualGroup.add(createStaticInstancedMesh(pedPanelGeo, this.ewPedRedMat, ewPedRedM, false, false));
    visualGroup.add(createStaticInstancedMesh(pedPanelGeo, this.ewPedGreenMat, ewPedGreenM, false, false));

    // Subtle colored ground glow pools at night (zero PointLight spam!)
    const makeGlowPoolMat = (hex: number) =>
      new THREE.MeshBasicMaterial({
        map: assets.lampPoolMaterial.map,
        color: hex,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });

    this.nsRedGlowInst = createStaticInstancedMesh(groundGlowGeo, makeGlowPoolMat(0xff382e), nsGlowM, false, false);
    this.nsGreenGlowInst = createStaticInstancedMesh(groundGlowGeo, makeGlowPoolMat(0x1ee878), nsGlowM, false, false);
    this.ewRedGlowInst = createStaticInstancedMesh(groundGlowGeo, makeGlowPoolMat(0xff382e), ewGlowM, false, false);
    this.ewGreenGlowInst = createStaticInstancedMesh(groundGlowGeo, makeGlowPoolMat(0x1ee878), ewGlowM, false, false);

    visualGroup.add(this.nsRedGlowInst, this.nsGreenGlowInst, this.ewRedGlowInst, this.ewGreenGlowInst);
  }

  private createPoleAndMastArmTemplate(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const addPart = (g: THREE.BufferGeometry) => {
      parts.push(normalizeForMerge(g));
      g.dispose();
    };

    // Fluted base collar
    const base = new THREE.CylinderGeometry(0.18, 0.24, 0.45, 10);
    base.translate(0, 0.225, 0);
    addPart(base);

    // Tall tapered vertical mast pole (5.55m)
    const pole = new THREE.CylinderGeometry(0.09, 0.135, 5.55, 10);
    pole.translate(0, 0.45 + 2.775, 0);
    addPart(pole);

    // Top finial cap
    const cap = new THREE.SphereGeometry(0.105, 8, 6);
    cap.translate(0, 6.02, 0);
    addPart(cap);

    // Cantilevered overhead mast arm extending along local +X (4.4m)
    const arm = new THREE.CylinderGeometry(0.055, 0.085, 4.4, 8);
    arm.rotateZ(-Math.PI * 0.5);
    arm.translate(2.2, 5.58, 0);
    addPart(arm);

    // Gusset brace bracket connecting pole to mast arm
    const brace = new THREE.BoxGeometry(0.85, 0.08, 0.1);
    brace.rotateZ(0.45);
    brace.translate(0.42, 5.34, 0);
    addPart(brace);

    // Vertical drop hanger connecting arm to overhead 3-aspect head at x = 3.45
    const hanger = new THREE.CylinderGeometry(0.032, 0.032, 0.34, 6);
    hanger.translate(3.45, 5.42, 0);
    addPart(hanger);

    const merged = mergeGeometries(parts, false)!;
    parts.forEach((p) => p.dispose());
    return merged;
  }

  private createVehicleHeadHousingTemplate(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const addPart = (g: THREE.BufferGeometry) => {
      parts.push(normalizeForMerge(g));
      g.dispose();
    };

    // Main 3-aspect black housing body (front face at z = +0.11)
    const body = new THREE.BoxGeometry(0.36, 1.02, 0.22);
    addPart(body);

    // Backplate subtle bezel border for authentic street silhouette
    const backplate = new THREE.BoxGeometry(0.44, 1.1, 0.03);
    backplate.translate(0, 0, -0.09);
    addPart(backplate);

    // 3 sculpted half-cylinder sun visors/hoods over Red, Amber, Green lenses
    for (const ly of [0.30, 0.0, -0.30]) {
      const visor = new THREE.CylinderGeometry(0.138, 0.138, 0.18, 12, 1, true, -Math.PI * 0.55, Math.PI * 1.1);
      visor.rotateX(Math.PI * 0.5);
      visor.translate(0, ly, 0.19);
      addPart(visor);
    }

    const merged = mergeGeometries(parts, false)!;
    parts.forEach((p) => p.dispose());
    return merged;
  }

  private createPedestrianBoxHousingTemplate(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const addPart = (g: THREE.BufferGeometry) => {
      parts.push(normalizeForMerge(g));
      g.dispose();
    };

    // Dual-aspect pedestrian signal cabinet (front face at z = +0.105)
    const body = new THREE.BoxGeometry(0.34, 0.66, 0.21);
    addPart(body);

    // Top & mid glare visors above Red Standing Man and Green Walking Man panels
    for (const py of [0.285, -0.025]) {
      const visorTop = new THREE.BoxGeometry(0.32, 0.025, 0.14);
      visorTop.translate(0, py, 0.16);
      addPart(visorTop);
    }
    // Side glare cheeks
    for (const sx of [-0.155, 0.155]) {
      const cheek = new THREE.BoxGeometry(0.022, 0.62, 0.11);
      cheek.translate(sx, 0, 0.145);
      addPart(cheek);
    }

    const merged = mergeGeometries(parts, false)!;
    parts.forEach((p) => p.dispose());
    return merged;
  }

  private createPushButtonTemplate(): THREE.BufferGeometry {
    const parts: THREE.BufferGeometry[] = [];
    const box = new THREE.BoxGeometry(0.11, 0.19, 0.08);
    parts.push(normalizeForMerge(box));
    box.dispose();

    const btn = new THREE.CylinderGeometry(0.026, 0.026, 0.03, 10);
    btn.rotateX(Math.PI * 0.5);
    btn.translate(0, -0.03, 0.05);
    parts.push(normalizeForMerge(btn));
    btn.dispose();

    const merged = mergeGeometries(parts, false)!;
    parts.forEach((p) => p.dispose());
    return merged;
  }

  private createTrafficLensTexture(): THREE.CanvasTexture {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#0a0a0a';
    ctx.fillRect(0, 0, size, size);

    const grad = ctx.createRadialGradient(size * 0.5, size * 0.5, 6, size * 0.5, size * 0.5, size * 0.48);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.65, '#e8e8e8');
    grad.addColorStop(0.92, '#787878');
    grad.addColorStop(1, '#1a1a1a');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(size * 0.5, size * 0.5, size * 0.47, 0, Math.PI * 2);
    ctx.fill();

    // Subtle LED pixel grid dots for authentic modern signal texture
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    for (let y = 8; y < size; y += 10) {
      for (let x = 8; x < size; x += 10) {
        ctx.fillRect(x, y, 2, 2);
      }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  /**
   * Generates crisp, unmistakable high-contrast pedestrian crossing display textures:
   * - 'red-stand': Red Standing Man silhouette
   * - 'green-walk': Green Walking Man striding silhouette
   */
  private createPedestrianManTexture(kind: 'red-stand' | 'green-walk'): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    // Deep matte black signal screen background
    ctx.fillStyle = '#07090b';
    ctx.fillRect(0, 0, size, size);

    // Subtle dark recessed bezel outline
    ctx.strokeStyle = '#1b2026';
    ctx.lineWidth = 8;
    ctx.strokeRect(8, 8, size - 16, size - 16);

    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#ffffff';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (kind === 'red-stand') {
      // Crisp Standing Human Silhouette (facing forward, straight posture, arms close to sides)
      // Head
      ctx.beginPath();
      ctx.arc(128, 52, 21, 0, Math.PI * 2);
      ctx.fill();

      // Torso (rounded shoulders & straight waist)
      ctx.beginPath();
      ctx.roundRect(96, 80, 64, 72, 16);
      ctx.fill();

      // Arms straight down at sides
      ctx.lineWidth = 17;
      ctx.beginPath();
      ctx.moveTo(88, 92);
      ctx.lineTo(84, 152);
      ctx.moveTo(168, 92);
      ctx.lineTo(172, 152);
      ctx.stroke();

      // Straight standing legs together
      ctx.lineWidth = 22;
      ctx.beginPath();
      ctx.moveTo(114, 148);
      ctx.lineTo(114, 224);
      ctx.moveTo(142, 148);
      ctx.lineTo(142, 224);
      ctx.stroke();
    } else {
      // Crisp Striding / Walking Human Silhouette (facing right, dynamic forward stride!)
      // Head
      ctx.beginPath();
      ctx.arc(138, 50, 20, 0, Math.PI * 2);
      ctx.fill();

      // Slightly leaning torso
      ctx.lineWidth = 34;
      ctx.beginPath();
      ctx.moveTo(132, 86);
      ctx.lineTo(122, 144);
      ctx.stroke();

      // Forward-swinging front arm (bent slightly upward)
      ctx.lineWidth = 17;
      ctx.beginPath();
      ctx.moveTo(134, 92);
      ctx.lineTo(162, 114);
      ctx.lineTo(182, 108);
      ctx.stroke();

      // Rear-swinging back arm
      ctx.beginPath();
      ctx.moveTo(124, 94);
      ctx.lineTo(94, 118);
      ctx.lineTo(82, 142);
      ctx.stroke();

      // Forward striding leg
      ctx.lineWidth = 21;
      ctx.beginPath();
      ctx.moveTo(126, 146);
      ctx.lineTo(154, 184);
      ctx.lineTo(166, 224);
      ctx.stroke();

      // Rear pushing-off leg
      ctx.beginPath();
      ctx.moveTo(118, 146);
      ctx.lineTo(98, 188);
      ctx.lineTo(78, 222);
      ctx.stroke();
    }

    // Subtle LED dot-matrix texture overlay for authentic outdoor street signal look
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    for (let y = 0; y < size; y += 8) {
      ctx.fillRect(0, y, size, 2);
    }
    for (let x = 0; x < size; x += 8) {
      ctx.fillRect(x, 0, 2, size);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }
}
