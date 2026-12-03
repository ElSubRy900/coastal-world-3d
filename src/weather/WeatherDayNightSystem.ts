import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import type { QualityPreset, WeatherMode, WeatherPreset } from '../types';
import { AssetManager } from '../assets/AssetManager';

interface WeatherTargetParams {
  cloudCover: number; // 0..1
  fogDensity: number;
  rainIntensity: number; // 0..1
  wetness: number; // 0..1
  windStrength: number; // 0..1
  turbidity: number;
  rayleigh: number;
  sunDimming: number; // 0..1 (1 = full sun)
  thunderEnabled: boolean;
}

const WEATHER_PRESETS: Record<WeatherPreset, WeatherTargetParams> = {
  clear: {
    cloudCover: 0.12,
    fogDensity: 0.0011,
    rainIntensity: 0.0,
    wetness: 0.0,
    windStrength: 0.18,
    turbidity: 2.6,
    rayleigh: 1.9,
    sunDimming: 1.0,
    thunderEnabled: false,
  },
  cloudy: {
    cloudCover: 0.68,
    fogDensity: 0.0024,
    rainIntensity: 0.0,
    wetness: 0.06,
    windStrength: 0.36,
    turbidity: 6.8,
    rayleigh: 1.35,
    sunDimming: 0.62,
    thunderEnabled: false,
  },
  fog: {
    cloudCover: 0.85,
    fogDensity: 0.0145,
    rainIntensity: 0.0,
    wetness: 0.42,
    windStrength: 0.22,
    turbidity: 9.5,
    rayleigh: 0.9,
    sunDimming: 0.36,
    thunderEnabled: false,
  },
  rain: {
    cloudCover: 0.92,
    fogDensity: 0.0058,
    rainIntensity: 0.68,
    wetness: 0.92,
    windStrength: 0.58,
    turbidity: 10.0,
    rayleigh: 0.85,
    sunDimming: 0.26,
    thunderEnabled: false,
  },
  thunderstorm: {
    cloudCover: 1.0,
    fogDensity: 0.0078,
    rainIntensity: 1.0,
    wetness: 1.0,
    windStrength: 0.95,
    turbidity: 11.5,
    rayleigh: 0.65,
    sunDimming: 0.15,
    thunderEnabled: true,
  },
};

const AUTO_SEQUENCE: WeatherPreset[] = [
  'clear',
  'cloudy',
  'clear',
  'fog',
  'cloudy',
  'rain',
  'thunderstorm',
  'cloudy',
];

export class WeatherDayNightSystem {
  public readonly sunDirection = new THREE.Vector3(0.3, 0.4, 0.85).normalize();
  public readonly waterSunColor = new THREE.Color(0xffd79e);
  public readonly deepWaterColor = new THREE.Color(0x094a68);
  public readonly skyReflColor = new THREE.Color(0x6da6d8);
  public readonly horizonReflColor = new THREE.Color(0xc5dced);
  public readonly fogColor = new THREE.Color(0x8bbbe0);
  public fogDensity = 0.0011;

  public nightFactor = 0;
  public windStrength = 0.18;
  public rainIntensity = 0;
  public wetness = 0;
  public activePreset: WeatherPreset = 'clear';
  public statusLabel = 'Dynamic · Clear';

  private readonly scene: THREE.Scene;
  private readonly assets: AssetManager;
  private readonly onThunder: (distNorm: number) => void;

  private readonly sky: Sky;
  private readonly fog: THREE.FogExp2;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly moonLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly lightningLight: THREE.DirectionalLight;

  private readonly starPoints: THREE.Points;
  private readonly starMat: THREE.PointsMaterial;
  private readonly moonMesh: THREE.Mesh;
  private readonly moonMat: THREE.MeshBasicMaterial;

  private cloudInst!: THREE.InstancedMesh;
  private cloudMat!: THREE.MeshBasicMaterial;
  private cloudDriftX = 0;

  private rainSegments!: THREE.LineSegments;
  private rainMat!: THREE.LineBasicMaterial;
  private rainSeeds!: Float32Array;
  private maxRainCount = 3800;

  private readonly lightningBoltGroup = new THREE.Group();
  private lightningBoltMesh: THREE.LineSegments | null = null;
  private lightningBoltMat: THREE.LineBasicMaterial;
  private lightningTimer = 3.2;
  private lightningFlashAge = 99;
  private lightningFlashIntensity = 0;

