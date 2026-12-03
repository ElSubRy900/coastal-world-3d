import { WATERLINE_Z } from '../world/TerrainElevation';

export class AmbientAudio {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private oceanGain: GainNode | null = null;
  private windGain: GainNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private rainGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private enabled = true;
  private initialized = false;

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!this.ctx || !this.masterGain) return;
    if (enabled && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    const now = this.ctx.currentTime;
    this.masterGain.gain.setTargetAtTime(enabled ? 0.55 : 0.0, now, 0.18);
  }

  public unlockAndStart(): void {
    if (!this.initialized) {
      this.initGraph();
    }
    if (this.ctx && this.ctx.state === 'suspended' && this.enabled) {
      this.ctx.resume().catch(() => {});
    }
  }

  public update(playerZ: number, windStrength: number, rainIntensity: number): void {
    if (!this.ctx || !this.initialized || !this.enabled) return;
    if (this.ctx.state !== 'running') return;

    const now = this.ctx.currentTime;
    // Ocean surf proximity: louder near promenade/beach (z > 15), gentle distant surf in neighbourhood
    const distToShore = Math.max(0, WATERLINE_Z - playerZ);
    const proximity = Math.max(0.14, 1.0 - Math.min(1, distToShore / 125.0));
    const surfSwell = 0.72 + Math.sin(now * 0.68) * 0.22 + Math.sin(now * 1.13) * 0.1;
    const targetOcean = proximity * surfSwell * (0.28 + windStrength * 0.14);

    this.oceanGain?.gain.setTargetAtTime(targetOcean, now, 0.25);

    // Coastal breeze / storm wind
    const windMod = 0.8 + Math.sin(now * 0.43) * 0.2;
    this.windGain?.gain.setTargetAtTime((0.03 + windStrength * 0.24) * windMod, now, 0.3);
    this.windFilter?.frequency.setTargetAtTime(260 + windStrength * 480, now, 0.3);

    // Steady rain patter
    this.rainGain?.gain.setTargetAtTime(rainIntensity * 0.34, now, 0.25);
  }

  public triggerThunder(distanceNorm = 0.4): void {
    if (!this.ctx || !this.initialized || !this.enabled || !this.noiseBuffer || !this.masterGain) {
      return;
    }
    if (this.ctx.state !== 'running') return;

    const delaySec = 0.15 + distanceNorm * 1.1;
    const startTime = this.ctx.currentTime + delaySec;
    const duration = 3.6;

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;

    // Low-pass filter sweeping down from sharp thunder crack (420 Hz) to deep rolling sub-bass (68 Hz)
    const lpf = this.ctx.createBiquadFilter();
    lpf.type = 'lowpass';
    lpf.Q.value = 1.4;
    lpf.frequency.setValueAtTime(420 - distanceNorm * 180, startTime);
    lpf.frequency.exponentialRampToValueAtTime(65, startTime + duration * 0.8);

    const env = this.ctx.createGain();
    const peak = 0.85 * (1.0 - distanceNorm * 0.35);
    env.gain.setValueAtTime(0.001, startTime);
    env.gain.linearRampToValueAtTime(peak, startTime + 0.06);
    env.gain.exponentialRampToValueAtTime(peak * 0.48, startTime + 0.38);
    env.gain.linearRampToValueAtTime(peak * 0.65, startTime + 0.62); // secondary cloud roll
    env.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

    src.connect(lpf);
    lpf.connect(env);
    env.connect(this.masterGain);

    src.start(startTime);
    src.stop(startTime + duration + 0.05);
  }

  private initGraph(): void {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    try {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.enabled ? 0.55 : 0.0;
      this.masterGain.connect(this.ctx.destination);

      // Generate 4-second seamless pink/brown noise buffer
      const sampleRate = this.ctx.sampleRate;
      const length = sampleRate * 4;
      this.noiseBuffer = this.ctx.createBuffer(1, length, sampleRate);
      const out = this.noiseBuffer.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
      }

      // 1. Gentle Ocean Waves Channel
      const oceanSrc = this.ctx.createBufferSource();
      oceanSrc.buffer = this.noiseBuffer;
      oceanSrc.loop = true;
      const oceanFilter = this.ctx.createBiquadFilter();
      oceanFilter.type = 'lowpass';
      oceanFilter.frequency.value = 340;
      this.oceanGain = this.ctx.createGain();
      this.oceanGain.gain.value = 0.12;
      oceanSrc.connect(oceanFilter);
      oceanFilter.connect(this.oceanGain);
      this.oceanGain.connect(this.masterGain);
      oceanSrc.start();

      // 2. Coastal Breeze / Wind Channel
      const windSrc = this.ctx.createBufferSource();
      windSrc.buffer = this.noiseBuffer;
      windSrc.loop = true;
      windSrc.playbackRate.value = 0.82;
      this.windFilter = this.ctx.createBiquadFilter();
      this.windFilter.type = 'bandpass';
      this.windFilter.frequency.value = 320;
      this.windFilter.Q.value = 1.8;
      this.windGain = this.ctx.createGain();
      this.windGain.gain.value = 0.04;
      windSrc.connect(this.windFilter);
      this.windFilter.connect(this.windGain);
      this.windGain.connect(this.masterGain);
      windSrc.start();

      // 3. Rain Patter Channel
      const rainSrc = this.ctx.createBufferSource();
      rainSrc.buffer = this.noiseBuffer;
      rainSrc.loop = true;
      rainSrc.playbackRate.value = 1.45;
      const rainFilter = this.ctx.createBiquadFilter();
      rainFilter.type = 'bandpass';
      rainFilter.frequency.value = 1650;
      rainFilter.Q.value = 0.65;
      this.rainGain = this.ctx.createGain();
      this.rainGain.gain.value = 0.0;
      rainSrc.connect(rainFilter);
      rainFilter.connect(this.rainGain);
      this.rainGain.connect(this.masterGain);
      rainSrc.start();

      this.initialized = true;
    } catch {
      this.initialized = false;
    }
  }
}
