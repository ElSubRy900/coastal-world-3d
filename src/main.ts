import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import type { GameSettings, QualityPreset } from './types';
import { AssetManager } from './assets/AssetManager';
import { CoastalEnvironment } from './world/CoastalEnvironment';
import { PlayerAvatar } from './player/PlayerAvatar';
import { PlayerController } from './player/PlayerController';
import { WeatherDayNightSystem } from './weather/WeatherDayNightSystem';
import { AmbientAudio } from './audio/AmbientAudio';
import { InputAndUI } from './ui/InputAndUI';

class CoastalWorldApp {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;

  private composer!: EffectComposer;
  private bloomPass!: UnrealBloomPass;
  private smaaPass: SMAAPass | null = null;
  private useComposer = true;

  private readonly assets: AssetManager;
  private readonly environment: CoastalEnvironment;
  private readonly avatar: PlayerAvatar;
  private readonly player: PlayerController;
  private readonly weather: WeatherDayNightSystem;
  private readonly audio: AmbientAudio;
  private readonly ui: InputAndUI;

  private readonly settings: GameSettings = {
    cameraMode: 'third',
    weatherMode: 'auto',
    autoTime: true,
    timeOfDay: 16.75, // Warm golden-hour coastal afternoon on initial load
    cycleSpeed: 1.0,
    quality: 'high',
    soundEnabled: true,
  };

  private readonly clock = new THREE.Clock();

  constructor() {
    this.container = document.getElementById('app') as HTMLElement;

    // 1. Physically Based WebGLRenderer with ACESFilmicToneMapping, SRGBColorSpace & PCFSoftShadowMap
    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.52;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.container.appendChild(this.renderer.domElement);

    // 2. Scene & PerspectiveCamera
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0c1824);

    const { width, height } = this.getViewportSize();
    this.camera = new THREE.PerspectiveCamera(62, width / Math.max(1, height), 0.12, 5200);

    // 3. PBR Assets, HDRI Environment & Walkable Coastal World + Octree
    this.assets = new AssetManager(this.renderer);
    this.assets.loadEnvironmentHDRI(this.renderer, this.scene);

    this.environment = new CoastalEnvironment(this.scene, this.assets);

    // 4. Player Avatar & Octree/Capsule Controller (1st-Person, 3rd-Person, 360° Orbit)
    this.avatar = new PlayerAvatar(this.scene, this.assets, 0);
    this.player = new PlayerController(
      this.camera,
      this.environment.worldOctree,
      this.avatar
    );

    // 5. Ambient Web Audio API Soundscape & Dynamic Weather + 24h Day/Night System
    this.audio = new AmbientAudio();
    this.weather = new WeatherDayNightSystem(this.scene, this.assets, (distNorm) => {
      this.audio.triggerThunder(distNorm);
    });

    // 6. Post-Processing Pipeline (RenderPass + subtle UnrealBloomPass + Anti-Aliasing + OutputPass)
    this.setupPostProcessing(this.settings.quality);

    // 7. Minimalist Glassmorphic UI & Galaxy Z Fold 5 Multi-Touch Input
    this.ui = new InputAndUI(this.container, this.settings, {
      onLookDelta: (dx, dy) => this.player.applyLookDelta(dx, dy),
      onZoomDelta: (delta) => this.player.applyZoomDelta(delta),
      onCameraModeChange: (mode) => this.player.setCameraMode(mode),
      onWeatherModeChange: (mode) => {
        this.weather.setWeatherMode(mode, (label) => this.ui.setWeatherStatusBadge(label));
      },
      onAutoTimeChange: (auto) => {
        this.settings.autoTime = auto;
      },
      onManualTimeChange: (hours) => {
        this.settings.timeOfDay = hours;
      },
      onCycleSpeedChange: (speed) => {
        this.settings.cycleSpeed = speed;
      },
      onQualityChange: (quality) => {
        this.applyQualityPreset(quality);
      },
      onSoundToggle: (enabled) => {
        this.audio.setEnabled(enabled);
      },
      onFirstInteraction: () => {
        this.audio.unlockAndStart();
      },
    });

    this.weather.setWeatherMode(this.settings.weatherMode, (label) =>
      this.ui.setWeatherStatusBadge(label)
    );

    // 8. Responsive Resize & Foldable Screen (Galaxy Z Fold 5 Cover <-> Inner Screen) Listeners
    this.setupFoldableResizeHandlers();

