import type { SurfaceType } from '../types';
import { PIER_SPEC } from '../world/TerrainElevation';
import type { CrosswalkAudioQuery } from '../world/TrafficSignalSystem';

export interface AudioDebugState {
  state: string;
  enabled: boolean;
  volume: number;
  musicEnabled: boolean;
  musicVolume: number;
  musicSourceType: 'webaudio-buffer' | 'fallback-synth' | 'loading';
  musicLoaded: boolean;
  musicPlaying: boolean;
  musicUsingFallback: boolean;
  initialized: boolean;
  footstepsPlayed: number;
  lastSurface: SurfaceType | null;
  lastFoot: 'left' | 'right' | null;
  footstepsUseOscillator: boolean;
  oceanDistMeters: number;
  oceanGain: number;
  foamGain: number;
  oceanPan: number;
  oceanLowpassHz: number;
  gardenZoneFactor: number;
  crosswalkDistMeters: number;
  crosswalkTickGain: number;
  windGain: number;
  rainGain: number;
}

// Strict shoreline ocean distance bands (measured from wet-sand wave edge z=54; pier = 0m!)
const OCEAN_WATER_EDGE_Z = 54.0;
const OCEAN_FULL_DIST = 12.0; // 0m–12m (Beach / Pier / Water's edge): full realistic ocean surf
const OCEAN_SILENT_DIST = 35.0; // >= 35m (Town Main Street, Cafes, Crosswalks, Neighbourhood): STRICTLY 0.000!

