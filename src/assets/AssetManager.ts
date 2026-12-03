import * as THREE from 'three';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';

interface WetSurfaceEntry {
  material: THREE.MeshStandardMaterial;
  dryRoughness: number;
  wetRoughness: number;
  dryColor: THREE.Color;
  wetDarken: number;
  dryEnvIntensity: number;
  wetEnvIntensity: number;
}

export class AssetManager {
  private readonly texLoader = new THREE.TextureLoader();
  private readonly rgbeLoader = new RGBELoader();
  private readonly gltfLoader = new GLTFLoader();
  private readonly maxAniso: number;

  private readonly wetSurfaces: WetSurfaceEntry[] = [];
  private readonly textureCache = new Map<
    string,
    { tex: THREE.Texture; loaded: boolean; listeners: ((t: THREE.Texture) => void)[] }
  >();
  private readonly fallbackTexCache = new Map<string, THREE.Texture>();
  private readonly awningMatCache = new Map<number, THREE.MeshStandardMaterial>();
  private lastWetness = -1;
  private lastNightFactor = -1;

  public readonly foliageWindUniforms = {
    uTime: { value: 0 },
    uWind: { value: 0.2 },
  };

  public readonly windowMaterials: THREE.MeshStandardMaterial[] = [];
  public readonly shopWindowMaterials: THREE.MeshStandardMaterial[] = [];
  public readonly lampBulbMaterial: THREE.MeshStandardMaterial;
  public readonly porchSconceMaterial: THREE.MeshStandardMaterial;
  public readonly lampHaloMaterial: THREE.MeshBasicMaterial;
  public readonly lampPoolMaterial: THREE.MeshBasicMaterial;

  public readonly materials: {
    asphalt: THREE.MeshStandardMaterial;
    sidewalk: THREE.MeshStandardMaterial;
    curb: THREE.MeshStandardMaterial;
    driveway: THREE.MeshStandardMaterial;
    boardwalkWood: THREE.MeshStandardMaterial;
    pierWood: THREE.MeshStandardMaterial;
    plazaStone: THREE.MeshStandardMaterial;
    seawallStone: THREE.MeshStandardMaterial;
    sandDry: THREE.MeshStandardMaterial;
    sandWet: THREE.MeshStandardMaterial;
    grass: THREE.MeshStandardMaterial;
    cliffRock: THREE.MeshStandardMaterial;
    brickWall: THREE.MeshStandardMaterial;
    plasterWarm: THREE.MeshStandardMaterial;
    plasterWhite: THREE.MeshStandardMaterial;
    plasterCream: THREE.MeshStandardMaterial;
    plasterSeafoam: THREE.MeshStandardMaterial;
    plasterTerracotta: THREE.MeshStandardMaterial;
    plasterSlate: THREE.MeshStandardMaterial;
    roofTerracotta: THREE.MeshStandardMaterial;
    roofSlate: THREE.MeshStandardMaterial;
    roofCharcoal: THREE.MeshStandardMaterial;
    trimWhite: THREE.MeshStandardMaterial;
    darkMetal: THREE.MeshStandardMaterial;
    brushedSteel: THREE.MeshStandardMaterial;
    darkWood: THREE.MeshStandardMaterial;
    roadMarking: THREE.MeshStandardMaterial;
    roadYellowMarking: THREE.MeshStandardMaterial;
    foliagePine: THREE.MeshStandardMaterial;
    foliageCypress: THREE.MeshStandardMaterial;
    foliageOlive: THREE.MeshStandardMaterial;
    hedgeLeaf: THREE.MeshStandardMaterial;
    treeBark: THREE.MeshStandardMaterial;
  };

  public readonly waterNormalsTexture: THREE.Texture;
  public readonly cloudTexture: THREE.Texture;
  public readonly shorelineFoamTexture: THREE.Texture;

