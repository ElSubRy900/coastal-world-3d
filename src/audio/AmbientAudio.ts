import type { SurfaceType } from '../types';
import { WATERLINE_Z } from '../world/TerrainElevation';

export interface AudioDebugState {
  state: string;
  enabled: boolean;
  volume: number;
  initialized: boolean;
  footstepsPlayed: number;
  lastSurface: SurfaceType | null;
  oceanGain: number;
  foamGain: number;
  windGain: number;
  rainGain: number;
}

export class AmbientAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;

  private oceanSwellGain: GainNode | null = null;
  private oceanFoamGain: GainNode | null = null;
  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private rainMidGain: GainNode | null = null;
  private rainHighGain: GainNode | null = null;

  private pinkNoiseBuffer: AudioBuffer | null = null;
  private whiteNoiseBuffer: AudioBuffer | null = null;
  private silentUnlockBuffer: AudioBuffer | null = null;

  private enabled = true;
  private masterVolume = 0.85;
  private initialized = false;

  // Ambient wildlife synthesis timers (zero per-frame heap allocations!)
  private seagullTimer = 5.5;
  private songbirdTimer = 4.2;
  private cricketTimer = 1.8;
  private stepParity = 0;

  // Verification / debug counters
  private footstepsPlayed = 0;
  private lastSurface: SurfaceType | null = null;
  private lastOceanTarget = 0;
  private lastFoamTarget = 0;
  private lastWindTarget = 0;
  private lastRainTarget = 0;

  private readonly boundUnlockHandler: () => void;
  private readonly boundVisibilityHandler: () => void;

  constructor(initialVolume = 0.85, initialEnabled = true) {
    this.masterVolume = Math.max(0, Math.min(1, initialVolume));
    this.enabled = initialEnabled;

    this.boundUnlockHandler = () => {
      this.unlockAndStart();
    };
    this.boundVisibilityHandler = () => {
      this.handleVisibilityChange();
    };

    // Guaranteed Android Chrome & iOS Safari audio unlock:
    // Listen in capture phase on non-preventDefault gesture completion events
    // (pointerup / touchend / click / keydown) so joystick preventDefault never blocks Web Audio!
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('pointerup', this.boundUnlockHandler, opts);
    window.addEventListener('touchend', this.boundUnlockHandler, opts);
    window.addEventListener('click', this.boundUnlockHandler, opts);
    window.addEventListener('keydown', this.boundUnlockHandler, opts);
    document.addEventListener('visibilitychange', this.boundVisibilityHandler);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) {
      this.unlockAndStart();
    }
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(enabled ? this.masterVolume : 0.0, now, 0.14);
  }

  public setVolume(volume: number): void {
    this.masterVolume = Math.max(0, Math.min(1, volume));
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(
      this.enabled ? this.masterVolume : 0.0,
      now,
      0.08
    );
  }

  public unlockAndStart(): void {
    if (!this.initialized) {
      this.initGraph();
    }
    if (!this.ctx) return;

    if (this.ctx.state !== 'running') {
      // Play 1-sample silent buffer to wake Android Chrome / iOS hardware audio pipeline
      if (this.silentUnlockBuffer) {
        try {
          const silentSrc = this.ctx.createBufferSource();
          silentSrc.buffer = this.silentUnlockBuffer;
          silentSrc.connect(this.ctx.destination);
          silentSrc.start(0);
        } catch {
          // Ignore transient decode/start errors
        }
      }
      this.ctx
        .resume()
        .then(() => {
          this.syncMasterGain();
        })
        .catch(() => {});
    } else {
      this.syncMasterGain();
    }
  }

  public getDebugState(): AudioDebugState {
    return {
      state: this.ctx ? this.ctx.state : 'uninitialized',
      enabled: this.enabled,
      volume: Number(this.masterVolume.toFixed(2)),
      initialized: this.initialized,
      footstepsPlayed: this.footstepsPlayed,
      lastSurface: this.lastSurface,
      oceanGain: Number(this.lastOceanTarget.toFixed(3)),
      foamGain: Number(this.lastFoamTarget.toFixed(3)),
      windGain: Number(this.lastWindTarget.toFixed(3)),
      rainGain: Number(this.lastRainTarget.toFixed(3)),
    };
  }

  public update(
    dt: number,
    playerX: number,
    playerZ: number,
    nightFactor: number,
    windStrength: number,
    rainIntensity: number
  ): void {
    if (!this.ctx || !this.initialized || !this.enabled) return;
    if (this.ctx.state !== 'running') return;

    const now = this.ctx.currentTime;

    // 1. Spatial Ocean Waves & Shoreline Surf Wash (tuned for phone speakers 200Hz–2200Hz)
    const distToShore = Math.max(0, WATERLINE_Z - playerZ);
    const shoreProximity = Math.max(0.18, 1.0 - Math.min(1, distToShore / 118.0));
    const wavePhase = now * 0.72;
    const swellWave = 0.68 + Math.sin(wavePhase) * 0.24 + Math.sin(now * 1.18 + 0.6) * 0.1;
    // Foam wash peaks ~1.1s after the swell crest as water rushes up the beach/seawall
    const foamCycle = Math.max(0, Math.sin(wavePhase - 0.85));
    const foamWave = 0.35 + foamCycle * foamCycle * 0.72;

    const nightCalm = 1.0 - nightFactor * 0.16;
    const targetSwell = shoreProximity * swellWave * (0.42 + windStrength * 0.2) * nightCalm;
    const targetFoam = shoreProximity * foamWave * (0.24 + windStrength * 0.16) * nightCalm;

    this.lastOceanTarget = targetSwell;
    this.lastFoamTarget = targetFoam;
    this.oceanSwellGain?.gain.setTargetAtTime(targetSwell, now, 0.22);
    this.oceanFoamGain?.gain.setTargetAtTime(targetFoam, now, 0.22);

    // 2. Audible Coastal Breeze & Storm Gusts (480Hz–1050Hz)
    const windGust = 0.78 + Math.sin(now * 0.41) * 0.16 + Math.sin(now * 0.93) * 0.08;
    const targetWind = (0.09 + windStrength * 0.32) * windGust;
    this.lastWindTarget = targetWind;
    this.windGain?.gain.setTargetAtTime(targetWind, now, 0.25);
    this.windFilter?.frequency.setTargetAtTime(480 + windStrength * 580, now, 0.28);

    // 3. Multi-Layer Rain Patter (mid body + crisp droplet shimmer)
    const targetRainMid = rainIntensity * 0.42;
    const targetRainHigh = rainIntensity * 0.26;
    this.lastRainTarget = targetRainMid;
    this.rainMidGain?.gain.setTargetAtTime(targetRainMid, now, 0.22);
    this.rainHighGain?.gain.setTargetAtTime(targetRainHigh, now, 0.22);

    // 4. Daytime Coastal Seagulls near the Sea (z > 4, calm/cloudy weather)
    if (nightFactor < 0.35 && rainIntensity < 0.45 && playerZ > 4.0) {
      this.seagullTimer -= dt;
      if (this.seagullTimer <= 0) {
        this.seagullTimer = 10.5 + Math.random() * 11.5;
        const pan = Math.max(-0.75, Math.min(0.75, (Math.random() - 0.5) * 1.4 - playerX * 0.004));
        this.playSeagullCall(pan, shoreProximity);
      }
    }

    // 5. Daytime Songbirds near Town & Neighbourhood Trees (z < 28, dry weather)
    if (nightFactor < 0.35 && rainIntensity < 0.35 && playerZ < 28.0) {
      this.songbirdTimer -= dt;
      if (this.songbirdTimer <= 0) {
        this.songbirdTimer = 7.5 + Math.random() * 9.5;
        const inlandWeight = Math.min(1, Math.max(0.25, (28.0 - playerZ) / 48.0));
        this.playSongbirdChirp((Math.random() - 0.5) * 1.2, inlandWeight);
      }
    }

    // 6. Nighttime Peaceful Crickets near Lawns, Trees & Houses (z < 38, dry night)
    if (nightFactor > 0.45 && rainIntensity < 0.3 && playerZ < 38.0) {
      this.cricketTimer -= dt;
      if (this.cricketTimer <= 0) {
        this.cricketTimer = 2.4 + Math.random() * 3.6;
        const inlandWeight = Math.min(1, Math.max(0.28, (38.0 - playerZ) / 52.0));
        this.playNightCricket((Math.random() - 0.5) * 1.35, nightFactor * inlandWeight);
      }
    }
  }

  public playFootstep(surface: SurfaceType, isRunning: boolean, wetness = 0): void {
    this.footstepsPlayed++;
    this.lastSurface = surface;

    if (!this.ctx || !this.initialized || !this.enabled || !this.masterGain) return;
    if (this.ctx.state !== 'running') return;
    if (!this.pinkNoiseBuffer || !this.whiteNoiseBuffer) return;

    const now = this.ctx.currentTime;
    this.stepParity = 1 - this.stepParity;
    const pitchVar = (this.stepParity === 0 ? 0.96 : 1.05) * (0.96 + Math.random() * 0.08);
    const velGain = isRunning ? 1.0 : 0.72;

    if (surface === 'wood') {
      // Hollow wooden boardwalk/pier plank resonance + heel knock
      const osc = this.ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(195 * pitchVar, now);
      osc.frequency.exponentialRampToValueAtTime(92 * pitchVar, now + 0.075);

      const oscEnv = this.ctx.createGain();
      oscEnv.gain.setValueAtTime(0.001, now);
      oscEnv.gain.linearRampToValueAtTime(0.26 * velGain, now + 0.008);
      oscEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
      osc.connect(oscEnv);
      oscEnv.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.11);

      // Crisp woody board knock (520Hz + 1300Hz)
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.pinkNoiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(540 * pitchVar, now);
      bp.Q.value = 2.4;

      const nEnv = this.ctx.createGain();
      nEnv.gain.setValueAtTime(0.001, now);
      nEnv.gain.linearRampToValueAtTime(0.38 * velGain, now + 0.006);
      nEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
      noise.connect(bp);
      bp.connect(nEnv);
      nEnv.connect(this.masterGain);
      noise.start(now, Math.random() * 2.5, 0.12);
    } else if (surface === 'pavement') {
      // Crisp stone/concrete heel-toe tap
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.whiteNoiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1180 * pitchVar, now);
      bp.Q.value = 1.6;

      const nEnv = this.ctx.createGain();
      nEnv.gain.setValueAtTime(0.001, now);
      nEnv.gain.linearRampToValueAtTime(0.28 * velGain, now + 0.005);
      nEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.068);
      noise.connect(bp);
      bp.connect(nEnv);
      nEnv.connect(this.masterGain);
      noise.start(now, Math.random() * 1.2, 0.09);

      // Subtle low shoe-sole thump
      const thump = this.ctx.createOscillator();
      thump.type = 'sine';
      thump.frequency.setValueAtTime(240 * pitchVar, now);
      thump.frequency.exponentialRampToValueAtTime(105 * pitchVar, now + 0.042);
      const tEnv = this.ctx.createGain();
      tEnv.gain.setValueAtTime(0.001, now);
      tEnv.gain.linearRampToValueAtTime(0.14 * velGain, now + 0.004);
      tEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      thump.connect(tEnv);
      tEnv.connect(this.masterGain);
      thump.start(now);
      thump.stop(now + 0.06);
    } else if (surface === 'sand') {
      // Soft granular beach sand crunch & slide
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.whiteNoiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(1950 * pitchVar, now);
      bp.frequency.exponentialRampToValueAtTime(1250 * pitchVar, now + 0.11);
      bp.Q.value = 0.9;

      const nEnv = this.ctx.createGain();
      nEnv.gain.setValueAtTime(0.001, now);
      nEnv.gain.linearRampToValueAtTime(0.24 * velGain, now + 0.022);
      nEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
      noise.connect(bp);
      bp.connect(nEnv);
      nEnv.connect(this.masterGain);
      noise.start(now, Math.random() * 1.2, 0.16);
    } else {
      // 'grass': soft natural lawn brush & earth step
      const noise = this.ctx.createBufferSource();
      noise.buffer = this.pinkNoiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(2100 * pitchVar, now);
      bp.Q.value = 1.1;

      const nEnv = this.ctx.createGain();
      nEnv.gain.setValueAtTime(0.001, now);
      nEnv.gain.linearRampToValueAtTime(0.22 * velGain, now + 0.018);
      nEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.11);
      noise.connect(bp);
      bp.connect(nEnv);
      nEnv.connect(this.masterGain);
      noise.start(now, Math.random() * 2.5, 0.14);
    }

    // Subtle wet surface splash shimmer when raining or ground is wet
    if (wetness > 0.35) {
      const splash = this.ctx.createBufferSource();
      splash.buffer = this.whiteNoiseBuffer;
      const hp = this.ctx.createBiquadFilter();
      hp.type = 'bandpass';
      hp.frequency.setValueAtTime(3250 * pitchVar, now);
      hp.Q.value = 0.85;

      const sEnv = this.ctx.createGain();
      const splashGain = 0.16 * velGain * wetness;
      sEnv.gain.setValueAtTime(0.001, now);
      sEnv.gain.linearRampToValueAtTime(splashGain, now + 0.012);
      sEnv.gain.exponentialRampToValueAtTime(0.001, now + 0.09);
      splash.connect(hp);
      hp.connect(sEnv);
      sEnv.connect(this.masterGain);
      splash.start(now, Math.random() * 1.2, 0.11);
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

    // 1. Sharp sky crack (audible on phone speakers 820Hz -> 160Hz)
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

    // 2. Deep rolling thunder body (360Hz -> 105Hz)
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
      const peak = 0.042 * weight;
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

    // 3 short crisp pulses typical of peaceful coastal evening crickets
    for (let p = 0; p < 3; p++) {
      const t0 = now + p * 0.072;
      const osc = this.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(carrierFreq, t0);

      const env = this.ctx.createGain();
      const peak = 0.032 * weight;
      env.gain.setValueAtTime(0.0004, t0);
      env.gain.linearRampToValueAtTime(peak, t0 + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0004, t0 + 0.048);

      osc.connect(env);
      env.connect(dest);
      osc.start(t0);
      osc.stop(t0 + 0.055);
    }
  }

  private handleVisibilityChange(): void {
    if (!this.ctx) return;
    if (document.hidden) {
      if (this.ctx.state === 'running') {
        this.ctx.suspend().catch(() => {});
      }
    } else if (this.enabled) {
      this.ctx
        .resume()
        .then(() => this.syncMasterGain())
        .catch(() => {});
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
      this.ctx.onstatechange = () => {
        if (this.ctx?.state === 'running') {
          this.syncMasterGain();
        }
      };

      // Gentle master limiter so layered surf + footsteps + thunder never clip phone speakers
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

      const sampleRate = this.ctx.sampleRate;

      // 1-sample silent buffer used to reliably wake mobile audio hardware on touch/click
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

      // 2-second crisp white noise buffer (surf foam, rain droplets, sand/pavement steps)
      const whiteLen = sampleRate * 2;
      this.whiteNoiseBuffer = this.ctx.createBuffer(1, whiteLen, sampleRate);
      const whiteOut = this.whiteNoiseBuffer.getChannelData(0);
      for (let i = 0; i < whiteLen; i++) {
        whiteOut[i] = (Math.random() * 2 - 1) * 0.45;
      }

      // 1a. Ocean Swell Channel (warm 320Hz band audible on mobile speakers)
      const swellSrc = this.ctx.createBufferSource();
      swellSrc.buffer = this.pinkNoiseBuffer;
      swellSrc.loop = true;
      const swellFilter = this.ctx.createBiquadFilter();
      swellFilter.type = 'bandpass';
      swellFilter.frequency.value = 320;
      swellFilter.Q.value = 0.72;
      this.oceanSwellGain = this.ctx.createGain();
      this.oceanSwellGain.gain.value = 0.22;
      swellSrc.connect(swellFilter);
      swellFilter.connect(this.oceanSwellGain);
      this.oceanSwellGain.connect(this.masterGain);
      swellSrc.start();

      // 1b. Shoreline Surf Foam Wash Channel (bright 1350Hz surf rush)
      const foamSrc = this.ctx.createBufferSource();
      foamSrc.buffer = this.whiteNoiseBuffer;
      foamSrc.loop = true;
      const foamFilter = this.ctx.createBiquadFilter();
      foamFilter.type = 'bandpass';
      foamFilter.frequency.value = 1350;
      foamFilter.Q.value = 0.82;
      this.oceanFoamGain = this.ctx.createGain();
      this.oceanFoamGain.gain.value = 0.12;
      foamSrc.connect(foamFilter);
      foamFilter.connect(this.oceanFoamGain);
      this.oceanFoamGain.connect(this.masterGain);
      foamSrc.start();

      // 2. Coastal Breeze / Wind Channel
      const windSrc = this.ctx.createBufferSource();
      windSrc.buffer = this.pinkNoiseBuffer;
      windSrc.loop = true;
      windSrc.playbackRate.value = 0.88;
      this.windFilter = this.ctx.createBiquadFilter();
      this.windFilter.type = 'bandpass';
      this.windFilter.frequency.value = 540;
      this.windFilter.Q.value = 1.4;
      this.windGain = this.ctx.createGain();
      this.windGain.gain.value = 0.08;
      windSrc.connect(this.windFilter);
      this.windFilter.connect(this.windGain);
      this.windGain.connect(this.masterGain);
      windSrc.start();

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
    } catch {
      this.initialized = false;
    }
  }
}
