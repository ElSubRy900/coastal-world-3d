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
    turbidity: 2.2,
    rayleigh: 2.35,
    sunDimming: 1.0,
    thunderEnabled: false,
  },
  cloudy: {
    cloudCover: 0.68,
    fogDensity: 0.0024,
    rainIntensity: 0.0,
    wetness: 0.06,
    windStrength: 0.36,
    turbidity: 6.4,
    rayleigh: 1.55,
    sunDimming: 0.62,
    thunderEnabled: false,
  },
  fog: {
    cloudCover: 0.85,
    fogDensity: 0.0145,
    rainIntensity: 0.0,
    wetness: 0.42,
    windStrength: 0.22,
    turbidity: 9.2,
    rayleigh: 1.0,
    sunDimming: 0.36,
    thunderEnabled: false,
  },
  rain: {
    cloudCover: 0.92,
    fogDensity: 0.0058,
    rainIntensity: 0.68,
    wetness: 0.92,
    windStrength: 0.58,
    turbidity: 9.8,
    rayleigh: 0.9,
    sunDimming: 0.26,
    thunderEnabled: false,
  },
  thunderstorm: {
    cloudCover: 1.0,
    fogDensity: 0.0078,
    rainIntensity: 1.0,
    wetness: 1.0,
    windStrength: 0.95,
    turbidity: 11.2,
    rayleigh: 0.7,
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
  public readonly skyReflColor = new THREE.Color(0x5c96cb);
  public readonly horizonReflColor = new THREE.Color(0x9bc1de);
  public readonly fogColor = new THREE.Color(0x7baad2);
  public fogDensity = 0.0011;

  public nightFactor = 0;
  public recommendedExposure = 0.88;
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

  private readonly starDomeMesh: THREE.Mesh;
  private readonly starDomeMat: THREE.ShaderMaterial;
  private readonly moonGroup = new THREE.Group();
  private readonly moonMesh: THREE.Mesh;
  private readonly moonMat: THREE.MeshBasicMaterial;
  private readonly moonHaloMesh: THREE.Mesh;
  private readonly moonHaloMat: THREE.MeshBasicMaterial;

  private readonly cloudDomeMesh: THREE.Mesh;
  private readonly cloudDomeMat: THREE.ShaderMaterial;
  private skyElapsed = 0;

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
  private readonly tmpFogColor = new THREE.Color();

  private readonly cDayFog = new THREE.Color(0x7baad2);
  private readonly cSunsetFog = new THREE.Color(0xc98766);
  private readonly cNightFog = new THREE.Color(0x101c2d);
  private readonly cStormFog = new THREE.Color(0x2a3644);
  private readonly cSunDay = new THREE.Color(0xfff2de);
  private readonly cSunSet = new THREE.Color(0xff944d);
  private readonly cWaterStorm = new THREE.Color(0x1b303e);
  private readonly cWaterNight = new THREE.Color(0x061626);
  private readonly cHemiSet = new THREE.Color(0xd89974);
  private readonly cHemiNight = new THREE.Color(0x2d4268);
  private readonly cGroundNight = new THREE.Color(0x1a2334);
  private readonly cSkyDayRefl = new THREE.Color(0x4585c0);
  private readonly cSkySetRefl = new THREE.Color(0xc97650);
  private readonly cSkyNightRefl = new THREE.Color(0x16263d);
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
    skyUniforms['mieCoefficient'].value = 0.0032;
    skyUniforms['mieDirectionalG'].value = 0.80;
    skyUniforms['uSkyGain'] = { value: 0.44 };
    skyUniforms['uNightBlend'] = { value: 0.0 };
    // Calibrate Sky.js HDR radiance for our balanced 0.88-1.05 exposure (crisp blue midday sky + deep indigo starlit night!)
    this.sky.material.fragmentShader =
      `uniform float uSkyGain;\nuniform float uNightBlend;\n` +
      this.sky.material.fragmentShader.replace(
        'gl_FragColor = vec4( retColor, 1.0 );',
        `vec3 calibratedSky = retColor * uSkyGain;
        float skyElev = clamp( direction.y, 0.0, 1.0 );
        vec3 deepNightSky = mix( vec3( 0.014, 0.028, 0.056 ), vec3( 0.004, 0.009, 0.022 ), pow( skyElev, 0.55 ) );
        calibratedSky = mix( calibratedSky, deepNightSky, uNightBlend );
        gl_FragColor = vec4( calibratedSky, 1.0 );`
      );
    this.sky.material.needsUpdate = true;

    // 2. Exponential Atmospheric Fog
    this.fog = new THREE.FogExp2(0x7baad2, 0.0011);
    scene.fog = this.fog;

    // 3. Strictly ONE shadow-casting light (Sun DirectionalLight) with tight ±55m texel-snapped frustum
    this.hemiLight = new THREE.HemisphereLight(0x88bce4, 0x62574a, 0.60);
    scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff2de, 1.85);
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

    this.moonLight = new THREE.DirectionalLight(0xa8c6f0, 0.0);
    this.moonLight.castShadow = false;
    scene.add(this.moonLight);
    scene.add(this.moonLight.target);

    this.lightningLight = new THREE.DirectionalLight(0xdceeff, 0.0);
    this.lightningLight.castShadow = false;
    this.lightningLight.position.set(25, 95, 130);
    scene.add(this.lightningLight);

    // 4. Astronomical Starfield + Milky Way Shader Dome (1 draw call at night, 0 in daylight!)
    const starDome = this.createStarfieldMilkyWayDome();
    this.starDomeMesh = starDome.mesh;
    this.starDomeMat = starDome.material;
    this.starDomeMesh.visible = false;
    scene.add(this.starDomeMesh);

    // 5. Realistic Shaded Lunar Disc (mare & craters) + Soft Atmospheric Moonlit Glow Halo
    const lunarTex = this.createLunarSurfaceTexture();
    const moonGlowTex = this.createMoonHaloTexture();
    this.moonMat = new THREE.MeshBasicMaterial({
      map: lunarTex,
      color: 0xf4f7ff,
      transparent: true,
      opacity: 0,
      fog: false,
      depthWrite: false,
    });
    this.moonMesh = new THREE.Mesh(new THREE.SphereGeometry(26, 20, 20), this.moonMat);
    this.moonGroup.add(this.moonMesh);

    this.moonHaloMat = new THREE.MeshBasicMaterial({
      map: moonGlowTex,
      color: 0xaacbff,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.moonHaloMesh = new THREE.Mesh(new THREE.PlaneGeometry(195, 195), this.moonHaloMat);
    this.moonHaloMesh.position.z = -12;
    this.moonGroup.add(this.moonHaloMesh);
    this.moonGroup.visible = false;
    scene.add(this.moonGroup);

    // 6. Realistic Volumetric-Look FBM Cloud Sky Dome (1 single GPU shader draw call!)
    const cloudDome = this.createVolumetricCloudDome();
    this.cloudDomeMesh = cloudDome.mesh;
    this.cloudDomeMat = cloudDome.material;
    scene.add(this.cloudDomeMesh);

    // 7. GPU Wind-Slanted Rain Particle Streaks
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

    // Dynamically calibrate Sky.js HDR radiance for glare-free azure noon, rich sunset & deep indigo night
    const skyUniforms = this.sky.material.uniforms;
    skyUniforms['uSkyGain'].value =
      THREE.MathUtils.lerp(0.56, 0.38, dayFactor) + sunsetFactor * 0.14;
    skyUniforms['uNightBlend'].value = THREE.MathUtils.smoothstep(this.nightFactor, 0.35, 0.92);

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
    // Balanced glare-free midday sun (1.85 max) & soft silver-blue moonlit night (0.48)
    this.sunLight.intensity = dayFactor * 1.85 * this.cur.sunDimming;

    this.moonLight.target.position.set(playerPos.x, playerPos.y, playerPos.z);
    this.moonLight.target.updateMatrixWorld();
    this.moonLight.position
      .copy(this.tmpMoonVec)
      .multiplyScalar(95)
      .add(this.moonLight.target.position);
    this.moonLight.intensity = this.nightFactor * 0.48 * (0.55 + 0.45 * this.cur.sunDimming);

    // Dynamic ACES toneMappingExposure: ~0.88 glare-free noon -> ~0.94 golden sunset -> ~1.05 readable moonlit night
    const baseExposure = THREE.MathUtils.lerp(0.88, 1.05, this.nightFactor);
    const sunsetLift = sunsetFactor * 0.055;
    const overcastLift = (1.0 - this.cur.sunDimming) * 0.04 * dayFactor;
    this.recommendedExposure = THREE.MathUtils.clamp(baseExposure + sunsetLift + overcastLift, 0.85, 1.08);

    this.skyElapsed += dt;

    // 4b. Astronomical Starfield + Milky Way & Shaded Moon (0 draw calls in daylight!)
    const clearSkyVis = Math.max(0, 1.0 - this.cur.cloudCover * 0.92);
    const showNightSky = this.nightFactor > 0.02;

    this.starDomeMesh.visible = showNightSky && clearSkyVis > 0.04;
    if (this.starDomeMesh.visible) {
      this.starDomeMesh.position.set(cameraPos.x, 0, cameraPos.z);
      const su = this.starDomeMat.uniforms;
      su['uTime'].value = this.skyElapsed;
      su['uNightVis'].value = this.nightFactor * clearSkyVis;
      su['uStarRotY'].value = timeOfDay * 0.055;
    }

    this.moonGroup.visible = showNightSky;
    if (showNightSky) {
      this.moonGroup.position.copy(this.tmpMoonVec).multiplyScalar(1080);
      this.moonGroup.position.x += cameraPos.x;
      this.moonGroup.position.z += cameraPos.z;
      this.moonGroup.lookAt(cameraPos);
      const moonAlpha = this.nightFactor * Math.max(0.22, clearSkyVis);
      this.moonMat.opacity = moonAlpha;
      this.moonHaloMat.opacity = moonAlpha * 0.52;
    }

    // Water specular direction & tint + Lightweight Ocean sky/horizon reflection colors
    if (this.nightFactor > 0.65) {
      this.sunDirection.copy(this.tmpMoonVec);
      this.waterSunColor.setHex(0xa8cef0).multiplyScalar(0.68 * Math.max(0.3, clearSkyVis));
    } else {
      this.sunDirection.copy(this.tmpSunVec);
      this.waterSunColor.copy(this.tmpSunWarmth).multiplyScalar(0.42 + 0.48 * this.cur.sunDimming);
    }

    this.deepWaterColor
      .setHex(0x094a68)
      .lerp(this.cWaterStorm, 1.0 - this.cur.sunDimming)
      .lerp(this.cWaterNight, this.nightFactor * 0.82);

    this.skyReflColor
      .copy(this.cSkyDayRefl)
      .lerp(this.cSkySetRefl, sunsetFactor * 0.72)
      .lerp(this.cStormFog, (1.0 - this.cur.sunDimming) * 0.75)
      .lerp(this.cSkyNightRefl, this.nightFactor * 0.90);

    // Balanced Hemisphere ambient & HDRI environment intensity (0.60 day / 0.46 moonlit night; zero PMREM calls!)
    this.hemiLight.color
      .setHex(0x88bce4)
      .lerp(this.cHemiSet, sunsetFactor * 0.65)
      .lerp(this.cHemiNight, this.nightFactor);
    this.hemiLight.groundColor
      .setHex(0x62574a)
      .lerp(this.cGroundNight, this.nightFactor);
    this.hemiLight.intensity =
      THREE.MathUtils.lerp(0.46, 0.60, dayFactor) * (0.76 + 0.24 * this.cur.sunDimming);

    this.scene.environmentIntensity =
      THREE.MathUtils.lerp(0.28, 0.56, dayFactor) * (0.58 + 0.42 * this.cur.sunDimming);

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

    // 6. Update GPU Wind-Driven Rain Streaks around Camera
    this.updateRainParticles(dt, cameraPos);

    // 7. Thunderstorm Lightning Flashes & Branching Sky Bolts
    this.updateThunderstormLightning(dt, target.thunderEnabled, cameraPos);

    // 8. Volumetric-Shaded FBM Cloud Sky Dome (1 draw call, backlit silver-lining & lightning glow!)
    this.cloudDomeMesh.position.set(cameraPos.x, 0, cameraPos.z);
    const cu = this.cloudDomeMat.uniforms;
    cu['uTime'].value += dt * (0.012 + this.cur.windStrength * 0.032);
    cu['uSunDir'].value.copy(this.tmpSunVec);
    cu['uMoonDir'].value.copy(this.tmpMoonVec);
    cu['uCloudCover'].value = this.cur.cloudCover;
    cu['uDayFactor'].value = dayFactor;
    cu['uSunsetFactor'].value = sunsetFactor;
    cu['uNightFactor'].value = this.nightFactor;
    cu['uStormFactor'].value = 1.0 - this.cur.sunDimming;
    cu['uLightningFlash'].value = this.lightningFlashIntensity;
  }

  public getLightingDebugState() {
    return {
      exposure: Number(this.recommendedExposure.toFixed(3)),
      sunIntensity: Number(this.sunLight.intensity.toFixed(3)),
      hemiIntensity: Number(this.hemiLight.intensity.toFixed(3)),
      moonIntensity: Number(this.moonLight.intensity.toFixed(3)),
      envIntensity: Number(this.scene.environmentIntensity.toFixed(3)),
      nightFactor: Number(this.nightFactor.toFixed(3)),
    };
  }

  private createStarfieldMilkyWayDome(): { mesh: THREE.Mesh; material: THREE.ShaderMaterial } {
    const geo = new THREE.SphereGeometry(1160, 32, 20);
    const material = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uTime: { value: 0 },
        uNightVis: { value: 0 },
        uStarRotY: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uNightVis;
        uniform float uStarRotY;
        varying vec3 vDir;

        float hash31(vec3 p) {
          p = fract(p * vec3(443.8975, 397.2973, 491.1871));
          p += dot(p, p.yxz + 19.19);
          return fract((p.x + p.y) * p.z);
        }

        vec3 hash33(vec3 p) {
          p = fract(p * vec3(443.897, 441.423, 437.195));
          p += dot(p, p.yxz + 19.19);
          return fract((p.xxy + p.yxx) * p.zyx);
        }

        float vnoise(vec3 p) {
          vec3 i = floor(p);
          vec3 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
          float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
          float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
          float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
          float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
          float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
          float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
          float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
          float nx00 = mix(n000, n100, f.x);
          float nx10 = mix(n010, n110, f.x);
          float nx01 = mix(n001, n101, f.x);
          float nx11 = mix(n011, n111, f.x);
          return mix(mix(nx00, nx10, f.y), mix(nx01, nx11, f.y), f.z);
        }

        float fbm3(vec3 p) {
          float v = 0.0;
          float a = 0.52;
          for (int i = 0; i < 4; i++) {
            v += a * vnoise(p);
            p = p * 2.08 + vec3(13.7, 7.3, 19.1);
            a *= 0.5;
          }
          return v;
        }

        vec3 starLayer(vec3 d, float scale, float threshold, float sharpness, float horizonTwinkle) {
          vec3 p = d * scale;
          vec3 cell = floor(p);
          vec3 f = fract(p);
          vec3 rnd = hash33(cell);
          // Only populate cells above threshold for natural sky density
          if (rnd.x < threshold) return vec3(0.0);
          vec3 starOffset = 0.16 + 0.68 * rnd;
          vec3 diff = f - starOffset;
          float distSq = dot(diff, diff);
          float pinpoint = exp(-distSq * sharpness);

          // Power-law astronomical magnitude distribution (many faint pinpoint stars, few bright ones)
          float magRand = hash31(cell + vec3(31.7, 17.3, 5.1));
          float mag = pow(magRand, 6.5) * 1.45 + 0.14;

          // Subtle twinkling stronger near the horizon
          float twPhase = rnd.y * 6.28318 + uTime * (1.8 + rnd.z * 3.4);
          float twinkle = 1.0 + sin(twPhase) * (0.08 + 0.28 * horizonTwinkle);

          // Realistic Kelvin star color temperatures (blue-white O/B, pure white A/F, soft amber K/M)
          vec3 starCol = mix(
            vec3(0.76, 0.88, 1.0),
            mix(vec3(0.98, 0.99, 1.0), vec3(1.0, 0.86, 0.68), smoothstep(0.55, 0.95, rnd.z)),
            smoothstep(0.15, 0.62, rnd.z)
          );
          return starCol * (pinpoint * mag * twinkle);
        }

        void main() {
          vec3 d = normalize(vDir);
          if (d.y <= 0.005 || uNightVis <= 0.005) discard;

          float c = cos(uStarRotY);
          float s = sin(uStarRotY);
          vec3 rd = vec3(d.x * c - d.z * s, d.y, d.x * s + d.z * c);

          float horizonFade = smoothstep(0.02, 0.22, d.y);
          float horizonTwinkle = 1.0 - smoothstep(0.05, 0.45, d.y);

          // 3 overlapping pinpoint star magnitude layers
          vec3 stars = vec3(0.0);
          stars += starLayer(rd, 135.0, 0.56, 220.0, horizonTwinkle) * 0.72;
          stars += starLayer(rd, 74.0, 0.66, 175.0, horizonTwinkle) * 1.05;
          stars += starLayer(rd, 36.0, 0.78, 145.0, horizonTwinkle) * 1.38;

          // Subtle realistic Milky Way galactic dust band arching across clear night skies
          vec3 galNormal = normalize(vec3(0.54, 0.44, -0.72));
          float galLat = dot(rd, galNormal);
          float galBand = exp(-galLat * galLat * 13.5);
          float mwCloud = fbm3(rd * 3.6 + vec3(2.4, -1.1, 4.2));
          float dustRift = smoothstep(0.42, 0.74, fbm3(rd * 7.8 + vec3(9.1, 3.2, -5.4)));
          float mwFine = fbm3(rd * 18.0);

          float mwDensity = galBand * smoothstep(0.32, 0.84, mwCloud) * (1.0 - dustRift * 0.58);
          vec3 mwColor = mix(vec3(0.16, 0.23, 0.36), vec3(0.34, 0.36, 0.44), mwFine);
          vec3 milkyWay = mwColor * mwDensity * 0.52;

          // Extra faint unresolved star dust concentrated along the Milky Way
          stars += starLayer(rd + vec3(0.37), 185.0, 0.42, 240.0, horizonTwinkle) * (0.45 * galBand);

          vec3 col = (stars + milkyWay) * horizonFade * uNightVis;
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });

    const mesh = new THREE.Mesh(geo, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    return { mesh, material };
  }

  private createVolumetricCloudDome(): { mesh: THREE.Mesh; material: THREE.ShaderMaterial } {
    const geo = new THREE.SphereGeometry(1200, 32, 20);
    const material = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      fog: false,
      uniforms: {
        uTime: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0.4, 0.35, 0.85) },
        uMoonDir: { value: new THREE.Vector3(-0.3, 0.45, 0.72) },
        uCloudCover: { value: 0.12 },
        uDayFactor: { value: 1.0 },
        uSunsetFactor: { value: 0.0 },
        uNightFactor: { value: 0.0 },
        uStormFactor: { value: 0.0 },
        uLightningFlash: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uMoonDir;
        uniform float uCloudCover;
        uniform float uDayFactor;
        uniform float uSunsetFactor;
        uniform float uNightFactor;
        uniform float uStormFactor;
        uniform float uLightningFlash;
        varying vec3 vDir;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }

        float noise2(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
        }

        float fbmCloud(vec2 p) {
          float v = 0.0;
          float a = 0.52;
          mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
          for (int i = 0; i < 5; i++) {
            v += a * noise2(p);
            p = rot * p * 2.06 + vec2(3.1, 1.7);
            a *= 0.50;
          }
          return v;
        }

        float sampleCumulus(vec2 uv, float cover) {
          vec2 drift = vec2(uTime * 1.15, uTime * 0.34);
          float base = fbmCloud(uv * 0.92 + drift);
          float detail = fbmCloud(uv * 2.35 - drift * 0.45);
          float shape = base * 0.78 + detail * 0.22;
          // Map cloudCover (0.12 clear -> 1.0 storm) cleanly to cumulus threshold
          float thresh = mix(0.60, 0.24, clamp(cover, 0.0, 1.0));
          float softness = mix(0.18, 0.28, clamp(cover, 0.0, 1.0));
          return smoothstep(thresh, thresh + softness, shape);
        }

        void main() {
          vec3 dir = normalize(vDir);
          if (dir.y <= 0.01) discard;

          // Curved atmospheric ceiling projection stretching naturally to the distant sea horizon
          vec2 skyUV = dir.xz / (dir.y + 0.16);
          float density = sampleCumulus(skyUV, uCloudCover);

          // Delicate high-altitude wispy cirrus streaks in clear/partly cloudy skies
          vec2 cirrusUV = skyUV * vec2(1.75, 0.72) + vec2(uTime * 0.55, -uTime * 0.12);
          float cirrusNoise = fbmCloud(cirrusUV * 1.35);
          float cirrus = smoothstep(0.62, 0.86, cirrusNoise) * 0.26 * (1.0 - uStormFactor * 0.7);

          float totalAlpha = clamp(density * 0.94 + cirrus * (1.0 - density), 0.0, 0.96);
          float horizonFade = smoothstep(0.015, 0.17, dir.y);
          totalAlpha *= horizonFade;
          if (totalAlpha < 0.004) discard;

          // Volumetric self-shadowing: sample optical density shifted toward active Sun or Moon!
          vec3 lightDir = normalize(mix(uSunDir, uMoonDir, smoothstep(0.35, 0.75, uNightFactor)));
          vec2 sunStep = lightDir.xz / max(lightDir.y + 0.35, 0.25) * 0.14;
          float shadowDensity = sampleCumulus(skyUV + sunStep, uCloudCover);
          float litTop = exp(-shadowDensity * 2.15);
          float litMix = clamp(litTop * 0.82 + 0.18 * (1.0 - density), 0.0, 1.0);

          // Mie forward-scattering silver-lining glow near the sun / moon
          float sunAlign = max(dot(dir, normalize(uSunDir)), 0.0);
          float moonAlign = max(dot(dir, normalize(uMoonDir)), 0.0);
          float sunSilver = pow(sunAlign, 8.0) * (1.0 - uNightFactor) * (0.45 + 0.55 * (1.0 - density));
          float moonSilver = pow(moonAlign, 7.0) * uNightFactor * (0.35 + 0.45 * (1.0 - density));

          // Time-of-day physically inspired sunlit & shadow cloud palettes (capped <= 0.78 sRGB at noon for zero glare!)
          vec3 dayLit = vec3(0.76, 0.77, 0.79);
          vec3 dayShadow = vec3(0.45, 0.53, 0.64);

          vec3 sunsetLit = vec3(0.92, 0.61, 0.38);
          vec3 sunsetShadow = vec3(0.38, 0.27, 0.42);

          vec3 stormLit = vec3(0.38, 0.42, 0.48);
          vec3 stormShadow = vec3(0.16, 0.19, 0.24);

          vec3 nightLit = vec3(0.20, 0.27, 0.38);
          vec3 nightShadow = vec3(0.07, 0.11, 0.17);

          vec3 cLit = mix(dayLit, sunsetLit, uSunsetFactor * 0.88);
          vec3 cShd = mix(dayShadow, sunsetShadow, uSunsetFactor * 0.85);

          cLit = mix(cLit, stormLit, uStormFactor * 0.85);
          cShd = mix(cShd, stormShadow, uStormFactor * 0.85);

          cLit = mix(cLit, nightLit, uNightFactor * 0.94);
          cShd = mix(cShd, nightShadow, uNightFactor * 0.94);

          vec3 cloudCol = mix(cShd, cLit, litMix);

          // Add warm golden/silver sun rim & cool lunar rim
          vec3 sunRimCol = mix(vec3(1.0, 0.96, 0.88), vec3(1.0, 0.58, 0.26), uSunsetFactor);
          cloudCol += sunRimCol * sunSilver * (1.0 - uStormFactor * 0.72) * 0.55;
          cloudCol += vec3(0.55, 0.72, 0.96) * moonSilver * 0.42;

          // Dramatic internal storm cloud illumination during thunderstorm lightning flashes
          cloudCol += vec3(0.62, 0.76, 0.98) * uLightningFlash * (0.35 + 0.65 * density);

          gl_FragColor = vec4(cloudCol, totalAlpha);
        }
      `,
    });

    const mesh = new THREE.Mesh(geo, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    return { mesh, material };
  }

  private createLunarSurfaceTexture(): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;

    // Bright highland lunar regolith base
    const baseGrad = ctx.createRadialGradient(size * 0.46, size * 0.46, 12, size * 0.5, size * 0.5, size * 0.5);
    baseGrad.addColorStop(0, '#f5f4ee');
    baseGrad.addColorStop(0.78, '#dcdad1');
    baseGrad.addColorStop(1, '#a9aab0');
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, size, size);

    // Subtle dark basaltic lunar maria (Imbrium, Serenitatis, Tranquillitatis, Oceanus Procellarum)
    const maria: [number, number, number, number, number][] = [
      [0.36, 0.38, 42, 34, 0.26],
      [0.58, 0.42, 36, 30, 0.24],
      [0.64, 0.56, 34, 28, 0.22],
      [0.30, 0.58, 38, 44, 0.19],
      [0.49, 0.30, 26, 20, 0.18],
      [0.72, 0.48, 20, 18, 0.22],
    ];
    for (const [mx, my, rx, ry, alpha] of maria) {
      const g = ctx.createRadialGradient(mx * size, my * size, 4, mx * size, my * size, Math.max(rx, ry));
      g.addColorStop(0, `rgba(74, 80, 92, ${alpha})`);
      g.addColorStop(0.65, `rgba(96, 102, 114, ${alpha * 0.65})`);
      g.addColorStop(1, 'rgba(96, 102, 114, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(mx * size, my * size, rx, ry, 0.25, 0, Math.PI * 2);
      ctx.fill();
    }

    // Crisp subtle impact craters & bright highland ejecta rims (deterministic PRNG)
    let seed = 4207;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    for (let i = 0; i < 42; i++) {
      const cx = (0.14 + rand() * 0.72) * size;
      const cy = (0.14 + rand() * 0.72) * size;
      const r = 2.5 + rand() * 9.5;
      ctx.fillStyle = `rgba(92, 96, 108, ${0.12 + rand() * 0.12})`;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = `rgba(255, 255, 250, ${0.14 + rand() * 0.14})`;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx - r * 0.15, cy - r * 0.15, r * 0.92, 0, Math.PI * 2);
      ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  private createMoonHaloTexture(): THREE.CanvasTexture {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const g = ctx.createRadialGradient(size * 0.5, size * 0.5, 10, size * 0.5, size * 0.5, size * 0.5);
    g.addColorStop(0.0, 'rgba(220, 236, 255, 0.65)');
    g.addColorStop(0.22, 'rgba(170, 206, 250, 0.28)');
    g.addColorStop(0.55, 'rgba(110, 158, 224, 0.08)');
    g.addColorStop(1.0, 'rgba(80, 120, 190, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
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