export class AmbientAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private musicGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;

  // Spatial Ocean Bus (Swell + Surf Foam -> Progressive Building Lowpass -> Directional StereoPanner)
  private oceanSwellGain: GainNode | null = null;
  private oceanFoamGain: GainNode | null = null;
  private oceanMuffleFilter: BiquadFilterNode | null = null;
  private oceanPanner: StereoPannerNode | null = null;

  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private leafRustleGain: GainNode | null = null;
  private rainMidGain: GainNode | null = null;
  private rainHighGain: GainNode | null = null;

  // Web Audio API Buffer Soundtrack (immune to Android Bluetooth AUDIO_BECOMING_NOISY HTMLAudioElement pause!)
  private soundtrackRawBytes: ArrayBuffer | null = null;
  private soundtrackBuffer: AudioBuffer | null = null;
  private soundtrackSource: AudioBufferSourceNode | null = null;
  private soundtrackFetching = false;
  private soundtrackDecoding = false;
  private soundtrackPlaying = false;
  private soundtrackStartTime = 0;
  private soundtrackOffset = 0;
  private musicError = false;
  private musicFallbackGain: GainNode | null = null;

  private pinkNoiseBuffer: AudioBuffer | null = null;
  private whiteNoiseBuffer: AudioBuffer | null = null;
  private silentUnlockBuffer: AudioBuffer | null = null;

  private enabled = true;
  private masterVolume = 0.85;
  private musicEnabled = true;
  private musicVolume = 0.55;
  private initialized = false;
  private lastMoveRecoveryMs = 0;

  // Ambient wildlife & crosswalk pulse timers (zero per-frame allocations!)
  private seagullTimer = 5.5;
  private songbirdTimer = 3.8;
  private cricketTimer = 1.6;
  private crosswalkTimer = 0.5;
  private stepParity = 0;

  // Verification / debug snapshots
  private footstepsPlayed = 0;
  private lastSurface: SurfaceType | null = null;
  private lastFoot: 'left' | 'right' | null = null;
  private lastOceanDist = 56;
  private lastOceanTarget = 0;
  private lastFoamTarget = 0;
  private lastOceanPan = 0;
  private lastOceanCutoff = 380;
  private lastGardenFactor = 0;
  private lastCrosswalkDist = 999;
  private lastCrosswalkGain = 0;
  private lastWindTarget = 0;
  private lastRainTarget = 0;

  private readonly boundUnlockHandler: () => void;
  private readonly boundMoveRecoveryHandler: () => void;
  private readonly boundVisibilityHandler: () => void;
  private readonly boundDeviceChangeHandler: () => void;

  constructor(
    initialVolume = 0.85,
    initialEnabled = true,
    initialMusicVolume = 0.55,
    initialMusicEnabled = true
  ) {
    this.masterVolume = Math.max(0, Math.min(1, initialVolume));
    this.enabled = initialEnabled;
    this.musicVolume = Math.max(0, Math.min(1, initialMusicVolume));
    this.musicEnabled = initialMusicEnabled;

    // Fetch soundtrack MP3 asynchronously in background so startup stays instant!
    this.prefetchSoundtrackMP3();

    this.boundUnlockHandler = () => {
      this.unlockAndStart();
    };
    this.boundMoveRecoveryHandler = () => {
      if (!this.ctx || this.ctx.state === 'running') return;
      const nowMs = performance.now();
      if (nowMs - this.lastMoveRecoveryMs < 250) return;
      this.lastMoveRecoveryMs = nowMs;
      this.recoverAudioContext();
    };
    this.boundVisibilityHandler = () => {
      this.handleVisibilityChange();
    };
    this.boundDeviceChangeHandler = () => {
      // Bluetooth earbud disconnect/reconnect: immediately recover AudioContext onto phone speakers!
      this.recoverAudioContext();
    };

    // Capture-phase listeners covering Android Chrome unlock AND Bluetooth audio-route recovery
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('pointerdown', this.boundUnlockHandler, opts);
    window.addEventListener('pointerup', this.boundUnlockHandler, opts);
    window.addEventListener('pointermove', this.boundMoveRecoveryHandler, opts);
    window.addEventListener('touchend', this.boundUnlockHandler, opts);
    window.addEventListener('click', this.boundUnlockHandler, opts);
    window.addEventListener('keydown', this.boundUnlockHandler, opts);
    document.addEventListener('visibilitychange', this.boundVisibilityHandler);

    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', this.boundDeviceChangeHandler);
    }
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) {
      this.unlockAndStart();
    }
    this.syncMasterGain();
  }

  public setVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(1, volume));
    this.syncMasterGain();
  }

  public setMusicEnabled(enabled: boolean): void {
    this.musicEnabled = enabled;
    if (enabled) {
      this.unlockAndStart();
    }
    this.syncMusicPlayback();
  }

  public setMusicVolume(volume: number): void {
    this.musicVolume = Math.max(0, Math.min(1, volume));
    this.syncMusicPlayback();
  }

  public unlockAndStart(): void {
    if (!this.initialized) {
      this.initGraph();
    }
    if (!this.ctx) return;

    if (this.ctx.state !== 'running') {
      if (this.silentUnlockBuffer) {
        try {
          const silentSrc = this.ctx.createBufferSource();
          silentSrc.buffer = this.silentUnlockBuffer;
          silentSrc.connect(this.ctx.destination);
          silentSrc.start(0);
        } catch {
          // Ignore transient start errors
        }
      }
      this.ctx
        .resume()
        .then(() => {
          this.syncMasterGain();
          this.ensureSoundtrackDecodedAndPlaying();
        })
        .catch(() => {});
    } else {
      this.syncMasterGain();
      this.ensureSoundtrackDecodedAndPlaying();
    }
  }

  public getDebugState(): AudioDebugState {
    const sourceType: AudioDebugState['musicSourceType'] = this.musicError
      ? 'fallback-synth'
      : this.soundtrackBuffer
        ? 'webaudio-buffer'
        : 'loading';

    return {
      state: this.ctx ? this.ctx.state : 'uninitialized',
      enabled: this.enabled,
      volume: Number(this.masterVolume.toFixed(2)),
      musicEnabled: this.musicEnabled,
      musicVolume: Number(this.musicVolume.toFixed(2)),
      musicSourceType: sourceType,
      musicLoaded: this.soundtrackBuffer !== null,
      musicPlaying:
        this.musicEnabled &&
        Boolean(this.ctx && this.ctx.state === 'running') &&
        (this.soundtrackPlaying || this.musicError),
      musicUsingFallback: this.musicError,
      initialized: this.initialized,
      footstepsPlayed: this.footstepsPlayed,
      lastSurface: this.lastSurface,
      lastFoot: this.lastFoot,
      footstepsUseOscillator: false,
      oceanDistMeters: Number(this.lastOceanDist.toFixed(1)),
      oceanGain: Number(this.lastOceanTarget.toFixed(4)),
      foamGain: Number(this.lastFoamTarget.toFixed(4)),
      oceanPan: Number(this.lastOceanPan.toFixed(3)),
      oceanLowpassHz: Math.round(this.lastOceanCutoff),
      gardenZoneFactor: Number(this.lastGardenFactor.toFixed(3)),
      crosswalkDistMeters: Number(this.lastCrosswalkDist.toFixed(2)),
      crosswalkTickGain: Number(this.lastCrosswalkGain.toFixed(4)),
      windGain: Number(this.lastWindTarget.toFixed(4)),
      rainGain: Number(this.lastRainTarget.toFixed(4)),
    };
  }

  public update(
    dt: number,
    playerX: number,
    playerZ: number,
    camFwdX: number,
    camFwdZ: number,
    nightFactor: number,
    windStrength: number,
    rainIntensity: number,
    treePositions: Array<{ x: number; z: number }>,
    crosswalkQuery: CrosswalkAudioQuery
  ): void {
    // True distance from ocean shoreline (wet sand wave edge z=54; pier directly over water = 0m)
    const onPierOverWater =
      playerZ >= 39.0 && Math.abs(playerX - PIER_SPEC.centerX) <= PIER_SPEC.width * 0.5 + 1.5;
    const distToSea = onPierOverWater ? 0.0 : Math.max(0.0, OCEAN_WATER_EDGE_Z - playerZ);
    this.lastOceanDist = distToSea;

    // 1. STRICT Ocean Distance Falloff:
    //    0m–12m (Beach / Pier): 1.0 full ocean waves & foam
    //    12m–35m (Boardwalk to waterfront edge): smooth exponential decay + progressive low-pass
    //    >= 35m (Town Main Street, Cafes, Crosswalks, Neighbourhood): STRICTLY 0.000 (ZERO floor!)
    let shoreAtten = 0.0;
    let muffleHz = 380;
    if (distToSea <= OCEAN_FULL_DIST) {
      shoreAtten = 1.0;
      muffleHz = 5200;
    } else if (distToSea < OCEAN_SILENT_DIST) {
      const t = (distToSea - OCEAN_FULL_DIST) / (OCEAN_SILENT_DIST - OCEAN_FULL_DIST);
      const expFloor = Math.exp(-3.4);
      shoreAtten = Math.max(0.0, (Math.exp(-3.4 * t) - expFloor) / (1.0 - expFloor));
      muffleHz = 5200 * Math.pow(380 / 5200, t);
    } else {
      shoreAtten = 0.0;
      muffleHz = 380;
    }

    // 2. Directional Stereo Panning of Ocean relative to Camera Heading
    const fwdLen = Math.hypot(camFwdX, camFwdZ) || 1.0;
    const fx = camFwdX / fwdLen;
    const fz = camFwdZ / fwdLen;
    const rightX = -fz;
    const rightZ = fx;
    const panWeight = Math.min(1.0, 0.35 + distToSea / 10.0);
    const oceanPan = Math.max(-0.88, Math.min(0.88, rightZ * 0.86 * panWeight));
    this.lastOceanPan = oceanPan;
    this.lastOceanCutoff = muffleHz;

    // 3. Localized Garden / Neighbourhood Trees Zone Factor
    let nearestTreeDistSq = 9999;
    for (let i = 0; i < treePositions.length; i++) {
      const tp = treePositions[i];
      const dx = tp.x - playerX;
      const dz = tp.z - playerZ;
      const dSq = dx * dx + dz * dz;
      if (dSq < nearestTreeDistSq) nearestTreeDistSq = dSq;
    }
    const nearestTreeDist = Math.sqrt(nearestTreeDistSq);
    const treeProximity = Math.max(0, 1.0 - nearestTreeDist / 20.0);
    const residentialLawnBoost = playerZ < -32.0 ? Math.min(1, (-32.0 - playerZ) / 22.0) * 0.7 : 0;
    let gardenFactor = Math.min(1.0, Math.max(treeProximity, residentialLawnBoost));
    if (playerZ > 32.0) {
      gardenFactor *= Math.max(0, 1.0 - (playerZ - 32.0) / 8.0);
    }
    const minInterDist = Math.min(
      Math.hypot(playerX, playerZ + 15.0),
      Math.hypot(playerX + 52.0, playerZ + 15.0),
      Math.hypot(playerX - 52.0, playerZ + 15.0)
    );
    if (minInterDist < 12.0) {
      gardenFactor *= Math.max(0, (minInterDist - 6.0) / 6.0);
    }
    this.lastGardenFactor = gardenFactor;

    // 4. Localized Crosswalk Acoustic Locator Tick / Pulse (strictly within 10m!)
    const cwDist = crosswalkQuery.dist;
    this.lastCrosswalkDist = cwDist;
    const cwAtten = cwDist < 10.0 ? Math.pow(1.0 - cwDist / 10.0, 1.8) : 0.0;
    this.lastCrosswalkGain = cwAtten;

    // Storm/Cloudy breeze ONLY when windStrength > 0.28 (strictly 0.0 in calm Clear weather so ZERO water-like swoosh inland!)
    const activeStormWind = Math.max(0.0, (windStrength - 0.28) / 0.72);

    if (!this.ctx || !this.initialized || !this.enabled || this.ctx.state !== 'running') {
      this.lastOceanTarget = shoreAtten > 0 ? shoreAtten * 0.45 : 0.0;
      this.lastFoamTarget = shoreAtten > 0 ? shoreAtten * 0.24 : 0.0;
      this.lastWindTarget = activeStormWind * 0.22;
      return;
    }

    const now = this.ctx.currentTime;

    // Apply Ocean Swell + Surf Foam + Building Lowpass + Directional Stereo Pan
    let targetSwell = 0.0;
    let targetFoam = 0.0;
    if (shoreAtten > 0.0001) {
      const wavePhase = now * 0.72;
      const swellWave = 0.68 + Math.sin(wavePhase) * 0.24 + Math.sin(now * 1.18 + 0.6) * 0.1;
      const foamCycle = Math.max(0, Math.sin(wavePhase - 0.85));
      const foamWave = 0.35 + foamCycle * foamCycle * 0.72;
      const nightCalm = 1.0 - nightFactor * 0.14;

      targetSwell = shoreAtten * swellWave * (0.46 + windStrength * 0.2) * nightCalm;
      targetFoam = shoreAtten * shoreAtten * foamWave * (0.28 + windStrength * 0.16) * nightCalm;
    }

    this.lastOceanTarget = targetSwell;
    this.lastFoamTarget = targetFoam;
    if (targetSwell === 0.0) {
      this.oceanSwellGain?.gain.setTargetAtTime(0.0, now, 0.06);
      this.oceanFoamGain?.gain.setTargetAtTime(0.0, now, 0.06);
    } else {
      this.oceanSwellGain?.gain.setTargetAtTime(targetSwell, now, 0.14);
      this.oceanFoamGain?.gain.setTargetAtTime(targetFoam, now, 0.14);
    }
    this.oceanMuffleFilter?.frequency.setTargetAtTime(muffleHz, now, 0.16);
    this.oceanPanner?.pan.setTargetAtTime(oceanPan, now, 0.08);

    // Non-wave-like Wind & Leaves (strictly 0.0 in calm Clear weather so inland town has ZERO water/wash sound!)
    const targetWind =
      activeStormWind <= 0.001
        ? 0.0
        : activeStormWind * 0.26 * (0.88 + Math.sin(now * 0.19) * 0.12);
    this.lastWindTarget = targetWind;
    this.windGain?.gain.setTargetAtTime(targetWind, now, 0.25);
    this.windFilter?.frequency.setTargetAtTime(620 + activeStormWind * 520, now, 0.28);

    const targetLeafRustle =
      activeStormWind <= 0.001 ? 0.0 : gardenFactor * activeStormWind * 0.085;
    this.leafRustleGain?.gain.setTargetAtTime(targetLeafRustle, now, 0.25);

    // Multi-Layer Rain Patter
    const targetRainMid = rainIntensity * 0.42;
    const targetRainHigh = rainIntensity * 0.26;
    this.lastRainTarget = targetRainMid;
    this.rainMidGain?.gain.setTargetAtTime(targetRainMid, now, 0.22);
    this.rainHighGain?.gain.setTargetAtTime(targetRainHigh, now, 0.22);

    // Occasional Coastal Seagulls — ONLY within 35m of shoreline (strictly 0 inland!)
    if (shoreAtten > 0.15 && nightFactor < 0.35 && rainIntensity < 0.45) {
      this.seagullTimer -= dt;
      if (this.seagullTimer <= 0) {
        this.seagullTimer = 11.0 + Math.random() * 11.0;
        const gullPan = Math.max(-0.85, Math.min(0.85, oceanPan + (Math.random() - 0.5) * 0.45));
        this.playSeagullCall(gullPan, shoreAtten);
      }
    }

    // Localized Daytime Songbirds strictly near gardens, lawns & trees
    if (gardenFactor > 0.15 && nightFactor < 0.35 && rainIntensity < 0.35) {
      this.songbirdTimer -= dt;
      if (this.songbirdTimer <= 0) {
        this.songbirdTimer = 6.5 + Math.random() * 8.5;
        this.playSongbirdChirp((Math.random() - 0.5) * 1.25, gardenFactor);
      }
    }

    // Localized Nighttime Crickets strictly near gardens, lawns & trees
    if (gardenFactor > 0.15 && nightFactor > 0.45 && rainIntensity < 0.3) {
      this.cricketTimer -= dt;
      if (this.cricketTimer <= 0) {
        this.cricketTimer = 2.2 + Math.random() * 3.4;
        this.playNightCricket((Math.random() - 0.5) * 1.35, nightFactor * gardenFactor);
      }
    }

    // Localized Pedestrian Crosswalk Acoustic Locator Tick / Walk Pulse (strictly within 10m!)
    if (cwAtten > 0.004) {
      this.crosswalkTimer -= dt;
      if (this.crosswalkTimer <= 0) {
        this.crosswalkTimer = crosswalkQuery.walkActive ? 0.24 : 1.05;
        const toPoleX = crosswalkQuery.poleX - playerX;
        const toPoleZ = crosswalkQuery.poleZ - playerZ;
        const poleLen = Math.hypot(toPoleX, toPoleZ) || 1.0;
        const polePan = ((toPoleX / poleLen) * rightX + (toPoleZ / poleLen) * rightZ) * 0.85;
        this.playCrosswalkPulse(polePan, cwAtten, crosswalkQuery.walkActive);
      }
    }
  }

  /**
   * Pure acoustic multi-band filtered noise + damped physical body resonance footsteps.
   * Strictly ZERO oscillators/beeps — realistic natural shoe-impact transients randomized ±7% per L/R foot!
   */
  public playFootstep(
    surface: SurfaceType,
    isRunning: boolean,
    wetness = 0,
    foot?: 'left' | 'right'
  ): void {
    this.footstepsPlayed++;
    this.lastSurface = surface;
    const activeFoot: 'left' | 'right' = foot ?? (this.stepParity === 0 ? 'left' : 'right');
    this.lastFoot = activeFoot;
    this.stepParity = activeFoot === 'left' ? 1 : 0;

    if (!this.ctx || !this.initialized || !this.enabled || !this.masterGain) return;
    if (this.ctx.state !== 'running') return;
    if (!this.pinkNoiseBuffer || !this.whiteNoiseBuffer) return;

    const now = this.ctx.currentTime;
    // Slight natural ±7% pitch & gain randomization per Left/Right foot
    const footBias = activeFoot === 'left' ? 0.97 : 1.03;
    const pitchVar = footBias * (0.95 + Math.random() * 0.10);
    const gainJitter = 0.93 + Math.random() * 0.14;
    const velGain = (isRunning ? 0.98 : 0.62) * gainJitter;

    // Subtle stereo placement matching Left/Right foot
    const panner = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.value = activeFoot === 'left' ? -0.08 : 0.08;
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    const triggerBandBurst = (
      buffer: AudioBuffer,
      filterType: BiquadFilterType,
      freqStart: number,
      freqEnd: number,
      q: number,
      attackSec: number,
      decaySec: number,
      peakGain: number
    ) => {
      if (!this.ctx) return;
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      const filter = this.ctx.createBiquadFilter();
      filter.type = filterType;
      filter.Q.value = q;
      filter.frequency.setValueAtTime(Math.max(40, freqStart), now);
      if (Math.abs(freqEnd - freqStart) > 5) {
        filter.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + decaySec * 0.85);
      }

      const env = this.ctx.createGain();
      env.gain.setValueAtTime(0.0005, now);
      env.gain.linearRampToValueAtTime(peakGain, now + attackSec);
      env.gain.exponentialRampToValueAtTime(0.0005, now + decaySec);

      src.connect(filter);
      filter.connect(env);
      env.connect(dest);

      const maxOffset = Math.max(0.05, buffer.duration - decaySec - 0.05);
      src.start(now, Math.random() * maxOffset, decaySec + 0.025);
    };

    if (surface === 'wood') {
      // Boardwalk & Pier: warm hollow coastal timber plank resonance (150-320 Hz damped bandpass) + crisp sole contact (~70ms)
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'bandpass',
        265 * pitchVar,
        168 * pitchVar,
        3.6,
        0.005,
        0.072,
        0.48 * velGain
      );
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'lowpass',
        310 * pitchVar,
        180 * pitchVar,
        0.9,
        0.004,
        0.064,
        0.24 * velGain
      );
      triggerBandBurst(
        this.whiteNoiseBuffer,
        'bandpass',
        1020 * pitchVar,
        740 * pitchVar,
        1.5,
        0.003,
        0.036,
        0.16 * velGain
      );
    } else if (surface === 'sand') {
      // Beach: soft dry granular shifting sand crunch/brush (700-3600 Hz soft grain envelope ~135ms, ZERO hard click!)
      triggerBandBurst(
        this.whiteNoiseBuffer,
        'bandpass',
        1750 * pitchVar,
        920 * pitchVar,
        0.72,
        0.024,
        0.138,
        0.22 * velGain
      );
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'bandpass',
        3100 * pitchVar,
        2150 * pitchVar,
        0.85,
        0.028,
        0.125,
        0.14 * velGain
      );
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'lowpass',
        340 * pitchVar,
        220 * pitchVar,
        0.7,
        0.022,
        0.095,
        0.11 * velGain
      );
    } else if (surface === 'concrete') {
      // Sidewalks / Patios / Plaza / Stone Stairs: clean crisp shoe sole tap on stone/concrete (900-3000 Hz, tight ~42ms)
      triggerBandBurst(
        this.whiteNoiseBuffer,
        'bandpass',
        2050 * pitchVar,
        1350 * pitchVar,
        1.45,
        0.003,
        0.042,
        0.25 * velGain
      );
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'bandpass',
        440 * pitchVar,
        280 * pitchVar,
        1.9,
        0.004,
        0.044,
        0.26 * velGain
      );
    } else if (surface === 'asphalt') {
      // Town Roads & Crosswalks: firm slightly gritty tarmac shoe step
      triggerBandBurst(
        this.whiteNoiseBuffer,
        'bandpass',
        1380 * pitchVar,
        920 * pitchVar,
        1.05,
        0.004,
        0.052,
        0.24 * velGain
      );
      triggerBandBurst(
        this.whiteNoiseBuffer,
        'highpass',
        2950 * pitchVar,
        2500 * pitchVar,
        0.75,
        0.005,
        0.036,
        0.085 * velGain
      );
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'lowpass',
        370 * pitchVar,
        230 * pitchVar,
        0.85,
        0.004,
        0.048,
        0.24 * velGain
      );
    } else {
      // Grass / Lawns / Parks: soft muted earthy grass brush/step (~100ms gentle low-passed rustle)
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'lowpass',
        410 * pitchVar,
        240 * pitchVar,
        0.75,
        0.016,
        0.096,
        0.22 * velGain
      );
      triggerBandBurst(
        this.pinkNoiseBuffer,
        'bandpass',
        2250 * pitchVar,
        1450 * pitchVar,
        0.85,
        0.022,
        0.106,
        0.14 * velGain
      );
    }

    // Subtle water-film splash ONLY when road/pavement/wood is wet in Rain/Storm
    if (wetness > 0.35 && surface !== 'sand') {
      triggerBandBurst(
        this.whiteNoiseBuffer,
        'bandpass',
        3350 * pitchVar,
        2400 * pitchVar,
        0.85,
        0.01,
        0.088,
        0.15 * velGain * wetness
      );
    }
  }

  public triggerThunder(distanceNorm = 0.4): void {
    if (!this.ctx || !this.initialized || !this.enabled || !this.pinkNoiseBuffer || !this.masterGain) {
      return;
    }
    if (this.ctx.state !== 'running') return;

    const delaySec = 0.12 + distanceNorm * 0.95;
    const startTime = this.ctx.currentTime + delaySec;
    const duration = 3.8;

    const crackSrc = this.ctx.createBufferSource();
    crackSrc.buffer = this.pinkNoiseBuffer;
    crackSrc.loop = true;

    const crackFilter = this.ctx.createBiquadFilter();
    crackFilter.type = 'bandpass';
    crackFilter.Q.value = 0.9;
    crackFilter.frequency.setValueAtTime(860 - distanceNorm * 280, startTime);
    crackFilter.frequency.exponentialRampToValueAtTime(160, startTime + 1.2);

    const crackEnv = this.ctx.createGain();
    const crackPeak = 0.65 * (1.0 - distanceNorm * 0.38);
    crackEnv.gain.setValueAtTime(0.001, startTime);
    crackEnv.gain.linearRampToValueAtTime(crackPeak, startTime + 0.045);
    crackEnv.gain.exponentialRampToValueAtTime(0.001, startTime + 1.35);

    crackSrc.connect(crackFilter);
    crackFilter.connect(crackEnv);
    crackEnv.connect(this.masterGain);
    crackSrc.start(startTime);
    crackSrc.stop(startTime + 1.45);

    const rollSrc = this.ctx.createBufferSource();
    rollSrc.buffer = this.pinkNoiseBuffer;
    rollSrc.loop = true;

    const rollFilter = this.ctx.createBiquadFilter();
    rollFilter.type = 'lowpass';
    rollFilter.Q.value = 1.2;
    rollFilter.frequency.setValueAtTime(380 - distanceNorm * 120, startTime);
    rollFilter.frequency.exponentialRampToValueAtTime(105, startTime + duration * 0.85);

    const rollEnv = this.ctx.createGain();
    const rollPeak = 0.9 * (1.0 - distanceNorm * 0.32);
    rollEnv.gain.setValueAtTime(0.001, startTime);
    rollEnv.gain.linearRampToValueAtTime(rollPeak, startTime + 0.08);
    rollEnv.gain.exponentialRampToValueAtTime(rollPeak * 0.5, startTime + 0.45);
    rollEnv.gain.linearRampToValueAtTime(rollPeak * 0.68, startTime + 0.72);
    rollEnv.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    rollSrc.connect(rollFilter);
    rollFilter.connect(rollEnv);
    rollEnv.connect(this.masterGain);
    rollSrc.start(startTime);
    rollSrc.stop(startTime + duration + 0.05);
  }

  private playCrosswalkPulse(pan: number, atten: number, walkActive: boolean): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;

    const panner = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.value = Math.max(-0.9, Math.min(0.9, pan));
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    const baseFreq = walkActive ? 1480 : 880;
    osc.frequency.setValueAtTime(baseFreq, now);
    if (walkActive) {
      osc.frequency.setValueAtTime(1180, now + 0.032);
    }

    const env = this.ctx.createGain();
    const peak = (walkActive ? 0.055 : 0.032) * atten;
    env.gain.setValueAtTime(0.0003, now);
    env.gain.linearRampToValueAtTime(peak, now + 0.006);
    env.gain.exponentialRampToValueAtTime(0.0003, now + (walkActive ? 0.07 : 0.045));

    osc.connect(env);
    env.connect(dest);
    osc.start(now);
    osc.stop(now + 0.08);
  }

  private playSeagullCall(pan: number, proximity: number): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const notes = Math.random() < 0.55 ? 2 : 3;

    const panner = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.value = pan;
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2150;
    bp.Q.value = 1.6;
    bp.connect(dest);

    let offset = 0;
    for (let i = 0; i < notes; i++) {
      const t0 = now + offset;
      const dur = 0.28 + Math.random() * 0.14;
      const baseFreq = 1850 + Math.random() * 260 - i * 110;

      const osc = this.ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(baseFreq * 0.92, t0);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 1.24, t0 + dur * 0.28);
      osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.68, t0 + dur);

      const env = this.ctx.createGain();
      const peak = 0.075 * proximity;
      env.gain.setValueAtTime(0.0005, t0);
      env.gain.linearRampToValueAtTime(peak, t0 + 0.035);
      env.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);

      osc.connect(env);
      env.connect(bp);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);

      offset += dur + 0.11 + Math.random() * 0.08;
    }
  }

  private playSongbirdChirp(pan: number, weight: number): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const notes = 2 + Math.floor(Math.random() * 3);

    const panner = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.value = Math.max(-0.8, Math.min(0.8, pan));
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    let offset = 0;
    for (let i = 0; i < notes; i++) {
      const t0 = now + offset;
      const dur = 0.085 + Math.random() * 0.055;
      const fStart = 3100 + Math.random() * 850;
      const fEnd = fStart + (Math.random() < 0.5 ? 650 : -520);

      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(fStart, t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(2200, fEnd), t0 + dur);

      const env = this.ctx.createGain();
      const peak = 0.045 * weight;
      env.gain.setValueAtTime(0.0005, t0);
      env.gain.linearRampToValueAtTime(peak, t0 + 0.015);
      env.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);

      osc.connect(env);
      env.connect(dest);
      osc.start(t0);
      osc.stop(t0 + dur + 0.015);

      offset += dur + 0.045 + Math.random() * 0.04;
    }
  }

  private playNightCricket(pan: number, weight: number): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const carrierFreq = 4150 + Math.random() * 240;

    const panner = this.ctx.createStereoPanner ? this.ctx.createStereoPanner() : null;
    if (panner) {
      panner.pan.value = Math.max(-0.85, Math.min(0.85, pan));
      panner.connect(this.masterGain);
    }
    const dest = panner ?? this.masterGain;

    for (let p = 0; p < 3; p++) {
      const t0 = now + p * 0.072;
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(carrierFreq, t0);

      const env = this.ctx.createGain();
      const peak = 0.034 * weight;
      env.gain.setValueAtTime(0.0004, t0);
      env.gain.linearRampToValueAtTime(peak, t0 + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0004, t0 + 0.048);

      osc.connect(env);
      env.connect(dest);
      osc.start(t0);
      osc.stop(t0 + 0.055);
    }
  }

  private prefetchSoundtrackMP3(): void {
    if (this.soundtrackFetching || this.soundtrackRawBytes || this.soundtrackBuffer) return;
    this.soundtrackFetching = true;

    fetch('./assets/audio/soundtrack.mp3')
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.arrayBuffer();
      })
      .then((buf) => {
        this.soundtrackRawBytes = buf;
        this.soundtrackFetching = false;
        this.ensureSoundtrackDecodedAndPlaying();
      })
      .catch(() => {
        this.soundtrackFetching = false;
        this.musicError = true;
        this.initFallbackMusicPad();
      });
  }

  private ensureSoundtrackDecodedAndPlaying(): void {
    if (!this.ctx || !this.musicGain) return;

    if (this.soundtrackBuffer) {
      this.syncMusicPlayback();
      return;
    }

    if (this.musicError) {
      this.initFallbackMusicPad();
      this.syncMusicPlayback();
      return;
    }

    if (!this.soundtrackRawBytes) {
      this.prefetchSoundtrackMP3();
      return;
    }

    if (this.soundtrackDecoding) return;
    this.soundtrackDecoding = true;

    const bytesCopy = this.soundtrackRawBytes.slice(0);
    this.ctx
      .decodeAudioData(bytesCopy)
      .then((decoded) => {
        this.soundtrackBuffer = decoded;
        this.soundtrackRawBytes = null; // Free raw compressed bytes after decode
        this.soundtrackDecoding = false;
        this.syncMusicPlayback();
      })
      .catch(() => {
        this.soundtrackDecoding = false;
        this.musicError = true;
        this.initFallbackMusicPad();
        this.syncMusicPlayback();
      });
  }

  private startSoundtrackNode(): void {
    if (!this.ctx || !this.musicGain || !this.soundtrackBuffer || this.soundtrackPlaying) return;
    try {
      const src = this.ctx.createBufferSource();
      src.buffer = this.soundtrackBuffer;
      src.loop = true;
      src.connect(this.musicGain);

      const dur = this.soundtrackBuffer.duration || 1;
      const offset = ((this.soundtrackOffset % dur) + dur) % dur;
      src.start(0, offset);
      this.soundtrackStartTime = this.ctx.currentTime - offset;
      this.soundtrackSource = src;
      this.soundtrackPlaying = true;
    } catch {
      this.soundtrackPlaying = false;
    }
  }

  private stopSoundtrackNode(): void {
    if (!this.soundtrackSource || !this.ctx) return;
    try {
      if (this.soundtrackBuffer) {
        const dur = this.soundtrackBuffer.duration || 1;
        this.soundtrackOffset = (this.ctx.currentTime - this.soundtrackStartTime) % dur;
      }
      this.soundtrackSource.stop();
      this.soundtrackSource.disconnect();
    } catch {
      // Ignore already-stopped node
    }
    this.soundtrackSource = null;
    this.soundtrackPlaying = false;
  }

  private syncMusicPlayback(): void {
    if (!this.ctx || !this.musicGain) return;
    const now = this.ctx.currentTime;
    const targetVol = this.musicEnabled ? Math.max(0, Math.min(1, this.musicVolume * 0.48)) : 0.0;
    this.musicGain.gain.setTargetAtTime(targetVol, now, 0.14);

    if (this.soundtrackBuffer) {
      if (this.musicEnabled && !document.hidden) {
        if (!this.soundtrackPlaying) {
          this.startSoundtrackNode();
        }
      } else if (this.soundtrackPlaying) {
        this.stopSoundtrackNode();
      }
    }

    if (this.musicFallbackGain) {
      const padTarget = this.musicError && this.musicEnabled ? this.musicVolume * 0.14 : 0.0;
      this.musicFallbackGain.gain.setTargetAtTime(padTarget, now, 0.25);
    }
  }

  private initFallbackMusicPad(): void {
    if (!this.ctx || !this.limiter || this.musicFallbackGain) return;
    this.musicFallbackGain = this.ctx.createGain();
    this.musicFallbackGain.gain.value = this.musicEnabled ? this.musicVolume * 0.14 : 0.0;

    const lp = this.ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 520;
    lp.connect(this.musicFallbackGain);
    this.musicFallbackGain.connect(this.limiter);

    for (const freq of [130.81, 196.0, 246.94, 293.66]) {
      const osc = this.ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      osc.connect(lp);
      osc.start();
    }
  }

  private recoverAudioContext(): void {
    if (!this.ctx || document.visibilityState !== 'visible') return;
    if (!this.musicEnabled && !this.enabled) return;

    const tryResume = () => {
      if (!this.ctx || document.visibilityState !== 'visible') return;
      if (this.ctx.state !== 'running') {
        this.ctx
          .resume()
          .then(() => {
            this.syncMasterGain();
            this.ensureSoundtrackDecodedAndPlaying();
          })
          .catch(() => {});
      } else {
        this.ensureSoundtrackDecodedAndPlaying();
      }
    };

    tryResume();
    // Staggered retries for Android Bluetooth -> phone speaker route handoff delay
    window.setTimeout(tryResume, 180);
    window.setTimeout(tryResume, 520);
  }

  private handleVisibilityChange(): void {
    if (!this.ctx) return;
    if (document.hidden) {
      if (this.ctx.state === 'running') {
        this.ctx.suspend().catch(() => {});
      }
    } else if (this.enabled || this.musicEnabled) {
      this.recoverAudioContext();
    }
  }

  private syncMasterGain(): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(
      this.enabled ? this.masterVolume : 0.0,
      now,
      0.12
    );
  }

  private initGraph(): void {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    try {
      this.ctx = new AudioCtx();
      this.ctx.addEventListener('statechange', () => {
        if (!this.ctx) return;
        if (this.ctx.state === 'running') {
          this.syncMasterGain();
          this.ensureSoundtrackDecodedAndPlaying();
        } else if (
          document.visibilityState === 'visible' &&
          (this.musicEnabled || this.enabled)
        ) {
          // Immediately recover if Bluetooth earbud disconnect suspends/interrupts AudioContext!
          this.ctx.resume().catch(() => {});
        }
      });

      // Gentle master limiter so soundtrack + surf + footsteps + thunder never clip phone speakers
      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -8;
      this.limiter.knee.value = 12;
      this.limiter.ratio.value = 4;
      this.limiter.attack.value = 0.005;
      this.limiter.release.value = 0.14;
      this.limiter.connect(this.ctx.destination);

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.enabled ? this.masterVolume : 0.0;
      this.masterGain.connect(this.limiter);

      // Dedicated Web Audio Music Bus for AudioBufferSourceNode soundtrack (independent of SFX mute!)
      this.musicGain = this.ctx.createGain();
      this.musicGain.gain.value = this.musicEnabled ? this.musicVolume * 0.48 : 0.0;
      this.musicGain.connect(this.limiter);

      const sampleRate = this.ctx.sampleRate;
      this.silentUnlockBuffer = this.ctx.createBuffer(1, 1, sampleRate);

      // 4-second seamless pink noise buffer
      const pinkLen = sampleRate * 4;
      this.pinkNoiseBuffer = this.ctx.createBuffer(1, pinkLen, sampleRate);
      const pinkOut = this.pinkNoiseBuffer.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < pinkLen; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        pinkOut[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.13;
        b6 = white * 0.115926;
      }

      // 2-second crisp white noise buffer
      const whiteLen = sampleRate * 2;
      this.whiteNoiseBuffer = this.ctx.createBuffer(1, whiteLen, sampleRate);
      const whiteOut = this.whiteNoiseBuffer.getChannelData(0);
      for (let i = 0; i < whiteLen; i++) {
        whiteOut[i] = (Math.random() * 2 - 1) * 0.45;
      }

      // 1. Directional Spatial Ocean Bus: Swell + Surf Foam -> Progressive Lowpass -> StereoPanner
      this.oceanMuffleFilter = this.ctx.createBiquadFilter();
      this.oceanMuffleFilter.type = 'lowpass';
      this.oceanMuffleFilter.frequency.value = 380;
      this.oceanMuffleFilter.Q.value = 0.7;

      if (this.ctx.createStereoPanner) {
        this.oceanPanner = this.ctx.createStereoPanner();
        this.oceanPanner.pan.value = 0;
        this.oceanMuffleFilter.connect(this.oceanPanner);
        this.oceanPanner.connect(this.masterGain);
      } else {
        this.oceanMuffleFilter.connect(this.masterGain);
      }

      // 1a. Ocean Swell Channel (320Hz band, starts strictly at 0.0!)
      const swellSrc = this.ctx.createBufferSource();
      swellSrc.buffer = this.pinkNoiseBuffer;
      swellSrc.loop = true;
      const swellFilter = this.ctx.createBiquadFilter();
      swellFilter.type = 'bandpass';
      swellFilter.frequency.value = 320;
      swellFilter.Q.value = 0.72;
      this.oceanSwellGain = this.ctx.createGain();
      this.oceanSwellGain.gain.value = 0.0;
      swellSrc.connect(swellFilter);
      swellFilter.connect(this.oceanSwellGain);
      this.oceanSwellGain.connect(this.oceanMuffleFilter);
      swellSrc.start();

      // 1b. Shoreline Surf Foam Wash Channel (1350Hz surf rush, starts strictly at 0.0!)
      const foamSrc = this.ctx.createBufferSource();
      foamSrc.buffer = this.whiteNoiseBuffer;
      foamSrc.loop = true;
      const foamFilter = this.ctx.createBiquadFilter();
      foamFilter.type = 'bandpass';
      foamFilter.frequency.value = 1350;
      foamFilter.Q.value = 0.82;
      this.oceanFoamGain = this.ctx.createGain();
      this.oceanFoamGain.gain.value = 0.0;
      foamSrc.connect(foamFilter);
      foamFilter.connect(this.oceanFoamGain);
      this.oceanFoamGain.connect(this.oceanMuffleFilter);
      foamSrc.start();

      // 2a. Storm/Cloudy Wind Channel (strictly 0.0 in calm Clear weather!)
      const windSrc = this.ctx.createBufferSource();
      windSrc.buffer = this.pinkNoiseBuffer;
      windSrc.loop = true;
      windSrc.playbackRate.value = 0.88;
      this.windFilter = this.ctx.createBiquadFilter();
      this.windFilter.type = 'bandpass';
      this.windFilter.frequency.value = 680;
      this.windFilter.Q.value = 1.6;
      this.windGain = this.ctx.createGain();
      this.windGain.gain.value = 0.0;
      windSrc.connect(this.windFilter);
      this.windFilter.connect(this.windGain);
      this.windGain.connect(this.masterGain);
      windSrc.start();

      // 2b. Localized Rustling Leaves Channel (only during breezy/cloudy weather near trees!)
      const leafSrc = this.ctx.createBufferSource();
      leafSrc.buffer = this.whiteNoiseBuffer;
      leafSrc.loop = true;
      leafSrc.playbackRate.value = 0.75;
      const leafFilter = this.ctx.createBiquadFilter();
      leafFilter.type = 'bandpass';
      leafFilter.frequency.value = 3400;
      leafFilter.Q.value = 1.4;
      this.leafRustleGain = this.ctx.createGain();
      this.leafRustleGain.gain.value = 0.0;
      leafSrc.connect(leafFilter);
      leafFilter.connect(this.leafRustleGain);
      this.leafRustleGain.connect(this.masterGain);
      leafSrc.start();

      // 3a. Rain Mid-Body Channel (1350Hz)
      const rainMidSrc = this.ctx.createBufferSource();
      rainMidSrc.buffer = this.whiteNoiseBuffer;
      rainMidSrc.loop = true;
      const rainMidFilter = this.ctx.createBiquadFilter();
      rainMidFilter.type = 'bandpass';
      rainMidFilter.frequency.value = 1350;
      rainMidFilter.Q.value = 0.65;
      this.rainMidGain = this.ctx.createGain();
      this.rainMidGain.gain.value = 0.0;
      rainMidSrc.connect(rainMidFilter);
      rainMidFilter.connect(this.rainMidGain);
      this.rainMidGain.connect(this.masterGain);
      rainMidSrc.start();

      // 3b. Rain Crisp Droplet Shimmer Channel (3400Hz)
      const rainHighSrc = this.ctx.createBufferSource();
      rainHighSrc.buffer = this.whiteNoiseBuffer;
      rainHighSrc.loop = true;
      rainHighSrc.playbackRate.value = 1.25;
      const rainHighFilter = this.ctx.createBiquadFilter();
      rainHighFilter.type = 'bandpass';
      rainHighFilter.frequency.value = 3400;
      rainHighFilter.Q.value = 0.9;
      this.rainHighGain = this.ctx.createGain();
      this.rainHighGain.gain.value = 0.0;
      rainHighSrc.connect(rainHighFilter);
      rainHighFilter.connect(this.rainHighGain);
      this.rainHighGain.connect(this.masterGain);
      rainHighSrc.start();

      this.initialized = true;
      this.ensureSoundtrackDecodedAndPlaying();
    } catch {
      this.initialized = false;
    }
  }
}