  // Smoothly interpolated current weather parameters
  private cur: WeatherTargetParams = { ...WEATHER_PRESETS.clear };
  private weatherMode: WeatherMode = 'auto';
  private autoTimer = 0;
  private autoIndex = 0;
  private livePollTimer = 0;
  private lastSkyTime = -1;
  private lastSkyTurbidity = -1;

  // Zero-GC reusable scratch vectors & colors (zero heap allocations inside render loop!)
  private readonly tmpSunVec = new THREE.Vector3();
  private readonly tmpMoonVec = new THREE.Vector3();
  private readonly tmpSkySunVec = new THREE.Vector3();
  private readonly tmpWorldUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpLightRight = new THREE.Vector3();
  private readonly tmpLightUp = new THREE.Vector3();
  private readonly tmpSunWarmth = new THREE.Color();
  private readonly tmpCloudTint = new THREE.Color();
  private readonly tmpFogColor = new THREE.Color();

  private readonly cDayFog = new THREE.Color(0x8bbbe0);
  private readonly cSunsetFog = new THREE.Color(0xd99672);
  private readonly cNightFog = new THREE.Color(0x0b1522);
  private readonly cStormFog = new THREE.Color(0x2a3644);
  private readonly cSunDay = new THREE.Color(0xfff4e2);
  private readonly cSunSet = new THREE.Color(0xff944d);
  private readonly cWaterStorm = new THREE.Color(0x1b303e);
  private readonly cWaterNight = new THREE.Color(0x04111e);
  private readonly cHemiSet = new THREE.Color(0xe09f78);
  private readonly cHemiNight = new THREE.Color(0x1e324c);
  private readonly cGroundNight = new THREE.Color(0x111824);
  private readonly cCloudDay = new THREE.Color(0xf5f8fc);
  private readonly cCloudSet = new THREE.Color(0xf2ad85);
  private readonly cCloudStorm = new THREE.Color(0x4b5664);
  private readonly cCloudNight = new THREE.Color(0x182230);
  private readonly cSkyDayRefl = new THREE.Color(0x4b8ec9);
  private readonly cSkySetRefl = new THREE.Color(0xd47d56);
  private readonly cSkyNightRefl = new THREE.Color(0x0d1b2d);
  private readonly cFlashFog = new THREE.Color(0x9ec0e6);

  constructor(
    scene: THREE.Scene,
    assets: AssetManager,
    onThunder: (distNorm: number) => void
  ) {
    this.scene = scene;
    this.assets = assets;
    this.onThunder = onThunder;

    // 1. Atmospheric Sky Shader (fits cleanly inside camera.far = 1400 for crisp depth precision)
    this.sky = new Sky();
    this.sky.scale.setScalar(1250);
    this.sky.matrixAutoUpdate = false;
    this.sky.updateMatrix();
    scene.add(this.sky);
    const skyUniforms = this.sky.material.uniforms;
    skyUniforms['mieCoefficient'].value = 0.005;
    skyUniforms['mieDirectionalG'].value = 0.82;

    // 2. Exponential Atmospheric Fog
    this.fog = new THREE.FogExp2(0x8bbbe0, 0.0011);
    scene.fog = this.fog;

    // 3. Strictly ONE shadow-casting light (Sun DirectionalLight) with tight ±55m texel-snapped frustum
    this.hemiLight = new THREE.HemisphereLight(0x8dc2eb, 0x695e4f, 1.3);
    scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff4e2, 4.8);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(1024, 1024);
    this.sunLight.shadow.camera.near = 4;
    this.sunLight.shadow.camera.far = 200;
    const d = 55;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0006;
    this.sunLight.shadow.normalBias = 0.04;
    scene.add(this.sunLight);
    scene.add(this.sunLight.target);

    this.moonLight = new THREE.DirectionalLight(0x8db2dc, 0.0);
    this.moonLight.castShadow = false;
    scene.add(this.moonLight);
    scene.add(this.moonLight.target);

    this.lightningLight = new THREE.DirectionalLight(0xdceeff, 0.0);
    this.lightningLight.castShadow = false;
    this.lightningLight.position.set(25, 95, 130);
    scene.add(this.lightningLight);

