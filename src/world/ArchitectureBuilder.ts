import * as THREE from 'three';
import type { InteractiveSeat } from '../types';
import { AssetManager } from '../assets/AssetManager';
import { getTerrainHeight, getTownProfileY } from './TerrainElevation';

export interface HouseConfig {
  x: number;
  z: number;
  width: number;
  depth: number;
  wallHeight: number;
  facingAngle: number; // 0 = faces +Z (South), Math.PI = faces -Z (North)
  wallMaterial: THREE.MeshStandardMaterial;
  accentBrick?: boolean;
  roofMaterial: THREE.MeshStandardMaterial;
  hasUpperBalcony?: boolean;
  lotWidth: number;
  lotDepth: number;
  hasDriveway?: boolean;
  fenceStyle: 'picket' | 'stone' | 'hedge';
  windowStyleIndex: number;
}

export interface TownBuildingConfig {
  x: number;
  z: number;
  width: number;
  depth: number;
  floors: number;
  facingAngle: number; // 0 = +Z, Math.PI = -Z, Math.PI/2 = +X, -Math.PI/2 = -X
  wallMaterial: THREE.MeshStandardMaterial;
  roofMaterial: THREE.MeshStandardMaterial;
  roofStyle: 'flat-cornice' | 'pitched-tile';
  awningColor: number;
  hasBalconies: boolean;
  hasOutdoorPatio?: boolean;
  windowStyleIndex: number;
}

export class ArchitectureBuilder {
  private readonly assets: AssetManager;
  private readonly visualRoot: THREE.Group;
  private readonly collisionRoot: THREE.Group;
  private readonly colliderMat = new THREE.MeshBasicMaterial({ visible: false });

  // Reusable unit geometries for crisp architectural detailing
  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly unitCyl = new THREE.CylinderGeometry(1, 1, 1, 12);

  // Patio table anchor points where loaded GLB props (flowers, coffee mugs) will be placed
  public readonly patioTableTops: THREE.Vector3[] = [];
  // Interactive cafe patio chairs registered for Sit & Rest interaction
  public readonly patioSeats: InteractiveSeat[] = [];

  constructor(assets: AssetManager, visualRoot: THREE.Group, collisionRoot: THREE.Group) {
    this.assets = assets;
    this.visualRoot = visualRoot;
    this.collisionRoot = collisionRoot;
  }

