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
  public readonly deepWaterColor = new THREE.Color(0x0b4c68);

  public nightFactor = 0;
  public windStrength = 0.18;
  public rainIntensity = 0;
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

  private readonly cloudGroup = new THREE.Group();
  private readonly cloudSprites: { sprite: THREE.Sprite; baseX: number; baseZ: number; speed: number }[] = [];

  private rainSegments!: THREE.LineSegments;
  private rainMat!: THREE.LineBasicMaterial;
  private rainSeeds!: Float32Array;
  private maxRainCount = 7000;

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

  // Reusable colors to avoid GC pressure
  private readonly cDayFog = new THREE.Color(0x8bbbe0);
  private readonly cSunsetFog = new THREE.Color(0xd99672);
  private readonly cNightFog = new THREE.Color(0x0b1522);
  private readonly cStormFog = new THREE.Color(0x2a3644);
  private readonly tmpFogColor = new THREE.Color();

  constructor(
    scene: THREE.Scene,
    assets: AssetManager,
    onThunder: (distNorm: number) => void
  ) {
    this.scene = scene;
    this.assets = assets;
    this.onThunder = onThunder;

    // 1. Atmospheric Sky Shader
    this.sky = new Sky();
    this.sky.scale.setScalar(4500);
    scene.add(this.sky);
    const skyUniforms = this.sky.material.uniforms;
    skyUniforms['mieCoefficient'].value = 0.005;
    skyUniforms['mieDirectionalG'].value = 0.82;

    // 2. Exponential Atmospheric Fog
    this.fog = new THREE.FogExp2(0xb8d3e8, 0.0012);
    scene.fog = this.fog;

    // 3. Solar, Lunar, Hemisphere & Lightning Lights
    this.hemiLight = new THREE.HemisphereLight(0x9ec8eb, 0x5c5346, 0.72);
    scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff1dc, 2.6);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 220;
    const d = 68;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.00045;
    this.sunLight.shadow.normalBias = 0.025;
    scene.add(this.sunLight);
    scene.add(this.sunLight.target);

    this.moonLight = new THREE.DirectionalLight(0x8db2dc, 0.0);
    this.moonLight.castShadow = false;
    scene.add(this.moonLight);
    scene.add(this.moonLight.target);

    this.lightningLight = new THREE.DirectionalLight(0xdceeff, 0.0);
    this.lightningLight.position.set(25, 95, 130);
    scene.add(this.lightningLight);

    // 4. Starry Night Sky Dome & 3D Moon
    const { points, material } = this.createStarfield();
    this.starPoints = points;
    this.starMat = material;
    scene.add(this.starPoints);

    this.moonMat = new THREE.MeshBasicMaterial({
      color: 0xeef5ff,
      transparent: true,
      opacity: 0,
      fog: false,
    });
    this.moonMesh = new THREE.Mesh(new THREE.SphereGeometry(28, 20, 20), this.moonMat);
    scene.add(this.moonMesh);

    // 5. Drifting Atmospheric Clouds
    this.buildCloudLayer();
    scene.add(this.cloudGroup);

    // 6. GPU Wind-Slanted Rain Particle Streaks
    this.buildRainSystem(7000);

    // 7. Procedural Branching 3D Lightning Bolts
    this.lightningBoltMat = new THREE.LineBasicMaterial({
      color: 0xe8f4ff,
      transparent: true,
      opacity: 0,
      fog: false,
    });
    scene.add(this.lightningBoltGroup);
  }

  public setQuality(quality: QualityPreset): void {
    if (quality === 'low') {
      this.sunLight.castShadow = false;
      this.rebuildRainCount(3200);
    } else if (quality === 'high') {
      this.sunLight.castShadow = true;
      this.sunLight.shadow.mapSize.set(2048, 2048);
      this.sunLight.shadow.map?.dispose();
      this.sunLight.shadow.map = null;
      this.rebuildRainCount(7000);
    } else {
      this.sunLight.castShadow = true;
      this.sunLight.shadow.mapSize.set(3072, 3072);
      this.sunLight.shadow.map?.dispose();
      this.sunLight.shadow.map = null;
      this.rebuildRainCount(11000);
    }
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

    // Update wet roads/sidewalks roughness & reflections
    this.assets.setWetness(this.cur.wetness);

    // 3. Solar & Lunar Orbital Mechanics over the Ocean (+Z is South)
    // At 06:00 sunrise in East (+X), 12:00 high over Southern Sea (+Z), 18:00 sunset over West-Southwest Sea (-X/+Z)
    const hourAngle = ((timeOfDay - 6.0) / 24.0) * Math.PI * 2;
    const sunElev = Math.sin(hourAngle) * 1.08; // radians, max ~62°
    const sunAzim = Math.cos(hourAngle);

    const sunY = Math.sin(sunElev);
    const horizR = Math.cos(sunElev);
    // Arc over +Z (Southern ocean) so sunrise, midday, and sunset reflect across the water!
    const sunX = sunAzim * horizR;
    const sunZ = (0.52 + 0.48 * Math.max(0, Math.sin(hourAngle))) * horizR;
    const sunVec = new THREE.Vector3(sunX, sunY, sunZ).normalize();

    const moonVec = new THREE.Vector3(-sunX * 0.85, Math.max(0.18, -sunY + 0.25), 0.72).normalize();

    // Update Three.js Sky uniforms
    const skyUniforms = this.sky.material.uniforms;
    skyUniforms['turbidity'].value = this.cur.turbidity;
    skyUniforms['rayleigh'].value = this.cur.rayleigh;
    // Clamp sky shader sun slightly above -0.06 so night horizon retains a realistic deep twilight navy
    const skySunVec = sunVec.clone();
    skySunVec.y = Math.max(-0.065, skySunVec.y);
    skySunVec.normalize();
    skyUniforms['sunPosition'].value.copy(skySunVec);

    // Compute smooth day / dusk / night weights
    const dayFactor = THREE.MathUtils.smoothstep(sunY, -0.04, 0.22);
    const sunsetFactor =
      THREE.MathUtils.smoothstep(sunY, -0.08, 0.06) *
      (1.0 - THREE.MathUtils.smoothstep(sunY, 0.08, 0.34));
    this.nightFactor = 1.0 - THREE.MathUtils.smoothstep(sunY, -0.09, 0.08);

    // Activate automatic night streetlights & glowing building windows!
    // Also turn on subtle warm interior/lamp glow during dark heavy thunderstorms!
    const stormDuskBoost = (1.0 - this.cur.sunDimming) * 0.42;
    const effectiveLampFactor = THREE.MathUtils.clamp(
      Math.max(this.nightFactor, stormDuskBoost > 0.32 ? 0.55 : 0),
      0,
      1
    );
    this.assets.setNightFactor(effectiveLampFactor);

    // 4. Update Directional Sun, Moon & Hemisphere Lighting
    const snapX = Math.round(playerPos.x * 0.5) * 2;
    const snapZ = Math.round(playerPos.z * 0.5) * 2;
    this.sunLight.target.position.set(snapX, playerPos.y, snapZ);
    this.sunLight.position
      .copy(sunVec)
      .multiplyScalar(110)
      .add(this.sunLight.target.position);

    const sunWarmth = new THREE.Color(0xfff4e2).lerp(new THREE.Color(0xff944d), sunsetFactor);
    this.sunLight.color.copy(sunWarmth);
    this.sunLight.intensity = dayFactor * 5.2 * this.cur.sunDimming;

    this.moonLight.target.position.set(snapX, playerPos.y, snapZ);
    this.moonLight.position
      .copy(moonVec)
      .multiplyScalar(100)
      .add(this.moonLight.target.position);
    this.moonLight.intensity = this.nightFactor * 1.15 * (0.4 + 0.6 * this.cur.sunDimming);

    // Moon visual sphere & Starfield visibility (occluded naturally by clouds/fog)
    const clearSkyVis = Math.max(0, 1.0 - this.cur.cloudCover * 0.92);
    this.starPoints.position.set(cameraPos.x, 0, cameraPos.z);
    this.starPoints.rotation.y = timeOfDay * 0.04;
    this.starMat.opacity = this.nightFactor * clearSkyVis * 0.95;

    this.moonMesh.position
      .copy(moonVec)
      .multiplyScalar(1350)
      .add(new THREE.Vector3(cameraPos.x, 0, cameraPos.z));
    this.moonMat.opacity = this.nightFactor * Math.max(0.15, clearSkyVis);

    // Water specular direction & tint (tracks sun by day, silver moon by night!)
    if (this.nightFactor > 0.65) {
      this.sunDirection.copy(moonVec);
      this.waterSunColor.setHex(0xa8cef0).multiplyScalar(0.85 * Math.max(0.25, clearSkyVis));
    } else {
      this.sunDirection.copy(sunVec);
      this.waterSunColor.copy(sunWarmth).multiplyScalar(0.55 + 0.65 * this.cur.sunDimming);
    }

    this.deepWaterColor
      .setHex(0x094a68)
      .lerp(new THREE.Color(0x1b303e), 1.0 - this.cur.sunDimming)
      .lerp(new THREE.Color(0x04111e), this.nightFactor * 0.85);

    // Hemisphere ambient & HDRI environment intensity
    this.hemiLight.color
      .setHex(0x8dc2eb)
      .lerp(new THREE.Color(0xe09f78), sunsetFactor * 0.65)
      .lerp(new THREE.Color(0x1e324c), this.nightFactor);
    this.hemiLight.groundColor
      .setHex(0x695e4f)
      .lerp(new THREE.Color(0x111824), this.nightFactor);
    this.hemiLight.intensity = THREE.MathUtils.lerp(0.62, 1.52, dayFactor) * (0.55 + 0.45 * this.cur.sunDimming);

    this.scene.environmentIntensity = THREE.MathUtils.lerp(0.32, 1.22, dayFactor) * (0.45 + 0.55 * this.cur.sunDimming);

    // 5. Update Atmospheric Fog Color & Density
    this.tmpFogColor
      .copy(this.cDayFog)
      .lerp(this.cSunsetFog, sunsetFactor * 0.78)
      .lerp(this.cStormFog, (1.0 - this.cur.sunDimming) * 0.78)
      .lerp(this.cNightFog, this.nightFactor * 0.9);
    this.fog.color.copy(this.tmpFogColor);
    this.fog.density = this.cur.fogDensity;

    // 6. Drift Cloud Layer
    this.cloudGroup.position.set(cameraPos.x * 0.85, 0, cameraPos.z * 0.85);
    const cloudAlphaBase = this.cur.cloudCover * 0.72;
    const cloudTint = new THREE.Color(0xf5f8fc)
      .lerp(new THREE.Color(0xf2ad85), sunsetFactor * 0.75)
      .lerp(new THREE.Color(0x4b5664), (1.0 - this.cur.sunDimming) * 0.8)
      .lerp(new THREE.Color(0x182230), this.nightFactor * 0.82);

    for (const c of this.cloudSprites) {
      c.baseX += dt * c.speed * (0.5 + this.cur.windStrength * 2.2);
      if (c.baseX > 650) c.baseX = -650;
      c.sprite.position.x = c.baseX;
      const sm = c.sprite.material as THREE.SpriteMaterial;
      sm.opacity = cloudAlphaBase;
      sm.color.copy(cloudTint);
    }

    // 7. Update GPU Wind-Driven Rain Streaks around Camera
    this.updateRainParticles(dt, cameraPos);

    // 8. Thunderstorm Lightning Flashes & Branching Sky Bolts
    this.updateThunderstormLightning(dt, target.thunderEnabled, cameraPos);
  }

  private createStarfield(): { points: THREE.Points; material: THREE.PointsMaterial } {
    const count = 1600;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let i = 0; i < count; i++) {
      const theta = rand() * Math.PI * 2;
      const phi = Math.acos(0.06 + rand() * 0.94); // upper hemisphere above horizon
      const r = 1550;
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = r * Math.cos(phi);
      positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);

      const temp = rand();
      const c =
        temp < 0.25
          ? new THREE.Color(0xcadfff)
          : temp < 0.75
            ? new THREE.Color(0xfafcff)
            : new THREE.Color(0xffe6c7);
      const b = 0.55 + rand() * 0.45;
      colors[i * 3] = c.r * b;
      colors[i * 3 + 1] = c.g * b;
      colors[i * 3 + 2] = c.b * b;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.PointsMaterial({
      size: 2.6,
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

  private buildCloudLayer(): void {
    let seed = 9001;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let i = 0; i < 38; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.assets.cloudTexture,
        transparent: true,
        opacity: 0.1,
        depthWrite: false,
        fog: true,
      });
      const sprite = new THREE.Sprite(mat);
      const bx = (rand() - 0.5) * 1200;
      const bz = (rand() - 0.35) * 1100;
      const by = 135 + rand() * 95;
      const w = 160 + rand() * 220;
      sprite.position.set(bx, by, bz);
      sprite.scale.set(w, w * 0.42, 1);
      this.cloudGroup.add(sprite);
      this.cloudSprites.push({
        sprite,
        baseX: bx,
        baseZ: bz,
        speed: 3.2 + rand() * 4.5,
      });
    }
  }

  private buildRainSystem(count: number): void {
    this.maxRainCount = count;
    const positions = new Float32Array(count * 6); // 2 vertices per streak
    this.rainSeeds = new Float32Array(count * 4); // x, y, z, speed

    for (let i = 0; i < count; i++) {
      this.rainSeeds[i * 4] = (Math.random() - 0.5) * 68;
      this.rainSeeds[i * 4 + 1] = Math.random() * 34;
      this.rainSeeds[i * 4 + 2] = (Math.random() - 0.5) * 68;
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

    for (let i = 0; i < this.maxRainCount; i++) {
      const i6 = i * 6;
      if (i >= activeDrops) {
        arr[i6] = arr[i6 + 3] = 0;
        arr[i6 + 1] = arr[i6 + 4] = -999;
        arr[i6 + 2] = arr[i6 + 5] = 0;
        continue;
      }

      const i4 = i * 4;
      const fallSpeed = this.rainSeeds[i4 + 3];
      this.rainSeeds[i4] += windX * dt;
      this.rainSeeds[i4 + 1] -= fallSpeed * dt;
      this.rainSeeds[i4 + 2] += windZ * dt;

      if (this.rainSeeds[i4 + 1] < -4) {
        this.rainSeeds[i4 + 1] += 34;
      }
      if (this.rainSeeds[i4] > 34) this.rainSeeds[i4] -= 68;
      if (this.rainSeeds[i4] < -34) this.rainSeeds[i4] += 68;
      if (this.rainSeeds[i4 + 2] > 34) this.rainSeeds[i4 + 2] -= 68;
      if (this.rainSeeds[i4 + 2] < -34) this.rainSeeds[i4 + 2] += 68;

      const wx = cameraPos.x + this.rainSeeds[i4];
      const wy = cameraPos.y + this.rainSeeds[i4 + 1];
      const wz = cameraPos.z + this.rainSeeds[i4 + 2];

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
      // Realistic double-pulse lightning flicker envelope
      const t = this.lightningFlashAge;
      const pulse1 = Math.exp(-t * 24.0);
      const pulse2 = t > 0.09 ? Math.exp(-(t - 0.09) * 28.0) * 0.78 : 0;
      const flash = Math.min(1, pulse1 + pulse2) * this.lightningFlashIntensity;

      this.lightningLight.intensity = flash * 7.5;
      this.lightningBoltMat.opacity = Math.min(1, flash * 1.25);
      this.hemiLight.intensity += flash * 2.2;
      this.fog.color.lerp(new THREE.Color(0x9ec0e6), flash * 0.55);

      // Keep lightning shadow target near player
      this.lightningLight.target.position.set(cameraPos.x, 0, cameraPos.z);
    } else {
      this.lightningLight.intensity = 0;
      this.lightningBoltMat.opacity = 0;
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