    // Start 60 FPS render loop
    this.renderer.setAnimationLoop(() => this.tick());
  }

  private getViewportSize(): { width: number; height: number } {
    const vv = window.visualViewport;
    const width = Math.max(1, Math.round(this.container.clientWidth || vv?.width || window.innerWidth));
    const height = Math.max(1, Math.round(this.container.clientHeight || vv?.height || window.innerHeight));
    return { width, height };
  }

  private getMaxDprForQuality(quality: QualityPreset): number {
    if (quality === 'low') return 1.15;
    if (quality === 'high') return 1.75;
    return 2.0; // Strictly capped at <= 2 per Galaxy Z Fold 5 optimization requirement
  }

  private setupPostProcessing(quality: QualityPreset): void {
    const { width, height } = this.getViewportSize();
    const dpr = Math.min(window.devicePixelRatio || 1, this.getMaxDprForQuality(quality));
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);

    if (this.composer) {
      this.composer.dispose();
    }

    this.useComposer = quality !== 'low';
    const maxSamples = this.renderer.capabilities.maxSamples || 0;
    const msaaSamples = quality === 'ultra' ? Math.min(4, maxSamples) : quality === 'high' ? Math.min(2, maxSamples) : 0;

    const rt = new THREE.WebGLRenderTarget(
      Math.max(1, Math.floor(width * dpr)),
      Math.max(1, Math.floor(height * dpr)),
      {
        type: THREE.HalfFloatType,
        samples: msaaSamples,
      }
    );

    this.composer = new EffectComposer(this.renderer, rt);
    this.composer.setPixelRatio(dpr);
    this.composer.setSize(width, height);

    const renderPass = new RenderPass(this.scene, this.camera);
    this.composer.addPass(renderPass);

    // Subtle physically motivated HDR bloom for sun speculars, warm streetlamps, glowing windows & lightning
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(width, height),
      quality === 'ultra' ? 0.34 : 0.28,
      0.48,
      1.35
    );
    this.composer.addPass(this.bloomPass);

    // Add SMAA pass when hardware MSAA samples == 0 or on Ultra
    if (msaaSamples === 0 || quality === 'ultra') {
      this.smaaPass = new SMAAPass(width * dpr, height * dpr);
      this.composer.addPass(this.smaaPass);
    } else {
      this.smaaPass = null;
    }

    const outputPass = new OutputPass();
    this.composer.addPass(outputPass);
  }

  private applyQualityPreset(quality: QualityPreset): void {
    this.settings.quality = quality;
    this.weather.setQuality(quality);
    this.setupPostProcessing(quality);
    this.handleViewportResize();
  }

  private setupFoldableResizeHandlers(): void {
    const onResize = () => this.handleViewportResize();
    window.addEventListener('resize', onResize, { passive: true });
    window.visualViewport?.addEventListener('resize', onResize, { passive: true });
    screen.orientation?.addEventListener('change', onResize);

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => this.handleViewportResize());
      ro.observe(this.container);
    }
  }

  private handleViewportResize(): void {
    const { width, height } = this.getViewportSize();
    const dpr = Math.min(
      window.devicePixelRatio || 1,
      this.getMaxDprForQuality(this.settings.quality)
    );

    this.camera.aspect = width / Math.max(1, height);
    // Slightly wider horizontal comfort FOV on ultra-tall folded cover screen (aspect < 0.55)
    this.camera.fov = this.camera.aspect < 0.58 ? 70 : 62;
    this.camera.updateProjectionMatrix();

    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);

    if (this.composer) {
      this.composer.setPixelRatio(dpr);
      this.composer.setSize(width, height);
    }
    if (this.bloomPass) {
      this.bloomPass.resolution.set(width, height);
    }
    if (this.smaaPass) {
      this.smaaPass.setSize(width * dpr, height * dpr);
    }
  }

  public setLoopActive(active: boolean): void {
    if (active) {
      this.clock.getDelta();
      this.renderer.setAnimationLoop(() => this.tick());
    } else {
      this.renderer.setAnimationLoop(null);
    }
  }

  public stepSimulation(dt: number, renderFrame = true): void {
    // Advance continuous 24-hour solar/lunar clock (1 full 24h day = 12 real minutes at 1.0x speed)
    if (this.settings.autoTime) {
      const hoursPerSecond = (24.0 / 720.0) * this.settings.cycleSpeed;
      this.settings.timeOfDay = (this.settings.timeOfDay + dt * hoursPerSecond) % 24.0;
      this.ui.updateTimeReadout(this.settings.timeOfDay);
    }

    // Update Player Octree Physics & Active Camera
    this.player.update(dt, this.ui.movementState);

    // Update Atmospheric Sky, Sun/Moon, Clouds, Rain, Wetness & Lightning
    this.weather.update(
      dt,
      this.settings.timeOfDay,
      this.camera.position,
      this.player.footPosition,
      (label) => this.ui.setWeatherStatusBadge(label)
    );

    // Update Ocean Water Waves, Shoreline Foam, Swaying Trees & Nearest Streetlamp PointLights
    this.environment.update(
      dt,
      this.player.footPosition,
      this.weather.nightFactor,
      this.weather.windStrength,
      this.weather.sunDirection,
      this.weather.waterSunColor,
      this.weather.deepWaterColor
    );

    // Update Web Audio API Ocean/Wind/Rain Soundscape
    this.audio.update(
      this.player.footPosition.z,
      this.weather.windStrength,
      this.weather.rainIntensity
    );

    if (renderFrame) {
      if (this.useComposer) {
        this.composer.render();
      } else {
        this.renderer.render(this.scene, this.camera);
      }
    }
  }

  public triggerLightningForTest(): void {
    this.weather.forceLightningStrike();
  }

  public getPlayerPosition(): { x: number; y: number; z: number } {
    return {
      x: Number(this.player.footPosition.x.toFixed(2)),
      y: Number(this.player.footPosition.y.toFixed(2)),
      z: Number(this.player.footPosition.z.toFixed(2)),
    };
  }

  private tick(): void {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.stepSimulation(dt, true);
  }
}

const appInstance = new CoastalWorldApp();
(window as unknown as { __coastalApp?: CoastalWorldApp }).__coastalApp = appInstance;