    // 4. Starry Night Sky Dome & 3D Moon (hidden during daytime for 0 draw calls!)
    const { points, material } = this.createStarfield();
    this.starPoints = points;
    this.starMat = material;
    this.starPoints.visible = false;
    scene.add(this.starPoints);

    this.moonMat = new THREE.MeshBasicMaterial({
      color: 0xeef5ff,
      transparent: true,
      opacity: 0,
      fog: false,
    });
    this.moonMesh = new THREE.Mesh(new THREE.SphereGeometry(22, 14, 14), this.moonMat);
    this.moonMesh.visible = false;
    scene.add(this.moonMesh);

    // 5. Drifting Atmospheric Cloud Layer (1 single InstancedMesh draw call!)
    this.buildInstancedCloudLayer();

    // 6. GPU Wind-Slanted Rain Particle Streaks
    this.buildRainSystem(3800);

    // 7. Procedural Branching 3D Lightning Bolts
    this.lightningBoltMat = new THREE.LineBasicMaterial({
      color: 0xe8f4ff,
      transparent: true,
      opacity: 0,
      fog: false,
    });
    this.lightningBoltGroup.visible = false;
    scene.add(this.lightningBoltGroup);
  }

  public setQuality(quality: QualityPreset): void {
    if (quality === 'low') {
      this.sunLight.castShadow = false;
      this.rebuildRainCount(1800);
    } else if (quality === 'medium') {
      this.sunLight.castShadow = true;
      this.updateShadowMapSize(1024);
      this.rebuildRainCount(3400);
    } else if (quality === 'high') {
      this.sunLight.castShadow = true;
      this.updateShadowMapSize(1024);
      this.rebuildRainCount(5200);
    } else {
      this.sunLight.castShadow = true;
      this.updateShadowMapSize(1536);
      this.rebuildRainCount(7500);
    }
  }

  private updateShadowMapSize(size: number): void {
    if (this.sunLight.shadow.mapSize.x === size) return;
    this.sunLight.shadow.mapSize.set(size, size);
    this.sunLight.shadow.map?.dispose();
    this.sunLight.shadow.map = null;
  }

  public setWeatherMode(mode: WeatherMode, onStatusUpdate?: (label: string) => void): void {
    this.weatherMode = mode;
    if (mode === 'auto') {
      this.activePreset = AUTO_SEQUENCE[this.autoIndex % AUTO_SEQUENCE.length];
      this.statusLabel = `Dynamic · ${this.capitalize(this.activePreset)}`;
      onStatusUpdate?.(this.statusLabel);
    } else if (mode === 'live') {
      this.statusLabel = 'Syncing Open-Meteo…';
      onStatusUpdate?.(this.statusLabel);
      this.fetchLiveWeather(onStatusUpdate);
    } else {
      this.activePreset = mode;
      this.statusLabel = `Manual · ${this.capitalize(mode)}`;
      if (mode === 'thunderstorm') {
        // Trigger an early dramatic lightning flash within ~1.0s so user immediately experiences thunderstorm!
        this.lightningTimer = 0.85;
      }
      onStatusUpdate?.(this.statusLabel);
    }
  }

  public forceLightningStrike(): void {
    this.spawnLightningStrike();
  }

  public update(
    dt: number,
    timeOfDay: number,
    cameraPos: THREE.Vector3,
    playerPos: THREE.Vector3,
    onStatusUpdate?: (label: string) => void
  ): void {
    // 1. Dynamic Auto-Weather or Live Weather periodic progression
    if (this.weatherMode === 'auto') {
      this.autoTimer += dt;
      if (this.autoTimer > 52.0) {
        this.autoTimer = 0;
        this.autoIndex = (this.autoIndex + 1) % AUTO_SEQUENCE.length;
        this.activePreset = AUTO_SEQUENCE[this.autoIndex];
        this.statusLabel = `Dynamic · ${this.capitalize(this.activePreset)}`;
        onStatusUpdate?.(this.statusLabel);
      }
    } else if (this.weatherMode === 'live') {
      this.livePollTimer += dt;
      if (this.livePollTimer > 300.0) {
        this.livePollTimer = 0;
        this.fetchLiveWeather(onStatusUpdate);
      }
    }

    // 2. Smoothly transition all weather state parameters
    const target = WEATHER_PRESETS[this.activePreset];
    const blend = Math.min(1, dt * 1.45);
    this.cur.cloudCover = THREE.MathUtils.lerp(this.cur.cloudCover, target.cloudCover, blend);
    this.cur.fogDensity = THREE.MathUtils.lerp(this.cur.fogDensity, target.fogDensity, blend);
    this.cur.rainIntensity = THREE.MathUtils.lerp(this.cur.rainIntensity, target.rainIntensity, blend);
    this.cur.wetness = THREE.MathUtils.lerp(this.cur.wetness, target.wetness, blend);
    this.cur.windStrength = THREE.MathUtils.lerp(this.cur.windStrength, target.windStrength, blend);
    this.cur.turbidity = THREE.MathUtils.lerp(this.cur.turbidity, target.turbidity, blend);
    this.cur.rayleigh = THREE.MathUtils.lerp(this.cur.rayleigh, target.rayleigh, blend);
    this.cur.sunDimming = THREE.MathUtils.lerp(this.cur.sunDimming, target.sunDimming, blend);

    this.windStrength = this.cur.windStrength;
    this.rainIntensity = this.cur.rainIntensity;
    this.wetness = this.cur.wetness;

    // Update wet roads/sidewalks roughness & reflections
    this.assets.setWetness(this.cur.wetness);

    // 3. Solar & Lunar Orbital Mechanics over the Ocean (+Z is South) — Zero-GC!
    const hourAngle = ((timeOfDay - 6.0) / 24.0) * Math.PI * 2;
    const sunElev = Math.sin(hourAngle) * 1.08;
    const sunAzim = Math.cos(hourAngle);

    const sunY = Math.sin(sunElev);
    const horizR = Math.cos(sunElev);
    const sunX = sunAzim * horizR;
    const sunZ = (0.52 + 0.48 * Math.max(0, Math.sin(hourAngle))) * horizR;
    this.tmpSunVec.set(sunX, sunY, sunZ).normalize();
    this.tmpMoonVec.set(-sunX * 0.85, Math.max(0.18, -sunY + 0.25), 0.72).normalize();

    // Throttle Sky shader uniform updates (only write when time or turbidity noticeably shifts)
    if (
      Math.abs(timeOfDay - this.lastSkyTime) > 0.002 ||
      Math.abs(this.cur.turbidity - this.lastSkyTurbidity) > 0.02
    ) {
      this.lastSkyTime = timeOfDay;
      this.lastSkyTurbidity = this.cur.turbidity;
      const skyUniforms = this.sky.material.uniforms;
      skyUniforms['turbidity'].value = this.cur.turbidity;
      skyUniforms['rayleigh'].value = this.cur.rayleigh;
      this.tmpSkySunVec.copy(this.tmpSunVec);
      this.tmpSkySunVec.y = Math.max(-0.065, this.tmpSkySunVec.y);
      this.tmpSkySunVec.normalize();
      skyUniforms['sunPosition'].value.copy(this.tmpSkySunVec);
    }

    // Compute smooth day / dusk / night weights
    const dayFactor = THREE.MathUtils.smoothstep(sunY, -0.04, 0.22);
    const sunsetFactor =
      THREE.MathUtils.smoothstep(sunY, -0.08, 0.06) *
      (1.0 - THREE.MathUtils.smoothstep(sunY, 0.08, 0.34));
    this.nightFactor = 1.0 - THREE.MathUtils.smoothstep(sunY, -0.09, 0.08);

    const stormDuskBoost = (1.0 - this.cur.sunDimming) * 0.42;
    const effectiveLampFactor = THREE.MathUtils.clamp(
      Math.max(this.nightFactor, stormDuskBoost > 0.32 ? 0.55 : 0),
      0,
      1
    );
    this.assets.setNightFactor(effectiveLampFactor);

    // 4. Texel-Snapped Single Shadow-Casting Sun Light (eliminates shadow edge shimmer while walking)
    const shadowSpan = 110.0; // ±55m ortho frustum
    const shadowMapRes = Math.max(256, this.sunLight.shadow.mapSize.x);
    const texelSize = shadowSpan / shadowMapRes;

    if (Math.abs(this.tmpSunVec.y) > 0.98) {
      this.tmpWorldUp.set(0, 0, 1);
    } else {
      this.tmpWorldUp.set(0, 1, 0);
    }
    this.tmpLightRight.crossVectors(this.tmpWorldUp, this.tmpSunVec).normalize();
    this.tmpLightUp.crossVectors(this.tmpSunVec, this.tmpLightRight).normalize();

    const projRight = Math.round(playerPos.dot(this.tmpLightRight) / texelSize) * texelSize;
    const projUp = Math.round(playerPos.dot(this.tmpLightUp) / texelSize) * texelSize;
    const projFwd = playerPos.dot(this.tmpSunVec);

    this.sunLight.target.position
      .set(0, 0, 0)
      .addScaledVector(this.tmpLightRight, projRight)
      .addScaledVector(this.tmpLightUp, projUp)
      .addScaledVector(this.tmpSunVec, projFwd);
    this.sunLight.target.updateMatrixWorld();

    this.sunLight.position
      .copy(this.tmpSunVec)
      .multiplyScalar(95)
      .add(this.sunLight.target.position);

    this.tmpSunWarmth.copy(this.cSunDay).lerp(this.cSunSet, sunsetFactor);
    this.sunLight.color.copy(this.tmpSunWarmth);
    this.sunLight.intensity = dayFactor * 5.2 * this.cur.sunDimming;

    this.moonLight.target.position.set(playerPos.x, playerPos.y, playerPos.z);
    this.moonLight.target.updateMatrixWorld();
    this.moonLight.position
      .copy(this.tmpMoonVec)
      .multiplyScalar(95)
      .add(this.moonLight.target.position);
    this.moonLight.intensity = this.nightFactor * 1.15 * (0.4 + 0.6 * this.cur.sunDimming);

    // Starfield & Moon (hidden completely in daylight for 0 draw calls!)
    const clearSkyVis = Math.max(0, 1.0 - this.cur.cloudCover * 0.92);
    const showNightSky = this.nightFactor > 0.02;
    this.starPoints.visible = showNightSky && clearSkyVis > 0.05;
    if (this.starPoints.visible) {
      this.starPoints.position.set(cameraPos.x, 0, cameraPos.z);
      this.starPoints.rotation.y = timeOfDay * 0.04;
      this.starMat.opacity = this.nightFactor * clearSkyVis * 0.95;
    }

    this.moonMesh.visible = showNightSky;
    if (showNightSky) {
      this.moonMesh.position
        .copy(this.tmpMoonVec)
        .multiplyScalar(1080);
      this.moonMesh.position.x += cameraPos.x;
      this.moonMesh.position.z += cameraPos.z;
      this.moonMat.opacity = this.nightFactor * Math.max(0.15, clearSkyVis);
    }

    // Water specular direction & tint + Lightweight Ocean sky/horizon reflection colors
    if (this.nightFactor > 0.65) {
      this.sunDirection.copy(this.tmpMoonVec);
      this.waterSunColor.setHex(0xa8cef0).multiplyScalar(0.85 * Math.max(0.25, clearSkyVis));
    } else {
      this.sunDirection.copy(this.tmpSunVec);
      this.waterSunColor.copy(this.tmpSunWarmth).multiplyScalar(0.55 + 0.65 * this.cur.sunDimming);
    }

    this.deepWaterColor
      .setHex(0x094a68)
      .lerp(this.cWaterStorm, 1.0 - this.cur.sunDimming)
      .lerp(this.cWaterNight, this.nightFactor * 0.85);

    this.skyReflColor
      .copy(this.cSkyDayRefl)
      .lerp(this.cSkySetRefl, sunsetFactor * 0.72)
      .lerp(this.cStormFog, (1.0 - this.cur.sunDimming) * 0.75)
      .lerp(this.cSkyNightRefl, this.nightFactor * 0.92);

    // Hemisphere ambient & HDRI environment intensity (zero PMREM calls!)
    this.hemiLight.color
      .setHex(0x8dc2eb)
      .lerp(this.cHemiSet, sunsetFactor * 0.65)
      .lerp(this.cHemiNight, this.nightFactor);
    this.hemiLight.groundColor
      .setHex(0x695e4f)
      .lerp(this.cGroundNight, this.nightFactor);
    this.hemiLight.intensity =
      THREE.MathUtils.lerp(0.62, 1.52, dayFactor) * (0.55 + 0.45 * this.cur.sunDimming);

    this.scene.environmentIntensity =
      THREE.MathUtils.lerp(0.32, 1.22, dayFactor) * (0.45 + 0.55 * this.cur.sunDimming);

    // 5. Update Atmospheric Fog Color & Density
    this.tmpFogColor
      .copy(this.cDayFog)
      .lerp(this.cSunsetFog, sunsetFactor * 0.78)
      .lerp(this.cStormFog, (1.0 - this.cur.sunDimming) * 0.78)
      .lerp(this.cNightFog, this.nightFactor * 0.9);
    this.fog.color.copy(this.tmpFogColor);
    this.fog.density = this.cur.fogDensity;
    this.fogColor.copy(this.tmpFogColor);
    this.fogDensity = this.cur.fogDensity;
    this.horizonReflColor.copy(this.tmpFogColor);

    // 6. Drift Single-Draw-Call Instanced Cloud Layer
    this.cloudDriftX = (this.cloudDriftX + dt * (2.6 + this.cur.windStrength * 6.5)) % 400;
    this.cloudInst.position.set(
      cameraPos.x * 0.85 + this.cloudDriftX - 200,
      0,
      cameraPos.z * 0.85
    );
    this.cloudMat.opacity = this.cur.cloudCover * 0.68;
    this.tmpCloudTint
      .copy(this.cCloudDay)
      .lerp(this.cCloudSet, sunsetFactor * 0.75)
      .lerp(this.cCloudStorm, (1.0 - this.cur.sunDimming) * 0.8)
      .lerp(this.cCloudNight, this.nightFactor * 0.82);
    this.cloudMat.color.copy(this.tmpCloudTint);
    this.cloudInst.visible = this.cloudMat.opacity > 0.02;

    // 7. Update GPU Wind-Driven Rain Streaks around Camera
    this.updateRainParticles(dt, cameraPos);

    // 8. Thunderstorm Lightning Flashes & Branching Sky Bolts
    this.updateThunderstormLightning(dt, target.thunderEnabled, cameraPos);
  }

  private createStarfield(): { points: THREE.Points; material: THREE.PointsMaterial } {
    const count = 900;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const tmpC = new THREE.Color();
    for (let i = 0; i < count; i++) {
      const theta = rand() * Math.PI * 2;
      const phi = Math.acos(0.06 + rand() * 0.94);
      const r = 1150;
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = r * Math.cos(phi);
      positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);

      const temp = rand();
      tmpC.setHex(temp < 0.25 ? 0xcadfff : temp < 0.75 ? 0xfafcff : 0xffe6c7);
      const b = 0.55 + rand() * 0.45;
      colors[i * 3] = tmpC.r * b;
      colors[i * 3 + 1] = tmpC.g * b;
      colors[i * 3 + 2] = tmpC.b * b;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.PointsMaterial({
      size: 2.5,
      sizeAttenuation: false,
      vertexColors: true,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geo, material);
    points.frustumCulled = false;
    return { points, material };
  }

  private buildInstancedCloudLayer(): void {
    let seed = 9001;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    const count = 32;
    const planeGeo = new THREE.PlaneGeometry(1, 1);
    planeGeo.rotateX(Math.PI * 0.5); // Face downward toward coastal town & camera

    this.cloudMat = new THREE.MeshBasicMaterial({
      map: this.assets.cloudTexture,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      fog: true,
      side: THREE.DoubleSide,
    });

    this.cloudInst = new THREE.InstancedMesh(planeGeo, this.cloudMat, count);
    this.cloudInst.frustumCulled = false;
    this.cloudInst.castShadow = false;
    this.cloudInst.receiveShadow = false;

    const m = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);

    for (let i = 0; i < count; i++) {
      const bx = (rand() - 0.5) * 1400;
      const bz = (rand() - 0.35) * 1200;
      const by = 145 + rand() * 85;
      const w = 180 + rand() * 230;
      pos.set(bx, by, bz);
      quat.setFromAxisAngle(up, rand() * Math.PI * 2);
      scale.set(w, 1, w * 0.65);
      m.compose(pos, quat, scale);
      this.cloudInst.setMatrixAt(i, m);
    }
    this.cloudInst.instanceMatrix.needsUpdate = true;
    this.scene.add(this.cloudInst);
  }

  private buildRainSystem(count: number): void {
    this.maxRainCount = count;
    const positions = new Float32Array(count * 6);
    this.rainSeeds = new Float32Array(count * 4);

    for (let i = 0; i < count; i++) {
      this.rainSeeds[i * 4] = (Math.random() - 0.5) * 64;
      this.rainSeeds[i * 4 + 1] = Math.random() * 32;
      this.rainSeeds[i * 4 + 2] = (Math.random() - 0.5) * 64;
      this.rainSeeds[i * 4 + 3] = 19.0 + Math.random() * 9.0;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    if (!this.rainMat) {
      this.rainMat = new THREE.LineBasicMaterial({
        color: 0xc9def2,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
    }

    if (this.rainSegments) {
      this.scene.remove(this.rainSegments);
      this.rainSegments.geometry.dispose();
    }

    this.rainSegments = new THREE.LineSegments(geo, this.rainMat);
    this.rainSegments.frustumCulled = false;
    this.rainSegments.visible = false;
    this.scene.add(this.rainSegments);
  }

  private rebuildRainCount(count: number): void {
    if (count === this.maxRainCount) return;
    this.buildRainSystem(count);
  }

  private updateRainParticles(dt: number, cameraPos: THREE.Vector3): void {
    if (this.cur.rainIntensity <= 0.015) {
      this.rainSegments.visible = false;
      return;
    }
    this.rainSegments.visible = true;
    this.rainMat.opacity = this.cur.rainIntensity * 0.44;

    const windX = this.cur.windStrength * 5.8;
    const windZ = -this.cur.windStrength * 2.4;
    const streakScale = 0.036 + this.cur.rainIntensity * 0.018;

    const posAttr = this.rainSegments.geometry.attributes.position as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    const activeDrops = Math.floor(this.maxRainCount * this.cur.rainIntensity);
    const camX = cameraPos.x;
    const camY = cameraPos.y;
    const camZ = cameraPos.z;

    for (let i = 0; i < this.maxRainCount; i++) {
      const i6 = i * 6;
      if (i >= activeDrops) {
        arr[i6 + 1] = arr[i6 + 4] = -999;
        continue;
      }

      const i4 = i * 4;
      const fallSpeed = this.rainSeeds[i4 + 3];
      let rx = this.rainSeeds[i4] + windX * dt;
      let ry = this.rainSeeds[i4 + 1] - fallSpeed * dt;
      let rz = this.rainSeeds[i4 + 2] + windZ * dt;

      if (ry < -4) ry += 32;
      if (rx > 32) rx -= 64;
      else if (rx < -32) rx += 64;
      if (rz > 32) rz -= 64;
      else if (rz < -32) rz += 64;

      this.rainSeeds[i4] = rx;
      this.rainSeeds[i4 + 1] = ry;
      this.rainSeeds[i4 + 2] = rz;

      const wx = camX + rx;
      const wy = camY + ry;
      const wz = camZ + rz;

      arr[i6] = wx;
      arr[i6 + 1] = wy;
      arr[i6 + 2] = wz;

      arr[i6 + 3] = wx - windX * streakScale;
      arr[i6 + 4] = wy + fallSpeed * streakScale;
      arr[i6 + 5] = wz - windZ * streakScale;
    }

    posAttr.needsUpdate = true;
  }

  private updateThunderstormLightning(
    dt: number,
    thunderEnabled: boolean,
    cameraPos: THREE.Vector3
  ): void {
    if (thunderEnabled) {
      this.lightningTimer -= dt;
      if (this.lightningTimer <= 0) {
        this.spawnLightningStrike();
        this.lightningTimer = 3.6 + Math.random() * 5.8;
      }
    }

    if (this.lightningFlashAge < 0.45) {
      this.lightningFlashAge += dt;
      const t = this.lightningFlashAge;
      const pulse1 = Math.exp(-t * 24.0);
      const pulse2 = t > 0.09 ? Math.exp(-(t - 0.09) * 28.0) * 0.78 : 0;
      const flash = Math.min(1, pulse1 + pulse2) * this.lightningFlashIntensity;

      this.lightningBoltGroup.visible = true;
      this.lightningLight.intensity = flash * 7.5;
      this.lightningBoltMat.opacity = Math.min(1, flash * 1.25);
      this.hemiLight.intensity += flash * 2.2;
      this.fog.color.lerp(this.cFlashFog, flash * 0.55);
      this.fogColor.copy(this.fog.color);

      this.lightningLight.target.position.set(cameraPos.x, 0, cameraPos.z);
    } else {
      if (this.lightningLight.intensity !== 0) this.lightningLight.intensity = 0;
      if (this.lightningBoltGroup.visible) {
        this.lightningBoltMat.opacity = 0;
        this.lightningBoltGroup.visible = false;
      }
    }
  }

  private spawnLightningStrike(): void {
    this.lightningFlashAge = 0;
    this.lightningFlashIntensity = 0.85 + Math.random() * 0.35;

    const strikeX = (Math.random() - 0.5) * 220;
    const strikeZ = 140 + Math.random() * 190; // Dramatic bolt over the open ocean horizon!
    this.lightningLight.position.set(strikeX, 125, strikeZ);

    // Build procedural branching 3D lightning bolt geometry
    if (this.lightningBoltMesh) {
      this.lightningBoltGroup.remove(this.lightningBoltMesh);
      this.lightningBoltMesh.geometry.dispose();
    }

    const verts: number[] = [];
    const addBranch = (
      x0: number,
      y0: number,
      z0: number,
      x1: number,
      y1: number,
      z1: number,
      segs: number,
      jitter: number,
      depth: number
    ) => {
      let px = x0;
      let py = y0;
      let pz = z0;
      for (let i = 1; i <= segs; i++) {
        const f = i / segs;
        const nx =
          THREE.MathUtils.lerp(x0, x1, f) + (i < segs ? (Math.random() - 0.5) * jitter : 0);
        const ny = THREE.MathUtils.lerp(y0, y1, f);
        const nz =
          THREE.MathUtils.lerp(z0, z1, f) + (i < segs ? (Math.random() - 0.5) * jitter * 0.6 : 0);
        verts.push(px, py, pz, nx, ny, nz);

        if (depth < 2 && i > 2 && i < segs - 1 && Math.random() < 0.34) {
          const bx = nx + (Math.random() - 0.5) * 42;
          const by = ny - (18 + Math.random() * 26);
          const bz = nz + (Math.random() - 0.5) * 20;
          addBranch(nx, ny, nz, bx, Math.max(2, by), bz, 5, jitter * 0.55, depth + 1);
        }
        px = nx;
        py = ny;
        pz = nz;
      }
    };

    addBranch(strikeX, 145, strikeZ, strikeX + (Math.random() - 0.5) * 26, 0, strikeZ, 14, 9.5, 0);

    const boltGeo = new THREE.BufferGeometry();
    boltGeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    this.lightningBoltMesh = new THREE.LineSegments(boltGeo, this.lightningBoltMat);
    this.lightningBoltMesh.frustumCulled = false;
    this.lightningBoltGroup.add(this.lightningBoltMesh);

    const distNorm = THREE.MathUtils.clamp((strikeZ - 120) / 240, 0.15, 0.95);
    this.onThunder(distNorm);
  }

  private async fetchLiveWeather(onStatusUpdate?: (label: string) => void): Promise<void> {
    let lat = 36.6002; // Coastal Monterey / Mediterranean fallback if geolocation denied
    let lon = -121.8947;

    if ('geolocation' in navigator) {
      try {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            timeout: 4500,
            maximumAge: 300000,
          });
        });
        lat = pos.coords.latitude;
        lon = pos.coords.longitude;
      } catch {
        // Gracefully use scenic coastal default coordinates
      }
    }

    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(
        3
      )}&longitude=${lon.toFixed(3)}&current=weather_code,wind_speed_10m`;
      const res = await fetch(url);
      if (!res.ok) throw new Error('Open-Meteo HTTP ' + res.status);
      const data = (await res.json()) as {
        current?: { weather_code?: number; wind_speed_10m?: number };
      };
      const code = data.current?.weather_code ?? 0;
      const mapped = this.mapWmoCodeToPreset(code);
      if (this.weatherMode === 'live') {
        this.activePreset = mapped;
        this.statusLabel = `Live · ${this.capitalize(mapped)}`;
        onStatusUpdate?.(this.statusLabel);
      }
    } catch {
      if (this.weatherMode === 'live') {
        this.statusLabel = `Live Fallback · ${this.capitalize(this.activePreset)}`;
        onStatusUpdate?.(this.statusLabel);
      }
    }
  }

  private mapWmoCodeToPreset(code: number): WeatherPreset {
    if (code >= 95) return 'thunderstorm';
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 86)) return 'rain';
    if (code === 45 || code === 48) return 'fog';
    if (code >= 1 && code <= 3) return 'cloudy';
    return 'clear';
  }

  private capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
}
