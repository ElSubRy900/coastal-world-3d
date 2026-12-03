import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import type { GameSettings, QualityPreset } from './types';
import { AssetManager } from './assets/AssetManager';
import { CoastalEnvironment } from './world/CoastalEnvironment';
import { PlayerAvatar } from './player/PlayerAvatar';
import { PlayerController } from './player/PlayerController';
import { WeatherDayNightSystem } from './weather/WeatherDayNightSystem';
import { AmbientAudio } from './audio/AmbientAudio';
import { InputAndUI } from './ui/InputAndUI';

function detectDefaultQuality(): QualityPreset {
  const isTouchMobile =
    (typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(pointer: coarse)').matches) ||
    (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0);
  return isTouchMobile ? 'medium' : 'high';
}

class CoastalWorldApp {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;

  private composer: EffectComposer | null = null;
  private bloomPass: UnrealBloomPass | null = null;
  private useComposer = false;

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
    timeOfDay: 16.75,
    cycleSpeed: 1.0,
    quality: detectDefaultQuality(),
    musicEnabled: true,
    musicVolume: 0.55,
    soundEnabled: true,
    soundVolume: 0.85,
  };

  private readonly clock = new THREE.Clock();
  private readonly tmpCamFwd = new THREE.Vector3();
  private readonly tmpRaycaster = new THREE.Raycaster();
  private readonly tmpNdc = new THREE.Vector2();
  private readonly tmpSeatSphere = new THREE.Sphere(new THREE.Vector3(), 1.05);

  constructor() {
    this.container = document.getElementById('app') as HTMLElement;

    // 1. Hardware-MSAA WebGLRenderer with ACESFilmicToneMapping & SRGBColorSpace
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      stencil: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.88;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.container.appendChild(this.renderer.domElement);

    // 2. Scene & High-Precision Depth Buffer PerspectiveCamera (near=0.25, far=1400)
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0c1824);

    const { width, height } = this.getViewportSize();
    this.camera = new THREE.PerspectiveCamera(62, width / Math.max(1, height), 0.25, 1400);

    // 3. PBR Assets, Single Startup HDRI Environment & Batched/Instanced Coastal World
    this.assets = new AssetManager(this.renderer);
    this.assets.loadEnvironmentHDRI(this.renderer, this.scene);

    this.environment = new CoastalEnvironment(this.scene, this.assets);

    // 4. Spatial Ambient Web Audio + Uploaded MP3 Soundtrack + Dynamic Weather & Day/Night
    this.audio = new AmbientAudio(
      this.settings.soundVolume,
      this.settings.soundEnabled,
      this.settings.musicVolume,
      this.settings.musicEnabled
    );
    this.weather = new WeatherDayNightSystem(this.scene, this.assets, (distNorm) => {
      this.audio.triggerThunder(distNorm);
    });

    // 5. Player Avatar & Zero-GC Octree/Capsule Controller with Surface-Aware Heel-Strike Footsteps & Sitting
    this.avatar = new PlayerAvatar(this.scene, this.assets, 0);
    this.player = new PlayerController(
      this.camera,
      this.environment.worldOctree,
      this.avatar,
      (surface, isRunning, foot) => {
        this.audio.playFootstep(surface, isRunning, this.weather.wetness, foot);
      },
      (x, y, z) => this.environment.detectSurfaceAt(x, y, z)
    );

    // 6. Apply initial mobile-optimized Quality Preset (Medium on touch, High on desktop)
    this.applyQualityPreset(this.settings.quality);

    // 7. Minimalist Glassmorphic UI (Bottom-Left Joystick + Top-Right Settings Gear + Contextual Sit Pill)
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
      onMusicToggle: (enabled) => {
        this.audio.setMusicEnabled(enabled);
      },
      onMusicVolumeChange: (volume) => {
        this.audio.setMusicVolume(volume);
      },
      onSoundToggle: (enabled) => {
        this.audio.setEnabled(enabled);
      },
      onVolumeChange: (volume) => {
        this.audio.setVolume(volume);
      },
      onSitActionClick: () => {
        this.handleSitOrStandToggle();
      },
      onViewportTap: (clientX, clientY) => {
        this.handleDirectBenchTap(clientX, clientY);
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
    // Aggressive mobile DPR caps — never render at 3x native DPR!
    if (quality === 'low') return 0.85;
    if (quality === 'medium') return 1.15;
    if (quality === 'high') return 1.4;
    return 1.75;
  }

  private configureRenderPipeline(quality: QualityPreset): void {
    const { width, height } = this.getViewportSize();
    const dpr = Math.min(window.devicePixelRatio || 1, this.getMaxDprForQuality(quality));
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);

    if (this.composer) {
      this.composer.dispose();
      this.composer = null;
      this.bloomPass = null;
    }

    // Bypass EffectComposer & UnrealBloomPass on Low & Medium for crisp 60 FPS direct mobile rendering!
    this.useComposer = quality === 'high' || quality === 'ultra';
    if (!this.useComposer) {
      return;
    }

    const maxSamples = this.renderer.capabilities.maxSamples || 0;
    const msaaSamples =
      quality === 'ultra' ? Math.min(4, maxSamples) : Math.min(2, maxSamples);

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

    // Half-resolution HDR UnrealBloomPass on High & Ultra for minimal fill-rate cost
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(Math.max(1, Math.floor(width * 0.5)), Math.max(1, Math.floor(height * 0.5))),
      quality === 'ultra' ? 0.34 : 0.26,
      0.46,
      1.35
    );
    this.composer.addPass(this.bloomPass);

    const outputPass = new OutputPass();
    this.composer.addPass(outputPass);
  }

  private applyQualityPreset(quality: QualityPreset): void {
    this.settings.quality = quality;
    this.renderer.shadowMap.enabled = quality !== 'low';
    this.weather.setQuality(quality);
    this.environment.setQuality(quality);
    this.configureRenderPipeline(quality);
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
    this.camera.fov = this.camera.aspect < 0.58 ? 70 : 62;
    this.camera.updateProjectionMatrix();

    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);

    if (this.composer) {
      this.composer.setPixelRatio(dpr);
      this.composer.setSize(width, height);
    }
    if (this.bloomPass) {
      this.bloomPass.resolution.set(
        Math.max(1, Math.floor(width * 0.5)),
        Math.max(1, Math.floor(height * 0.5))
      );
    }
  }

  private handleSitOrStandToggle(): void {
    if (this.player.isSeated()) {
      this.player.standUp();
      return;
    }
    const nearSeat = this.player.findNearestSeat(this.environment.interactiveSeats, 2.2);
    if (nearSeat) {
      this.player.sitOnSeat(nearSeat);
    }
  }

  private handleDirectBenchTap(clientX: number, clientY: number): void {
    if (this.player.isSeated()) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    this.tmpNdc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.tmpRaycaster.setFromCamera(this.tmpNdc, this.camera);

    const px = this.player.footPosition.x;
    const pz = this.player.footPosition.z;
    let bestSeat = null;
    let bestRayDist = Infinity;

    for (let i = 0; i < this.environment.interactiveSeats.length; i++) {
      const seat = this.environment.interactiveSeats[i];
      const playerDist = Math.hypot(seat.seatPos.x - px, seat.seatPos.z - pz);
      if (playerDist > 3.2) continue;

      this.tmpSeatSphere.center.copy(seat.seatPos);
      this.tmpSeatSphere.radius = seat.kind === 'bench' ? 1.1 : 0.65;
      if (this.tmpRaycaster.ray.intersectsSphere(this.tmpSeatSphere)) {
        const dCam = this.camera.position.distanceTo(seat.seatPos);
        if (dCam < bestRayDist) {
          bestRayDist = dCam;
          bestSeat = seat;
        }
      }
    }

    if (bestSeat) {
      this.player.sitOnSeat(bestSeat);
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
    if (this.settings.autoTime) {
      const hoursPerSecond = (24.0 / 720.0) * this.settings.cycleSpeed;
      this.settings.timeOfDay = (this.settings.timeOfDay + dt * hoursPerSecond) % 24.0;
      this.ui.updateTimeReadout(this.settings.timeOfDay);
    }

    this.player.update(dt, this.ui.movementState);

    // Contextual Sit & Rest / Stand Up prompt (strictly hidden unless within 2.2m of bench/seat or seated)
    const isSeated = this.player.isSeated();
    const nearSeat = isSeated
      ? this.player.getActiveSeat()
      : this.player.findNearestSeat(this.environment.interactiveSeats, 2.2);
    this.ui.setSitPrompt(Boolean(nearSeat || isSeated), isSeated, nearSeat?.label);

    this.weather.update(
      dt,
      this.settings.timeOfDay,
      this.camera.position,
      this.player.footPosition,
      (label) => this.ui.setWeatherStatusBadge(label)
    );
    this.renderer.toneMappingExposure = this.weather.recommendedExposure;

    this.environment.update(
      dt,
      this.player.footPosition,
      this.weather.nightFactor,
      this.weather.windStrength,
      this.weather.sunDirection,
      this.weather.waterSunColor,
      this.weather.deepWaterColor,
      this.weather.skyReflColor,
      this.weather.horizonReflColor,
      this.weather.fogColor,
      this.weather.fogDensity
    );

    // True 3D directional spatial audio & localized crosswalk/garden acoustics (Zero-GC!)
    this.camera.getWorldDirection(this.tmpCamFwd);
    const cwQuery = this.environment.trafficSignals.queryNearestCrosswalkPole(
      this.player.footPosition.x,
      this.player.footPosition.z
    );
    this.audio.update(
      dt,
      this.player.footPosition.x,
      this.player.footPosition.z,
      this.tmpCamFwd.x,
      this.tmpCamFwd.z,
      this.weather.nightFactor,
      this.weather.windStrength,
      this.weather.rainIntensity,
      this.environment.treePositions,
      cwQuery
    );

    if (renderFrame) {
      if (this.useComposer && this.composer) {
        this.composer.render();
      } else {
        this.renderer.render(this.scene, this.camera);
      }
    }
  }

  public triggerLightningForTest(): void {
    this.weather.forceLightningStrike();
  }

  public setPlayerPoseForTest(x: number, z: number, lookYaw?: number, lookPitch?: number): void {
    this.player.setPoseForTest(x, z, lookYaw, lookPitch);
  }

  public setTrafficCycleTimeForTest(sec: number): void {
    this.environment.trafficSignals.setCycleTimeForTest(sec, this.weather.nightFactor);
  }

  public getTrafficDebugState() {
    return this.environment.trafficSignals.getDebugState();
  }

  public getSeatDebugState(): {
    seated: boolean;
    activeSeatId: string | null;
    nearestSeatId: string | null;
    totalSeats: number;
    eyeY: number;
  } {
    const near = this.player.findNearestSeat(this.environment.interactiveSeats, 2.2);
    return {
      seated: this.player.isSeated(),
      activeSeatId: this.player.getActiveSeat()?.id ?? null,
      nearestSeatId: near?.id ?? null,
      totalSeats: this.environment.interactiveSeats.length,
      eyeY: Number(this.camera.position.y.toFixed(2)),
    };
  }

  public getInteractiveSeatsForTest() {
    return this.environment.interactiveSeats.map((s) => ({
      id: s.id,
      kind: s.kind,
      x: Number(s.seatPos.x.toFixed(2)),
      y: Number(s.seatPos.y.toFixed(2)),
      z: Number(s.seatPos.z.toFixed(2)),
      seatHeight: s.seatHeight,
      standX: Number(s.standPos.x.toFixed(2)),
      standY: Number(s.standPos.y.toFixed(2)),
      standZ: Number(s.standPos.z.toFixed(2)),
    }));
  }

  public getPlayerPosition(): { x: number; y: number; z: number } {
    return {
      x: Number(this.player.footPosition.x.toFixed(2)),
      y: Number(this.player.footPosition.y.toFixed(2)),
      z: Number(this.player.footPosition.z.toFixed(2)),
    };
  }

  public getAvatarArmWorldPositions() {
    return this.avatar.getArmBoneWorldPositions();
  }

  public getPlayerSpeed(): number {
    return Number(this.player.getCurrentSpeed().toFixed(3));
  }

  public getPlayerLookYaw(): number {
    return Number(this.player.getLookYaw().toFixed(4));
  }

  public detectSurfaceAtPlayer() {
    const p = this.player.footPosition;
    return this.environment.detectSurfaceAt(p.x, p.y, p.z);
  }

  public getLightingDebugState() {
    return {
      ...this.weather.getLightingDebugState(),
      timeOfDay: Number(this.settings.timeOfDay.toFixed(2)),
      rendererExposure: Number(this.renderer.toneMappingExposure.toFixed(3)),
    };
  }

  public getCameraClipPlanes(): { near: number; far: number } {
    return { near: this.camera.near, far: this.camera.far };
  }

  public getAudioDebugState() {
    return this.audio.getDebugState();
  }

  public getLampPoolDebugState() {
    return this.environment.getLampPoolDebugState();
  }

  public getRenderStats(): {
    quality: QualityPreset;
    calls: number;
    triangles: number;
    geometries: number;
    textures: number;
    dpr: number;
    canvasW: number;
    canvasH: number;
    sceneMeshes: number;
    useComposer: boolean;
  } {
    let sceneMeshes = 0;
    this.scene.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) sceneMeshes++;
    });
    return {
      quality: this.settings.quality,
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      geometries: this.renderer.info.memory.geometries,
      textures: this.renderer.info.memory.textures,
      dpr: this.renderer.getPixelRatio(),
      canvasW: this.renderer.domElement.width,
      canvasH: this.renderer.domElement.height,
      sceneMeshes,
      useComposer: this.useComposer,
    };
  }

  private tick(): void {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.stepSimulation(dt, true);
  }
}

const appInstance = new CoastalWorldApp();
(window as unknown as { __coastalApp?: CoastalWorldApp }).__coastalApp = appInstance;