  constructor(renderer: THREE.WebGLRenderer) {
    this.maxAniso = Math.min(4, renderer.capabilities.getMaxAnisotropy());

    // Procedural fallback + real waternormals.jpg upgrade
    this.waterNormalsTexture = this.createProceduralWaterNormalMap();
    this.loadTextureUpgrade(
      './assets/textures/waternormals.jpg',
      this.waterNormalsTexture,
      false,
      new THREE.Vector2(1, 1)
    );

    this.cloudTexture = this.createCloudPuffTexture();
    this.shorelineFoamTexture = this.createShorelineFoamTexture();

    // Emissive lamp & window materials
    this.lampBulbMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff3dc,
      emissive: 0xffbe6b,
      emissiveIntensity: 0.05,
      roughness: 0.25,
      metalness: 0.05,
    });

    this.porchSconceMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff0d4,
      emissive: 0xffb45c,
      emissiveIntensity: 0.04,
      roughness: 0.3,
      metalness: 0.1,
    });

    const glowTex = this.createRadialGlowTexture('#ffd08a', '#ff9d3b');
    this.lampHaloMaterial = new THREE.MeshBasicMaterial({
      map: glowTex,
      color: 0xffcb80,
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    this.lampPoolMaterial = new THREE.MeshBasicMaterial({
      map: glowTex,
      color: 0xffc97d,
      transparent: true,
      opacity: 0.0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    // Single unified window materials whose emissive transitions smoothly day -> night (zero overlapping planes!)
    const windowInteriorTex = this.createWindowInteriorTexture(false);
    const shopInteriorTex = this.createWindowInteriorTexture(true);

    const windowTints = [0xffc478, 0xffd99e];
    for (const tint of windowTints) {
      const mat = new THREE.MeshStandardMaterial({
        color: 0x1f3040,
        map: windowInteriorTex,
        emissive: tint,
        emissiveMap: windowInteriorTex,
        emissiveIntensity: 0.0,
        roughness: 0.12,
        metalness: 0.75,
        envMapIntensity: 1.4,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      });
      this.windowMaterials.push(mat);
    }

    const shopMat = new THREE.MeshStandardMaterial({
      color: 0x263849,
      map: shopInteriorTex,
      emissive: 0xffd28e,
      emissiveMap: shopInteriorTex,
      emissiveIntensity: 0.04,
      roughness: 0.09,
      metalness: 0.68,
      envMapIntensity: 1.5,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.shopWindowMaterials.push(shopMat);

    // Build real + fallback PBR material library
    const asphalt = this.createPBRMaterial({
      baseColor: 0x8b8f94,
      roughness: 0.86,
      metalness: 0.04,
      repeat: [22, 22],
      fallbackStyle: 'asphalt',
      colorUrl: './assets/textures/asphalt_color.png',
      normalUrl: './assets/textures/asphalt_normal.jpg',
      roughnessUrl: './assets/textures/asphalt_roughness.jpg',
      normalScale: 0.85,
    });
    this.registerWetSurface(asphalt, 0.86, 0.14, 0.70, 0.85, 1.9);

    const sidewalk = this.createPBRMaterial({
      baseColor: 0xb5b8ba,
      roughness: 0.82,
      metalness: 0.03,
      repeat: [16, 16],
      fallbackStyle: 'concrete',
      colorUrl: './assets/textures/concrete_color.png',
      normalUrl: './assets/textures/concrete_normal.jpg',
      roughnessUrl: './assets/textures/concrete_roughness.jpg',
      normalScale: 0.65,
    });
    this.registerWetSurface(sidewalk, 0.82, 0.20, 0.76, 0.8, 1.65);

    // Share concrete material across curb & driveway to reduce merged draw calls & texture memory
    const curb = sidewalk;
    const driveway = sidewalk;

    const boardwalkWood = this.createPBRMaterial({
      baseColor: 0xb08f70,
      roughness: 0.74,
      metalness: 0.04,
      repeat: [28, 6],
      fallbackStyle: 'wood',
      colorUrl: './assets/textures/wood_color.jpg',
      bumpUrl: './assets/textures/wood_bump.jpg',
      roughnessUrl: './assets/textures/wood_roughness.jpg',
      bumpScale: 0.035,
    });
    this.registerWetSurface(boardwalkWood, 0.74, 0.23, 0.72, 0.85, 1.7);

    const pierWood = boardwalkWood;

    const plazaStone = this.createPBRMaterial({
      baseColor: 0xbeb8ad,
      roughness: 0.76,
      metalness: 0.05,
      repeat: [12, 8],
      fallbackStyle: 'stone',
      colorUrl: './assets/textures/concrete_color.png',
      normalUrl: './assets/textures/concrete_normal.jpg',
      roughnessUrl: './assets/textures/concrete_roughness.jpg',
      normalScale: 0.7,
    });
    this.registerWetSurface(plazaStone, 0.76, 0.18, 0.75, 0.9, 1.8);

    const seawallStone = this.createPBRMaterial({
      baseColor: 0xb0aa9e,
      roughness: 0.84,
      metalness: 0.04,
      repeat: [24, 2],
      fallbackStyle: 'stone',
      colorUrl: './assets/textures/plaster_color.png',
      normalUrl: './assets/textures/plaster_normal.jpg',
      roughnessUrl: './assets/textures/plaster_roughness.jpg',
      normalScale: 0.9,
    });
    this.registerWetSurface(seawallStone, 0.84, 0.28, 0.74, 0.8, 1.45);

    const sandDry = this.createPBRMaterial({
      baseColor: 0xc6b89e,
      roughness: 0.88,
      metalness: 0.02,
      repeat: [26, 10],
      fallbackStyle: 'sand',
      colorUrl: './assets/textures/sand_color.png',
      normalUrl: './assets/textures/sand_normal.png',
      roughnessUrl: './assets/textures/sand_roughness.png',
      normalScale: 0.75,
    });
    this.registerWetSurface(sandDry, 0.88, 0.36, 0.76, 0.7, 1.3);

    const sandWet = this.createPBRMaterial({
      baseColor: 0x9f8d71,
      roughness: 0.22,
      metalness: 0.08,
      repeat: [26, 4],
      fallbackStyle: 'sand',
      colorUrl: './assets/textures/sand_color.png',
      normalUrl: './assets/textures/sand_normal.png',
      roughnessUrl: './assets/textures/sand_roughness.png',
      normalScale: 0.35,
    });
    sandWet.polygonOffset = true;
    sandWet.polygonOffsetFactor = -2;
    sandWet.polygonOffsetUnits = -2;

    const grass = this.createPBRMaterial({
      baseColor: 0x8ea87c,
      roughness: 0.92,
      metalness: 0.01,
      repeat: [28, 28],
      fallbackStyle: 'grass',
      colorUrl: './assets/textures/grass_color.jpg',
    });

    const cliffRock = this.createPBRMaterial({
      baseColor: 0x7b7770,
      roughness: 0.9,
      metalness: 0.05,
      repeat: [6, 6],
      fallbackStyle: 'stone',
      colorUrl: './assets/textures/concrete_color.png',
      normalUrl: './assets/textures/concrete_normal.jpg',
      roughnessUrl: './assets/textures/concrete_roughness.jpg',
      normalScale: 1.25,
    });
    this.registerWetSurface(cliffRock, 0.9, 0.34, 0.68, 0.75, 1.4);

    const brickWall = this.createPBRMaterial({
      baseColor: 0xc99c8c,
      roughness: 0.85,
      metalness: 0.03,
      repeat: [3, 3],
      fallbackStyle: 'brick',
      colorUrl: './assets/textures/brick_color.jpg',
      bumpUrl: './assets/textures/brick_bump.jpg',
      roughnessUrl: './assets/textures/brick_roughness.jpg',
      bumpScale: 0.04,
    });

    const makePlasterVariant = (hex: number, repeat: [number, number] = [3, 3]) =>
      this.createPBRMaterial({
        baseColor: hex,
        roughness: 0.82,
        metalness: 0.02,
        repeat,
        fallbackStyle: 'plaster',
        colorUrl: './assets/textures/plaster_color.png',
        normalUrl: './assets/textures/plaster_normal.jpg',
        roughnessUrl: './assets/textures/plaster_roughness.jpg',
        normalScale: 0.5,
      });

    const roofTerracotta = this.createPBRMaterial({
      baseColor: 0xb96548,
      roughness: 0.72,
      metalness: 0.04,
      repeat: [4, 3],
      fallbackStyle: 'roof',
      colorUrl: './assets/textures/roof_tiles_color.png',
      normalUrl: './assets/textures/roof_tiles_normal.png',
      roughnessUrl: './assets/textures/roof_tiles_roughness.png',
      normalScale: 0.95,
    });
    this.registerWetSurface(roofTerracotta, 0.72, 0.26, 0.78, 0.85, 1.5);

    const roofSlate = this.createPBRMaterial({
      baseColor: 0x566370,
      roughness: 0.68,
      metalness: 0.08,
      repeat: [4, 3],
      fallbackStyle: 'roof',
      colorUrl: './assets/textures/roof_tiles_color.png',
      normalUrl: './assets/textures/roof_tiles_normal.png',
      roughnessUrl: './assets/textures/roof_tiles_roughness.png',
      normalScale: 0.9,
    });
    this.registerWetSurface(roofSlate, 0.68, 0.24, 0.76, 0.85, 1.55);

    const roofCharcoal = this.createPBRMaterial({
      baseColor: 0x3e434a,
      roughness: 0.7,
      metalness: 0.08,
      repeat: [4, 3],
      fallbackStyle: 'roof',
      colorUrl: './assets/textures/roof_tiles_color.png',
      normalUrl: './assets/textures/roof_tiles_normal.png',
      roughnessUrl: './assets/textures/roof_tiles_roughness.png',
      normalScale: 0.85,
    });
    this.registerWetSurface(roofCharcoal, 0.7, 0.25, 0.76, 0.85, 1.55);

    const trimWhite = new THREE.MeshStandardMaterial({
      color: 0xc6c4be,
      roughness: 0.56,
      metalness: 0.04,
    });

    const darkMetal = new THREE.MeshStandardMaterial({
      color: 0x222930,
      roughness: 0.36,
      metalness: 0.82,
      envMapIntensity: 1.35,
    });

    const brushedSteel = new THREE.MeshStandardMaterial({
      color: 0xaab4bc,
      roughness: 0.28,
      metalness: 0.88,
      envMapIntensity: 1.4,
    });

    const darkWood = this.createPBRMaterial({
      baseColor: 0x6e4f38,
      roughness: 0.64,
      metalness: 0.04,
      repeat: [2, 2],
      fallbackStyle: 'wood',
      colorUrl: './assets/textures/wood_color.jpg',
      bumpUrl: './assets/textures/wood_bump.jpg',
      roughnessUrl: './assets/textures/wood_roughness.jpg',
      bumpScale: 0.025,
    });

    const roadMarking = new THREE.MeshStandardMaterial({
      color: 0xc2c0ba,
      roughness: 0.66,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.registerWetSurface(roadMarking, 0.66, 0.22, 0.88, 0.8, 1.5);

    const roadYellowMarking = new THREE.MeshStandardMaterial({
      color: 0xc59b46,
      roughness: 0.66,
      metalness: 0.02,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    const foliageTex = this.createFoliageClusterTexture();
    const attachWindSway = (mat: THREE.MeshStandardMaterial, swayScale: number) => {
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uWindTime = this.foliageWindUniforms.uTime;
        shader.uniforms.uWindStrength = this.foliageWindUniforms.uWind;
        shader.vertexShader =
          `uniform float uWindTime;\nuniform float uWindStrength;\n` + shader.vertexShader;
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
          float swayH = max(0.0, transformed.y);
          #ifdef USE_INSTANCING
            float windPhase = instanceMatrix[3][0] * 0.37 + instanceMatrix[3][2] * 0.29;
          #else
            float windPhase = 0.0;
          #endif
          float windAmp = (0.018 + uWindStrength * 0.085) * ${swayScale.toFixed(2)} * swayH;
          transformed.x += sin(uWindTime * (1.45 + uWindStrength * 1.4) + windPhase) * windAmp;
          transformed.z += cos(uWindTime * (1.15 + uWindStrength * 1.1) + windPhase * 1.3) * windAmp * 0.7;
          `
        );
      };
      return mat;
    };

    const foliagePine = attachWindSway(
      new THREE.MeshStandardMaterial({
        color: 0x3b6344,
        map: foliageTex,
        roughness: 0.82,
        metalness: 0.02,
      }),
      0.85
    );
    const foliageCypress = attachWindSway(
      new THREE.MeshStandardMaterial({
        color: 0x2f543b,
        map: foliageTex,
        roughness: 0.84,
        metalness: 0.02,
      }),
      1.2
    );
    const foliageOlive = attachWindSway(
      new THREE.MeshStandardMaterial({
        color: 0x5d7854,
        map: foliageTex,
        roughness: 0.8,
        metalness: 0.02,
      }),
      0.85
    );
    const hedgeLeaf = new THREE.MeshStandardMaterial({
      color: 0x3e6b3f,
      map: foliageTex,
      roughness: 0.86,
      metalness: 0.01,
    });
    const treeBark = new THREE.MeshStandardMaterial({
      color: 0x5a4636,
      roughness: 0.92,
      metalness: 0.01,
    });

    this.materials = {
      asphalt,
      sidewalk,
      curb,
      driveway,
      boardwalkWood,
      pierWood,
      plazaStone,
      seawallStone,
      sandDry,
      sandWet,
      grass,
      cliffRock,
      brickWall,
      plasterWarm: makePlasterVariant(0xc3b39d),
      plasterWhite: makePlasterVariant(0xc6c3bc),
      plasterCream: makePlasterVariant(0xc5ba9f),
      plasterSeafoam: makePlasterVariant(0xaec0be),
      plasterTerracotta: makePlasterVariant(0xc09680),
      plasterSlate: makePlasterVariant(0xaab4bc),
      roofTerracotta,
      roofSlate,
      roofCharcoal,
      trimWhite,
      darkMetal,
      brushedSteel,
      darkWood,
      roadMarking,
      roadYellowMarking,
      foliagePine,
      foliageCypress,
      foliageOlive,
      hedgeLeaf,
      treeBark,
    };
  }

  public getAwningMaterial(colorHex: number): THREE.MeshStandardMaterial {
    // Quantize awning palette into 4 shared coastal tones so awnings merge cleanly into 4 draw calls
    const palette = [0x2b5c78, 0x944034, 0x2e6b56, 0xc27d38];
    let best = palette[0];
    let bestDiff = Infinity;
    const r0 = (colorHex >> 16) & 0xff;
    const g0 = (colorHex >> 8) & 0xff;
    const b0 = colorHex & 0xff;
    for (const p of palette) {
      const dr = ((p >> 16) & 0xff) - r0;
      const dg = ((p >> 8) & 0xff) - g0;
      const db = (p & 0xff) - b0;
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDiff) {
        bestDiff = d;
        best = p;
      }
    }
    let mat = this.awningMatCache.get(best);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({
        color: best,
        roughness: 0.78,
        metalness: 0.02,
      });
      this.awningMatCache.set(best, mat);
    }
    return mat;
  }

  public updateFoliageWind(dt: number, windStrength: number): void {
    this.foliageWindUniforms.uTime.value += dt;
    this.foliageWindUniforms.uWind.value = windStrength;
  }

  public loadEnvironmentHDRI(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene
  ): Promise<THREE.Texture | null> {
    return new Promise((resolve) => {
      // PMREMGenerator runs strictly ONCE at startup (never inside the render loop)
      const pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();

      this.rgbeLoader.load(
        './assets/hdri/coastal_sunrise_1k.hdr',
        (hdrTex) => {
          hdrTex.mapping = THREE.EquirectangularReflectionMapping;
          const envRT = pmrem.fromEquirectangular(hdrTex);
          scene.environment = envRT.texture;
          scene.environmentIntensity = 0.65;
          hdrTex.dispose();
          pmrem.dispose();
          resolve(envRT.texture);
        },
        undefined,
        () => {
          const fallbackScene = new THREE.Scene();
          const hemi = new THREE.HemisphereLight(0x9ec9eb, 0x6b6052, 2.2);
          fallbackScene.add(hemi);
          const envRT = pmrem.fromScene(fallbackScene, 0.04);
          scene.environment = envRT.texture;
          scene.environmentIntensity = 0.65;
          pmrem.dispose();
          resolve(envRT.texture);
        }
      );
    });
  }

  public loadGLTF(url: string): Promise<GLTF | null> {
    return new Promise((resolve) => {
      this.gltfLoader.load(
        url,
        (gltf) => resolve(gltf),
        undefined,
        () => resolve(null)
      );
    });
  }

  public setWetness(wetness: number): void {
    const w = THREE.MathUtils.clamp(wetness, 0, 1);
    if (Math.abs(w - this.lastWetness) < 0.002) return;
    this.lastWetness = w;

    for (let i = 0; i < this.wetSurfaces.length; i++) {
      const entry = this.wetSurfaces[i];
      entry.material.roughness = THREE.MathUtils.lerp(entry.dryRoughness, entry.wetRoughness, w);
      entry.material.envMapIntensity = THREE.MathUtils.lerp(
        entry.dryEnvIntensity,
        entry.wetEnvIntensity,
        w
      );
      const darken = THREE.MathUtils.lerp(1.0, entry.wetDarken, w);
      entry.material.color.copy(entry.dryColor).multiplyScalar(darken);
    }
  }

  public setNightFactor(nightFactor: number): void {
    const n = THREE.MathUtils.clamp(nightFactor, 0, 1);
    if (Math.abs(n - this.lastNightFactor) < 0.002) return;
    this.lastNightFactor = n;

    // Smooth warm night activation balanced for 1.05 night toneMappingExposure
    const windowGlow = Math.pow(n, 1.12);
    for (let i = 0; i < this.windowMaterials.length; i++) {
      const variance = 0.84 + i * 0.22;
      this.windowMaterials[i].emissiveIntensity = windowGlow * 2.15 * variance;
    }
    for (let i = 0; i < this.shopWindowMaterials.length; i++) {
      this.shopWindowMaterials[i].emissiveIntensity = 0.05 + windowGlow * 2.45;
    }

    this.lampBulbMaterial.emissiveIntensity = 0.06 + n * 4.4;
    this.porchSconceMaterial.emissiveIntensity = 0.04 + n * 3.1;
    this.lampHaloMaterial.opacity = n * 0.68;
    this.lampPoolMaterial.opacity = n * 0.30;
  }

  private registerWetSurface(
    material: THREE.MeshStandardMaterial,
    dryRoughness: number,
    wetRoughness: number,
    wetDarken: number,
    dryEnvIntensity: number,
    wetEnvIntensity: number
  ): void {
    this.wetSurfaces.push({
      material,
      dryRoughness,
      wetRoughness,
      dryColor: material.color.clone(),
      wetDarken,
      dryEnvIntensity,
      wetEnvIntensity,
    });
  }

  private getOrLoadTexture(
    url: string,
    isSRGB: boolean,
    repeatVec: THREE.Vector2,
    onReady: (tex: THREE.Texture) => void
  ): void {
    const key = `${url}|${isSRGB ? 1 : 0}|${repeatVec.x}x${repeatVec.y}`;
    const existing = this.textureCache.get(key);
    if (existing) {
      if (existing.loaded) {
        onReady(existing.tex);
      } else {
        existing.listeners.push(onReady);
      }
      return;
    }

    const entry: { tex: THREE.Texture; loaded: boolean; listeners: ((t: THREE.Texture) => void)[] } = {
      tex: null as unknown as THREE.Texture,
      loaded: false,
      listeners: [onReady],
    };

    const tex = this.texLoader.load(
      url,
      (loaded) => {
        this.configureRepeatingTexture(loaded, isSRGB, repeatVec);
        entry.loaded = true;
        for (const fn of entry.listeners) {
          fn(loaded);
        }
        entry.listeners.length = 0;
      },
      undefined,
      () => {
        entry.listeners.length = 0;
      }
    );
    entry.tex = tex;
    this.textureCache.set(key, entry);
  }

  private createPBRMaterial(opts: {
    baseColor: number;
    roughness: number;
    metalness: number;
    repeat: [number, number];
    fallbackStyle: 'asphalt' | 'concrete' | 'wood' | 'stone' | 'sand' | 'grass' | 'brick' | 'plaster' | 'roof';
    colorUrl?: string;
    normalUrl?: string;
    bumpUrl?: string;
    roughnessUrl?: string;
    normalScale?: number;
    bumpScale?: number;
  }): THREE.MeshStandardMaterial {
    const repeatVec = new THREE.Vector2(opts.repeat[0], opts.repeat[1]);
    const fallbackKey = `${opts.fallbackStyle}|${repeatVec.x}x${repeatVec.y}`;
    let fallbackAlbedo = this.fallbackTexCache.get(fallbackKey);
    if (!fallbackAlbedo) {
      fallbackAlbedo = this.createProceduralSurfaceTexture(opts.fallbackStyle, repeatVec);
      this.fallbackTexCache.set(fallbackKey, fallbackAlbedo);
    }

    const mat = new THREE.MeshStandardMaterial({
      color: opts.baseColor,
      map: fallbackAlbedo,
      roughness: opts.roughness,
      metalness: opts.metalness,
      envMapIntensity: 0.85,
    });

    if (opts.colorUrl) {
      this.getOrLoadTexture(opts.colorUrl, true, repeatVec, (tex) => {
        mat.map = tex;
        mat.needsUpdate = true;
      });
    }

    if (opts.normalUrl) {
      this.getOrLoadTexture(opts.normalUrl, false, repeatVec, (tex) => {
        mat.normalMap = tex;
        const s = opts.normalScale ?? 0.8;
        mat.normalScale.set(s, s);
        mat.needsUpdate = true;
      });
    }

    if (opts.bumpUrl) {
      this.getOrLoadTexture(opts.bumpUrl, false, repeatVec, (tex) => {
        mat.bumpMap = tex;
        mat.bumpScale = opts.bumpScale ?? 0.03;
        mat.needsUpdate = true;
      });
    }

    if (opts.roughnessUrl) {
      this.getOrLoadTexture(opts.roughnessUrl, false, repeatVec, (tex) => {
        mat.roughnessMap = tex;
        mat.needsUpdate = true;
      });
    }

    return mat;
  }

  private configureRepeatingTexture(
    tex: THREE.Texture,
    isSRGB: boolean,
    repeat: THREE.Vector2
  ): void {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.copy(repeat);
    tex.anisotropy = this.maxAniso;
    tex.colorSpace = isSRGB ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.needsUpdate = true;
  }

  private loadTextureUpgrade(
    url: string,
    target: THREE.Texture,
    isSRGB: boolean,
    repeat: THREE.Vector2
  ): void {
    this.texLoader.load(
      url,
      (loaded) => {
        target.image = loaded.image;
        target.wrapS = THREE.RepeatWrapping;
        target.wrapT = THREE.RepeatWrapping;
        target.repeat.copy(repeat);
        target.anisotropy = this.maxAniso;
        target.colorSpace = isSRGB ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        target.needsUpdate = true;
      },
      undefined,
      () => {}
    );
  }

  private createProceduralSurfaceTexture(
    style: string,
    repeat: THREE.Vector2
  ): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#d8d8d8';
    ctx.fillRect(0, 0, size, size);

    const img = ctx.getImageData(0, 0, size, size);
    const d = img.data;
    let seed = style.length * 9973 + 17;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = (y * size + x) * 4;
        let v = 212 + (rand() - 0.5) * 28;
        if (style === 'asphalt') {
          v = 115 + (rand() - 0.5) * 38;
        } else if (style === 'wood') {
          const plank = (y % 32) < 2 ? 0.72 : 1.0;
          const grain = Math.sin(x * 0.12 + Math.sin(y * 0.25) * 2.0) * 12;
          v = (205 + grain + (rand() - 0.5) * 14) * plank;
        } else if (style === 'brick') {
          const row = Math.floor(y / 32);
          const ox = (x + (row % 2) * 32) % 64;
          const mortar = y % 32 < 3 || ox < 3;
          v = mortar ? 225 : 185 + (rand() - 0.5) * 26;
        } else if (style === 'roof') {
          const arch = Math.sin(((x % 32) / 32) * Math.PI);
          v = 175 + arch * 42 + (rand() - 0.5) * 12;
        } else if (style === 'sand') {
          const ripple = Math.sin((y / size) * Math.PI * 16 + Math.sin((x / size) * Math.PI * 4) * 0.5) * 10;
          v = 222 + ripple + (rand() - 0.5) * 18;
        }
        const c = Math.max(0, Math.min(255, Math.round(v)));
        d[idx] = c;
        d[idx + 1] = c;
        d[idx + 2] = c;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    const tex = new THREE.CanvasTexture(canvas);
    this.configureRepeatingTexture(tex, true, repeat);
    return tex;
  }

  private createProceduralWaterNormalMap(): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const img = ctx.createImageData(size, size);
    const d = img.data;

    for (let y = 0; y < size; y++) {
      const v = (y / size) * Math.PI * 2;
      for (let x = 0; x < size; x++) {
        const u = (x / size) * Math.PI * 2;
        const nx =
          Math.cos(u * 4 + v * 2) * 0.35 +
          Math.cos(u * 9 - v * 7) * 0.25 +
          Math.sin(u * 15 + v * 11) * 0.15;
        const ny =
          Math.sin(v * 5 + u * 3) * 0.35 +
          Math.sin(v * 8 - u * 6) * 0.25 +
          Math.cos(v * 13 - u * 14) * 0.15;
        const idx = (y * size + x) * 4;
        d[idx] = Math.round((nx * 0.5 + 0.5) * 255);
        d[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        d[idx + 2] = 235;
        d[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.NoColorSpace;
    return tex;
  }

  private createWindowInteriorTexture(isShop: boolean): THREE.CanvasTexture {
    const w = 128;
    const h = 128;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;

    // Warm interior room gradient (brighter ceiling lamp / warm lower lamp)
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    if (isShop) {
      grad.addColorStop(0, '#ffe8be');
      grad.addColorStop(0.55, '#f6c982');
      grad.addColorStop(1, '#b87d3e');
    } else {
      grad.addColorStop(0, '#d89b52');
      grad.addColorStop(0.45, '#ffdea6');
      grad.addColorStop(1, '#9e6830');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle interior curtains / shelving silhouettes for realism
    ctx.fillStyle = 'rgba(28, 22, 18, 0.26)';
    if (isShop) {
      ctx.fillRect(10, 78, 108, 8);
      ctx.fillRect(18, 52, 42, 6);
      ctx.fillRect(72, 56, 36, 6);
    } else {
      ctx.fillRect(0, 0, 20, h);
      ctx.fillRect(w - 20, 0, 20, h);
      ctx.fillStyle = 'rgba(255, 246, 224, 0.35)';
      ctx.beginPath();
      ctx.arc(w * 0.52, h * 0.56, 16, 0, Math.PI * 2);
      ctx.fill();
    }

    // Mullion crossbars
    ctx.fillStyle = 'rgba(22, 26, 32, 0.55)';
    if (!isShop) {
      ctx.fillRect(w / 2 - 2, 0, 4, h);
      ctx.fillRect(0, h * 0.48, w, 4);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createRadialGlowTexture(innerHex: string, outerHex: string): THREE.CanvasTexture {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
    grad.addColorStop(0, innerHex);
    grad.addColorStop(0.35, outerHex + 'aa');
    grad.addColorStop(0.7, outerHex + '33');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createCloudPuffTexture(): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, size, size);

    const puffs = [
      [128, 134, 76, 0.55],
      [84, 142, 56, 0.45],
      [172, 140, 58, 0.45],
      [112, 106, 54, 0.48],
      [148, 110, 50, 0.44],
    ];
    for (const [cx, cy, r, a] of puffs) {
      const g = ctx.createRadialGradient(cx, cy, r * 0.12, cx, cy, r);
      g.addColorStop(0, `rgba(255,255,255,${a})`);
      g.addColorStop(0.55, `rgba(244,248,252,${a * 0.55})`);
      g.addColorStop(1, 'rgba(240,245,250,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createShorelineFoamTexture(): THREE.CanvasTexture {
    const w = 256;
    const h = 128;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);

    for (let x = 0; x < w; x++) {
      const waveOffset = Math.sin((x / w) * Math.PI * 4) * 8 + Math.cos((x / w) * Math.PI * 10) * 4;
      const center = h * 0.48 + waveOffset;
      const g = ctx.createLinearGradient(x, center - 28, x, center + 34);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.38, 'rgba(245,251,255,0.72)');
      g.addColorStop(0.55, 'rgba(255,255,255,0.9)');
      g.addColorStop(0.78, 'rgba(232,246,255,0.35)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(x, 0, 1, h);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.repeat.set(18, 1);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  private createFoliageClusterTexture(): THREE.CanvasTexture {
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#c8d6c2';
    ctx.fillRect(0, 0, size, size);
    let s = 42;
    for (let i = 0; i < 420; i++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      const x = (s & 0xff) * (size / 256);
      s = (s * 1664525 + 1013904223) >>> 0;
      const y = (s & 0xff) * (size / 256);
      const shade = 155 + (i % 7) * 14;
      ctx.fillStyle = `rgb(${shade - 10}, ${shade + 8}, ${shade - 14})`;
      ctx.beginPath();
      ctx.ellipse(x, y, 5, 2.5, (i % 12) * 0.26, 0, Math.PI * 2);
      ctx.fill();
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(3, 3);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }
}