  public buildResidentialHouse(cfg: HouseConfig): void {
    const baseY = getTownProfileY(cfg.z);
    const group = new THREE.Group();
    group.position.set(cfg.x, baseY, cfg.z);
    group.rotation.y = cfg.facingAngle;
    this.visualRoot.add(group);

    const colGroup = new THREE.Group();
    colGroup.position.copy(group.position);
    colGroup.rotation.copy(group.rotation);
    this.collisionRoot.add(colGroup);

    const { width: w, depth: d, wallHeight: h } = cfg;
    const plinthH = 0.36;

    // 1. Stone/concrete foundation plinth
    const plinth = this.makeMesh(
      new THREE.BoxGeometry(w + 0.24, plinthH, d + 0.24),
      this.assets.materials.seawallStone,
      0,
      plinthH * 0.5,
      0
    );
    group.add(plinth);

    // 2. Lower & upper story walls (optional brick wainscoting on ground floor)
    if (cfg.accentBrick) {
      const lowerH = h * 0.46;
      const upperH = h - lowerH;
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w, lowerH, d),
          this.assets.materials.brickWall,
          0,
          plinthH + lowerH * 0.5,
          0
        )
      );
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w + 0.08, 0.14, d + 0.08),
          this.assets.materials.trimWhite,
          0,
          plinthH + lowerH,
          0
        )
      );
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w, upperH, d),
          cfg.wallMaterial,
          0,
          plinthH + lowerH + upperH * 0.5,
          0
        )
      );
    } else {
      group.add(
        this.makeMesh(new THREE.BoxGeometry(w, h, d), cfg.wallMaterial, 0, plinthH + h * 0.5, 0)
      );
      // Mid-story belt trim
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w + 0.08, 0.12, d + 0.08),
          this.assets.materials.trimWhite,
          0,
          plinthH + h * 0.5,
          0
        )
      );
    }

    // Corner quoins / trim pilasters
    const cornerOffsets = [
      [-w * 0.5, -d * 0.5],
      [w * 0.5, -d * 0.5],
      [-w * 0.5, d * 0.5],
      [w * 0.5, d * 0.5],
    ];
    for (const [cx, cz] of cornerOffsets) {
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(0.22, h + 0.04, 0.22),
          this.assets.materials.trimWhite,
          cx,
          plinthH + h * 0.5,
          cz,
          false
        )
      );
    }

    // Main house collision volume
    this.addLocalCollider(colGroup, w + 0.25, plinthH + h + 1.8, d + 0.25, 0, (plinthH + h + 1.8) * 0.5, 0);

    // 3. Pitched Gable Roof with overhanging eaves & chimney
    const roofY = plinthH + h;
    const roofPeakH = 2.25;
    const overhang = 0.48;
    const roofGable = this.createPitchedRoofMesh(w + overhang * 2, d + overhang * 2, roofPeakH, cfg.roofMaterial);
    roofGable.position.set(0, roofY, 0);
    group.add(roofGable);

    // Gable triangular end walls
    const gableWallGeo = this.createGableTriangleGeometry(w, roofPeakH - 0.08, d + 0.02);
    const gableWall = new THREE.Mesh(gableWallGeo, cfg.wallMaterial);
    gableWall.position.set(0, roofY, 0);
    gableWall.castShadow = true;
    gableWall.receiveShadow = true;
    group.add(gableWall);

    // Fascia trim board under eaves
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(w + overhang * 2 + 0.06, 0.16, d + overhang * 2 + 0.06),
        this.assets.materials.trimWhite,
        0,
        roofY - 0.04,
        0,
        false
      )
    );

    // Brick chimney
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(0.75, roofPeakH + 1.1, 0.75),
        this.assets.materials.brickWall,
        w * 0.28,
        roofY + (roofPeakH + 0.4) * 0.5,
        -d * 0.18
      )
    );
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(0.9, 0.14, 0.9),
        this.assets.materials.seawallStone,
        w * 0.28,
        roofY + roofPeakH + 0.78,
        -d * 0.18,
        false
      )
    );

    // 4. Covered Front Porch + Steps + Panelled Front Door + Warm Porch Sconce
    const porchW = Math.min(w * 0.56, 4.6);
    const porchD = 2.0;
    const porchZ = d * 0.5 + porchD * 0.5;
    // Porch deck
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(porchW, plinthH, porchD),
        this.assets.materials.boardwalkWood,
        0,
        plinthH * 0.5,
        porchZ
      )
    );
    this.addLocalCollider(colGroup, porchW, plinthH, porchD, 0, plinthH * 0.5, porchZ);

    // 2 porch steps leading down to front walk
    for (let s = 0; s < 2; s++) {
      const stepH = plinthH * ((2 - s) / 3);
      const stepZ = d * 0.5 + porchD + 0.22 + s * 0.36;
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(1.8, stepH, 0.36),
          this.assets.materials.sidewalk,
          0,
          stepH * 0.5,
          stepZ,
          false
        )
      );
    }

    // Porch roof & timber columns
    const porchRoofY = plinthH + h * 0.5 + 0.15;
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(porchW + 0.3, 0.18, porchD + 0.28),
        cfg.roofMaterial,
        0,
        porchRoofY,
        porchZ
      )
    );
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(porchW + 0.36, 0.12, porchD + 0.34),
        this.assets.materials.trimWhite,
        0,
        porchRoofY - 0.1,
        porchZ,
        false
      )
    );

    const colH = porchRoofY - plinthH - 0.1;
    for (const px of [-porchW * 0.45, porchW * 0.45]) {
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(0.16, colH, 0.16),
          this.assets.materials.trimWhite,
          px,
          plinthH + colH * 0.5,
          d * 0.5 + porchD - 0.16
        )
      );
    }

    // Porch side railings
    for (const side of [-1, 1]) {
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(0.08, 0.85, porchD - 0.2),
          this.assets.materials.trimWhite,
          side * porchW * 0.46,
          plinthH + 0.42,
          porchZ,
          false
        )
      );
    }

    // Front door (true 3-sided white frame + cleanly offset wooden door leaf — zero coplanar overlap!)
    const doorW = 1.05;
    const doorH = 2.18;
    const dFrame = 0.10;
    // Top lintel
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(doorW + dFrame * 2, dFrame, 0.10),
        this.assets.materials.trimWhite,
        0,
        plinthH + doorH + dFrame * 0.5,
        d * 0.5 + 0.06,
        false
      )
    );
    // Left & right jambs
    for (const side of [-1, 1]) {
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(dFrame, doorH, 0.10),
          this.assets.materials.trimWhite,
          side * (doorW * 0.5 + dFrame * 0.5),
          plinthH + doorH * 0.5,
          d * 0.5 + 0.06,
          false
        )
      );
    }
    // Door panel cleanly proud of exterior wall (+0.04m..+0.07m)
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(doorW, doorH, 0.03),
        this.assets.materials.darkWood,
        0,
        plinthH + doorH * 0.5,
        d * 0.5 + 0.055,
        false
      )
    );
    // Warm porch wall sconce
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(0.14, 0.24, 0.14),
        this.assets.porchSconceMaterial,
        doorW * 0.82,
        plinthH + 1.72,
        d * 0.5 + 0.1,
        false
      )
    );

    // Optional upper coastal terrace balcony above porch
    if (cfg.hasUpperBalcony) {
      const balY = porchRoofY + 0.08;
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(porchW, 0.08, porchD * 0.92),
          this.assets.materials.plazaStone,
          0,
          balY,
          porchZ,
          false
        )
      );
      // Glass + brushed metal coastal balcony railing
      const glassMat = this.assets.shopWindowMaterials[0];
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(porchW - 0.1, 0.92, 0.05),
          glassMat,
          0,
          balY + 0.48,
          d * 0.5 + porchD * 0.92,
          false
        )
      );
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(porchW, 0.06, 0.08),
          this.assets.materials.brushedSteel,
          0,
          balY + 0.96,
          d * 0.5 + porchD * 0.92,
          false
        )
      );
    }

    // 5. Recessed Glass Windows on all 4 facades (ground + second floor)
    const winMat =
      this.assets.windowMaterials[cfg.windowStyleIndex % this.assets.windowMaterials.length];
    const groundWinY = plinthH + 1.45;
    const upperWinY = plinthH + h * 0.5 + 1.35;

    // Front windows flanking porch/door
    const frontSideX = w * 0.31;
    for (const wx of [-frontSideX, frontSideX]) {
      this.addRecessedWindow(group, wx, groundWinY, d * 0.5, 1.25, 1.35, 0, winMat, true);
      this.addRecessedWindow(group, wx, upperWinY, d * 0.5, 1.25, 1.3, 0, winMat, true);
    }
    this.addRecessedWindow(group, 0, upperWinY, d * 0.5, 1.35, 1.45, 0, winMat, false);

    // Back facade windows
    for (const wx of [-w * 0.28, 0, w * 0.28]) {
      this.addRecessedWindow(group, wx, groundWinY, -d * 0.5, 1.2, 1.3, Math.PI, winMat, false);
      this.addRecessedWindow(group, wx, upperWinY, -d * 0.5, 1.2, 1.25, Math.PI, winMat, false);
    }

    // Side facade windows
    for (const wz of [-d * 0.24, d * 0.24]) {
      this.addRecessedWindow(group, w * 0.5, groundWinY, wz, 1.15, 1.25, Math.PI * 0.5, winMat, false);
      this.addRecessedWindow(group, w * 0.5, upperWinY, wz, 1.15, 1.2, Math.PI * 0.5, winMat, false);
      this.addRecessedWindow(group, -w * 0.5, groundWinY, wz, 1.15, 1.25, -Math.PI * 0.5, winMat, false);
      this.addRecessedWindow(group, -w * 0.5, upperWinY, wz, 1.15, 1.2, -Math.PI * 0.5, winMat, false);
    }

    // 6. Front Walk, Concrete Driveway, Yard Fence/Hedge, and Mailbox
    const frontEdgeZ = cfg.lotDepth * 0.5;
    const walkLen = Math.max(1.2, frontEdgeZ - (d * 0.5 + porchD + 0.5));
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(1.45, 0.05, walkLen),
        this.assets.materials.sidewalk,
        0,
        0.025,
        d * 0.5 + porchD + 0.5 + walkLen * 0.5,
        false
      )
    );

    if (cfg.hasDriveway) {
      const driveX = w * 0.5 + 2.1;
      if (Math.abs(driveX) + 1.6 < cfg.lotWidth * 0.5) {
        const driveLen = cfg.lotDepth * 0.68;
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(3.1, 0.05, driveLen),
            this.assets.materials.driveway,
            driveX,
            0.025,
            frontEdgeZ - driveLen * 0.5,
            false
          )
        );
      }
    }

    // Front & side yard boundary (picket fence, low coastal stone wall, or boxwood hedge)
    this.buildYardPerimeter(group, colGroup, cfg);
  }

  public buildTownBuilding(cfg: TownBuildingConfig): void {
    const baseY = getTownProfileY(cfg.z);
    const group = new THREE.Group();
    group.position.set(cfg.x, baseY, cfg.z);
    group.rotation.y = cfg.facingAngle;
    this.visualRoot.add(group);

    const colGroup = new THREE.Group();
    colGroup.position.copy(group.position);
    colGroup.rotation.copy(group.rotation);
    this.collisionRoot.add(colGroup);

    const { width: w, depth: d, floors } = cfg;
    const groundFloorH = 4.0;
    const upperFloorH = 3.25;
    const totalH = groundFloorH + (floors - 1) * upperFloorH;
    // Deep foundation skirt so sloped avenue buildings never show air underneath
    const foundationDepth = 1.6;

    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(w + 0.2, foundationDepth + 0.45, d + 0.2),
        this.assets.materials.seawallStone,
        0,
        (0.45 - foundationDepth) * 0.5,
        0
      )
    );

    // Main building volume
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(w, totalH, d),
        cfg.wallMaterial,
        0,
        totalH * 0.5,
        0
      )
    );
    this.addLocalCollider(colGroup, w + 0.2, totalH + 2.0, d + 0.2, 0, totalH * 0.5, 0);

    // Architectural stringcourses between stories + grand roof cornice
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(w + 0.24, 0.22, d + 0.24),
        this.assets.materials.trimWhite,
        0,
        groundFloorH,
        0,
        false
      )
    );
    for (let f = 2; f < floors; f++) {
      const y = groundFloorH + (f - 1) * upperFloorH;
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w + 0.16, 0.14, d + 0.16),
          this.assets.materials.trimWhite,
          0,
          y,
          0,
          false
        )
      );
    }

    // Crown cornice + parapet or pitched tiled roof
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(w + 0.42, 0.32, d + 0.42),
        this.assets.materials.trimWhite,
        0,
        totalH + 0.12,
        0
      )
    );

    if (cfg.roofStyle === 'pitched-tile') {
      const roof = this.createPitchedRoofMesh(w + 0.55, d + 0.55, 2.0, cfg.roofMaterial);
      roof.position.set(0, totalH + 0.26, 0);
      group.add(roof);
      const gable = new THREE.Mesh(
        this.createGableTriangleGeometry(w, 1.95, d + 0.02),
        cfg.wallMaterial
      );
      gable.position.set(0, totalH + 0.26, 0);
      group.add(gable);
    } else {
      // Parapet wall + recessed flat roof (matches building wall/roof shadow bucket -> 1 merged draw call per material!)
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w + 0.12, 0.55, d + 0.12),
          cfg.wallMaterial,
          0,
          totalH + 0.52,
          0,
          true
        )
      );
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(w - 0.3, 0.12, d - 0.3),
          cfg.roofMaterial,
          0,
          totalH + 0.72,
          0,
          true
        )
      );
    }

    // Ground-floor storefront architectural detailing (recessed reflective display windows, wood/metal fascia, striped coastal awning)
    const shopWinMat =
      this.assets.shopWindowMaterials[cfg.windowStyleIndex % this.assets.shopWindowMaterials.length];
    const upperWinMat =
      this.assets.windowMaterials[cfg.windowStyleIndex % this.assets.windowMaterials.length];

    // Storefront dark metal framing band
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(w * 0.9, 0.42, 0.16),
        this.assets.materials.darkMetal,
        0,
        3.38,
        d * 0.5 + 0.05,
        false
      )
    );

    // Central recessed shop doorway + flanking large display windows (true 4-sided hollow frames, zero coplanar backing!)
    const addFramedShopGlass = (
      cx: number,
      cy: number,
      glassW: number,
      glassH: number,
      hasBottomRail: boolean
    ) => {
      const fThick = 0.09;
      const fDepth = 0.10;
      const fZ = d * 0.5 + 0.06;
      // Top frame rail
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(glassW + fThick * 2, fThick, fDepth),
          this.assets.materials.darkMetal,
          cx,
          cy + glassH * 0.5 + fThick * 0.5,
          fZ,
          false
        )
      );
      if (hasBottomRail) {
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(glassW + fThick * 2, fThick, fDepth),
            this.assets.materials.darkMetal,
            cx,
            cy - glassH * 0.5 - fThick * 0.5,
            fZ,
            false
          )
        );
      }
      // Left & right vertical mullions
      for (const s of [-1, 1]) {
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(fThick, glassH, fDepth),
            this.assets.materials.darkMetal,
            cx + s * (glassW * 0.5 + fThick * 0.5),
            cy,
            fZ,
            false
          )
        );
      }
      // Single unified glass pane cleanly offset +0.04m..+0.07m proud of building wall (zero overlap!)
      group.add(
        this.makeMesh(
          new THREE.BoxGeometry(glassW, glassH, 0.03),
          shopWinMat,
          cx,
          cy,
          d * 0.5 + 0.055,
          false
        )
      );
    };

    const doorW = 1.45;
    const doorH = 2.65;
    addFramedShopGlass(0, doorH * 0.5 + 0.15, doorW, doorH, false);

    const bayW = Math.max(1.8, (w - doorW - 1.8) * 0.44);
    for (const side of [-1, 1]) {
      const bx = side * (doorW * 0.5 + 0.45 + bayW * 0.5);
      addFramedShopGlass(bx, 1.82, bayW, 2.05, true);
    }

    // Sloped coastal fabric awning over storefront (uses shared cached material for single-draw-call batching)
    const awningMat = this.assets.getAwningMaterial(cfg.awningColor);
    const awningW = w * 0.88;
    const awningSlope = new THREE.Mesh(new THREE.BoxGeometry(awningW, 0.09, 1.45), awningMat);
    awningSlope.position.set(0, 3.12, d * 0.5 + 0.68);
    awningSlope.rotation.x = 0.32;
    awningSlope.castShadow = false;
    awningSlope.receiveShadow = true;
    group.add(awningSlope);

    // Awning front valence trim
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(awningW, 0.2, 0.06),
        this.assets.materials.trimWhite,
        0,
        2.84,
        d * 0.5 + 1.35,
        false
      )
    );

    // Upper-story windows & wrought-iron balconies
    const cols = Math.max(2, Math.floor(w / 3.1));
    const spacingX = (w - 1.8) / Math.max(1, cols - 1);
    for (let f = 1; f < floors; f++) {
      const wy = groundFloorH + (f - 1) * upperFloorH + 1.62;
      for (let c = 0; c < cols; c++) {
        const wx = cols === 1 ? 0 : -((cols - 1) * spacingX) * 0.5 + c * spacingX;
        this.addRecessedWindow(group, wx, wy, d * 0.5, 1.22, 1.65, 0, upperWinMat, true);
        this.addRecessedWindow(group, wx, wy, -d * 0.5, 1.18, 1.55, Math.PI, upperWinMat, false);

        // Add balcony on 2nd floor center/alternating bays
        if (cfg.hasBalconies && f === 1 && (c % 2 === 0 || cols <= 3)) {
          this.addJulietBalcony(group, wx, wy - 0.9, d * 0.5, 1.65, 0.72);
        }
      }

      // Side facade windows
      const sideCols = Math.max(2, Math.floor(d / 3.6));
      const sideSpace = (d - 2.0) / Math.max(1, sideCols - 1);
      for (let sc = 0; sc < sideCols; sc++) {
        const wz = -((sideCols - 1) * sideSpace) * 0.5 + sc * sideSpace;
        this.addRecessedWindow(group, w * 0.5, wy, wz, 1.15, 1.5, Math.PI * 0.5, upperWinMat, false);
        this.addRecessedWindow(group, -w * 0.5, wy, wz, 1.15, 1.5, -Math.PI * 0.5, upperWinMat, false);
      }
    }

    // Optional Café / Bistro outdoor sidewalk patio tables & umbrellas
    if (cfg.hasOutdoorPatio) {
      group.updateMatrixWorld(true);
      for (const side of [-1, 1]) {
        const tx = side * Math.min(w * 0.3, 2.8);
        const tz = d * 0.5 + 1.85;
        const tableWorld = new THREE.Vector3(tx, 0, tz).applyMatrix4(group.matrixWorld);
        const patioWorldY = Math.max(
          getTerrainHeight(tableWorld.x, tableWorld.z),
          getTownProfileY(tableWorld.z) + 0.16
        );
        const floorLocalY = patioWorldY - group.position.y;

        this.buildCafeTableSet(group, colGroup, tx, tz, floorLocalY, patioWorldY, cfg.awningColor);

        // Compute exact world-space tabletop position so GLB coffee mugs/cups sit cleanly on top
        const worldPt = new THREE.Vector3(tx, floorLocalY + 0.76, tz).applyMatrix4(group.matrixWorld);
        this.patioTableTops.push(worldPt);
      }
    }
  }

  private addRecessedWindow(
    parent: THREE.Group,
    x: number,
    y: number,
    z: number,
    winW: number,
    winH: number,
    rotY: number,
    glassMat: THREE.MeshStandardMaterial,
    withShutters: boolean
  ): void {
    const winGroup = new THREE.Group();
    winGroup.position.set(x, y, z);
    winGroup.rotation.y = rotY;

    // 4-sided proud white window frame moldings + stone sill so recessed glass is 100% clear of wall face
    const frameThick = 0.09;
    const frameDepth = 0.10;
    // Top & bottom frame bars (z: +0.01m..+0.11m)
    winGroup.add(
      this.makeMesh(
        new THREE.BoxGeometry(winW + frameThick * 2, frameThick, frameDepth),
        this.assets.materials.trimWhite,
        0,
        winH * 0.5 + frameThick * 0.5,
        0.06,
        false
      )
    );
    winGroup.add(
      this.makeMesh(
        new THREE.BoxGeometry(winW + frameThick * 2, frameThick, frameDepth),
        this.assets.materials.trimWhite,
        0,
        -winH * 0.5 - frameThick * 0.5,
        0.06,
        false
      )
    );
    // Left & right frame bars
    for (const side of [-1, 1]) {
      winGroup.add(
        this.makeMesh(
          new THREE.BoxGeometry(frameThick, winH, frameDepth),
          this.assets.materials.trimWhite,
          side * (winW * 0.5 + frameThick * 0.5),
          0,
          0.06,
          false
        )
      );
    }

    // Stone sill
    winGroup.add(
      this.makeMesh(
        new THREE.BoxGeometry(winW + 0.28, 0.09, 0.20),
        this.assets.materials.seawallStone,
        0,
        -winH * 0.5 - frameThick - 0.03,
        0.08,
        false
      )
    );

    // Single unified glass pane cleanly offset +0.04m..+0.07m outward from wall face (zero Z-fighting!)
    winGroup.add(
      this.makeMesh(
        new THREE.BoxGeometry(winW, winH, 0.03),
        glassMat,
        0,
        0,
        0.055,
        false
      )
    );

    if (withShutters) {
      const shutterW = winW * 0.28;
      for (const side of [-1, 1]) {
        winGroup.add(
          this.makeMesh(
            new THREE.BoxGeometry(shutterW, winH + 0.04, 0.04),
            this.assets.materials.darkMetal,
            side * (winW * 0.5 + frameThick + shutterW * 0.5 + 0.02),
            0,
            0.065,
            false
          )
        );
      }
    }

    parent.add(winGroup);
  }

  private addJulietBalcony(
    parent: THREE.Group,
    x: number,
    y: number,
    z: number,
    bw: number,
    bd: number
  ): void {
    // Stone slab
    parent.add(
      this.makeMesh(
        new THREE.BoxGeometry(bw, 0.12, bd),
        this.assets.materials.seawallStone,
        x,
        y,
        z + bd * 0.5,
        false
      )
    );
    // Wrought-iron top rail & pickets
    const railH = 0.92;
    parent.add(
      this.makeMesh(
        new THREE.BoxGeometry(bw, 0.05, 0.05),
        this.assets.materials.darkMetal,
        x,
        y + railH,
        z + bd - 0.04,
        false
      )
    );
    const numBars = 6;
    for (let i = 0; i <= numBars; i++) {
      const bx = x - bw * 0.46 + (i / numBars) * (bw * 0.92);
      parent.add(
        this.makeMesh(
          new THREE.BoxGeometry(0.03, railH, 0.03),
          this.assets.materials.darkMetal,
          bx,
          y + railH * 0.5,
          z + bd - 0.04,
          false
        )
      );
    }
  }

  private buildCafeTableSet(
    parent: THREE.Group,
    colGroup: THREE.Group,
    tx: number,
    tz: number,
    floorLocalY: number,
    patioWorldY: number,
    umbrellaColor: number
  ): void {
    // If the sidewalk/patio sits above or below building baseY (e.g. sloped Coastal Avenue),
    // add a crisp level stone patio plinth flush with floorLocalY so chairs & table sit 100% level!
    if (Math.abs(floorLocalY) > 0.03) {
      const plinthH = 0.55;
      const patioPlinth = this.makeMesh(
        new THREE.BoxGeometry(2.45, plinthH, 1.38),
        this.assets.materials.plazaStone,
        tx,
        floorLocalY - plinthH * 0.5,
        tz,
        false
      );
      patioPlinth.userData.surfaceType = 'concrete';
      parent.add(patioPlinth);
      this.addLocalCollider(colGroup, 2.45, plinthH, 1.38, tx, floorLocalY - plinthH * 0.5, tz);
    }

    // Round cafe tabletop (true adult dining height: 0.75m above patio floor) + pedestal
    const top = new THREE.Mesh(this.unitCyl, this.assets.materials.trimWhite);
    top.scale.set(0.54, 0.04, 0.54);
    top.position.set(tx, floorLocalY + 0.75, tz);
    top.castShadow = false;
    top.receiveShadow = true;
    parent.add(top);

    const leg = new THREE.Mesh(this.unitCyl, this.assets.materials.darkMetal);
    leg.scale.set(0.045, 0.74, 0.045);
    leg.position.set(tx, floorLocalY + 0.37, tz);
    leg.receiveShadow = true;
    parent.add(leg);

    const baseFoot = new THREE.Mesh(this.unitCyl, this.assets.materials.darkMetal);
    baseFoot.scale.set(0.26, 0.025, 0.26);
    baseFoot.position.set(tx, floorLocalY + 0.0125, tz);
    baseFoot.receiveShadow = true;
    parent.add(baseFoot);

    // Patio umbrella
    const pole = new THREE.Mesh(this.unitCyl, this.assets.materials.darkWood);
    pole.scale.set(0.03, 2.38, 0.03);
    pole.position.set(tx, floorLocalY + 1.19, tz);
    pole.receiveShadow = true;
    parent.add(pole);

    const canopy = new THREE.Mesh(
      new THREE.ConeGeometry(1.25, 0.42, 8),
      this.assets.getAwningMaterial(umbrellaColor)
    );
    canopy.position.set(tx, floorLocalY + 2.38, tz);
    canopy.castShadow = false;
    canopy.receiveShadow = true;
    parent.add(canopy);

    // Two realistic adult-scale café bistro chairs flanking the table (seat top = patioWorldY + 0.47m!)
    const seatHeight = 0.47;
    parent.updateMatrixWorld(true);
    for (const side of [-1, 1]) {
      const cx = tx + side * 0.80;
      // Varnished wooden chair seat (top face at floorLocalY + 0.47m)
      parent.add(
        this.makeMesh(
          new THREE.BoxGeometry(0.45, 0.044, 0.45),
          this.assets.materials.darkWood,
          cx,
          floorLocalY + seatHeight - 0.022,
          tz,
          false
        )
      );
      // Angled metal/wood backrest rising from seat to +0.91m
      const backMesh = this.makeMesh(
        new THREE.BoxGeometry(0.04, 0.45, 0.43),
        this.assets.materials.darkMetal,
        cx + side * 0.21,
        floorLocalY + seatHeight + 0.22,
        tz,
        false
      );
      backMesh.rotation.z = -side * 0.1;
      parent.add(backMesh);

      // 4 slim dark-metal legs resting cleanly on floorLocalY
      for (const lx of [-0.17, 0.17]) {
        for (const lz of [-0.17, 0.17]) {
          parent.add(
            this.makeMesh(
              new THREE.BoxGeometry(0.035, seatHeight - 0.03, 0.035),
              this.assets.materials.darkMetal,
              cx + lx,
              floorLocalY + (seatHeight - 0.03) * 0.5,
              tz + lz,
              false
            )
          );
        }
      }

      // Exact world-space seat top surface (patioWorldY + 0.47m — zero ground sinking!)
      const seatWorld = new THREE.Vector3(cx, floorLocalY + seatHeight, tz).applyMatrix4(
        parent.matrixWorld
      );
      seatWorld.y = patioWorldY + seatHeight;

      // Safe clear stand-up spot outside the table/chair footprint toward the open sidewalk (+Z local)
      const standWorld = new THREE.Vector3(cx + side * 0.18, floorLocalY, tz + 1.05).applyMatrix4(
        parent.matrixWorld
      );
      standWorld.y = Math.max(
        patioWorldY,
        getTerrainHeight(standWorld.x, standWorld.z),
        getTownProfileY(standWorld.z) + 0.16
      );

      // Local facing direction looks inward toward the bistro table (-side along local X)
      const localFacingYaw = side > 0 ? -Math.PI * 0.5 : Math.PI * 0.5;
      const worldFacingYaw = parent.rotation.y + localFacingYaw;

      this.patioSeats.push({
        id: `cafe-chair-${this.patioSeats.length}`,
        label: 'Sit at Café',
        seatPos: seatWorld,
        standPos: standWorld,
        facingYaw: worldFacingYaw,
        seatHeight,
        kind: 'chair',
      });
    }

    // Compact central table pedestal collider so standing up from chairs never snags on Octree
    this.addLocalCollider(colGroup, 0.92, 1.15, 0.88, tx, floorLocalY + 0.58, tz);
  }

  private buildYardPerimeter(
    group: THREE.Group,
    colGroup: THREE.Group,
    cfg: HouseConfig
  ): void {
    const hw = cfg.lotWidth * 0.5;
    const hd = cfg.lotDepth * 0.5;
    const gateHalf = 1.15;
    const driveStart = cfg.hasDriveway ? cfg.width * 0.5 + 0.45 : Infinity;
    const driveEnd = cfg.hasDriveway ? cfg.width * 0.5 + 3.75 : Infinity;

    if (cfg.fenceStyle === 'hedge') {
      const hH = 0.88;
      // Left front segment
      const leftW = hw - gateHalf;
      if (leftW > 0.5) {
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(leftW, hH, 0.55),
            this.assets.materials.hedgeLeaf,
            -hw + leftW * 0.5,
            hH * 0.5,
            hd
          )
        );
        this.addLocalCollider(colGroup, leftW, hH, 0.55, -hw + leftW * 0.5, hH * 0.5, hd);
      }
      // Right front segment (respecting driveway opening)
      const rightLimit = Math.min(hw, driveStart);
      const rightW = rightLimit - gateHalf;
      if (rightW > 0.5) {
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(rightW, hH, 0.55),
            this.assets.materials.hedgeLeaf,
            gateHalf + rightW * 0.5,
            hH * 0.5,
            hd
          )
        );
        this.addLocalCollider(colGroup, rightW, hH, 0.55, gateHalf + rightW * 0.5, hH * 0.5, hd);
      }
    } else if (cfg.fenceStyle === 'stone') {
      const wallH = 0.72;
      const leftW = hw - gateHalf;
      if (leftW > 0.5) {
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(leftW, wallH, 0.32),
            this.assets.materials.seawallStone,
            -hw + leftW * 0.5,
            wallH * 0.5,
            hd
          )
        );
        this.addLocalCollider(colGroup, leftW, wallH, 0.32, -hw + leftW * 0.5, wallH * 0.5, hd);
      }
      const rightLimit = Math.min(hw, driveStart);
      const rightW = rightLimit - gateHalf;
      if (rightW > 0.5) {
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(rightW, wallH, 0.32),
            this.assets.materials.seawallStone,
            gateHalf + rightW * 0.5,
            wallH * 0.5,
            hd
          )
        );
        this.addLocalCollider(colGroup, rightW, wallH, 0.32, gateHalf + rightW * 0.5, wallH * 0.5, hd);
      }
    } else {
      // White coastal picket fence
      const fH = 0.86;
      const addFenceSpan = (x1: number, x2: number, zPos: number) => {
        const span = x2 - x1;
        if (span < 0.5) return;
        const cx = (x1 + x2) * 0.5;
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(span, 0.06, 0.06),
            this.assets.materials.trimWhite,
            cx,
            fH * 0.78,
            zPos,
            false
          )
        );
        group.add(
          this.makeMesh(
            new THREE.BoxGeometry(span, 0.06, 0.06),
            this.assets.materials.trimWhite,
            cx,
            fH * 0.28,
            zPos,
            false
          )
        );
        const pickets = Math.floor(span / 0.24);
        for (let i = 0; i <= pickets; i++) {
          const px = x1 + (i / Math.max(1, pickets)) * span;
          group.add(
            this.makeMesh(
              new THREE.BoxGeometry(0.08, fH, 0.04),
              this.assets.materials.trimWhite,
              px,
              fH * 0.5,
              zPos,
              false
            )
          );
        }
        this.addLocalCollider(colGroup, span, fH, 0.2, cx, fH * 0.5, zPos);
      };

      addFenceSpan(-hw, -gateHalf, hd);
      addFenceSpan(gateHalf, Math.min(hw, driveStart), hd);
      if (driveEnd < hw - 0.5) {
        addFenceSpan(driveEnd, hw, hd);
      }
    }

    // Classic residential mailbox by front walk
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(0.08, 1.05, 0.08),
        this.assets.materials.trimWhite,
        gateHalf + 0.32,
        0.52,
        hd - 0.25,
        false
      )
    );
    group.add(
      this.makeMesh(
        new THREE.BoxGeometry(0.24, 0.2, 0.42),
        this.assets.materials.darkMetal,
        gateHalf + 0.32,
        1.1,
        hd - 0.25,
        false
      )
    );
  }

  private createPitchedRoofMesh(
    width: number,
    depth: number,
    peakH: number,
    mat: THREE.MeshStandardMaterial
  ): THREE.Group {
    const roofGroup = new THREE.Group();
    const halfW = width * 0.5;
    const slopeLen = Math.hypot(halfW, peakH);
    const angle = Math.atan2(peakH, halfW);

    for (const side of [-1, 1]) {
      const panel = new THREE.Mesh(new THREE.BoxGeometry(slopeLen, 0.14, depth), mat);
      panel.position.set(side * halfW * 0.5, peakH * 0.5, 0);
      panel.rotation.z = -side * angle;
      panel.castShadow = true;
      panel.receiveShadow = true;
      roofGroup.add(panel);
    }

    // Ridge cap
    const ridge = new THREE.Mesh(
      new THREE.BoxGeometry(0.26, 0.18, depth + 0.06),
      this.assets.materials.trimWhite
    );
    ridge.position.set(0, peakH + 0.04, 0);
    roofGroup.add(ridge);

    return roofGroup;
  }

  private createGableTriangleGeometry(
    width: number,
    peakH: number,
    depth: number
  ): THREE.BufferGeometry {
    const hw = width * 0.5;
    const hd = depth * 0.5;
    const positions = new Float32Array([
      // Front triangle (+hd)
      -hw, 0, hd,
      hw, 0, hd,
      0, peakH, hd,
      // Back triangle (-hd)
      hw, 0, -hd,
      -hw, 0, -hd,
      0, peakH, -hd,
    ]);
    const uvs = new Float32Array([
      0, 0, 1, 0, 0.5, 1,
      0, 0, 1, 0, 0.5, 1,
    ]);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geo.computeVertexNormals();
    return geo;
  }

  private makeMesh(
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    castShadow = true
  ): THREE.Mesh {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    return mesh;
  }

  private addLocalCollider(
    colGroup: THREE.Group,
    w: number,
    h: number,
    d: number,
    x: number,
    y: number,
    z: number
  ): void {
    const m = new THREE.Mesh(this.unitBox, this.colliderMat);
    m.scale.set(w, h, d);
    m.position.set(x, y, z);
    colGroup.add(m);
  }
}
