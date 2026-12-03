import type {
  CameraMode,
  GameSettings,
  MovementInputState,
  QualityPreset,
  WeatherMode,
} from '../types';

export interface UICallbacks {
  onLookDelta: (dx: number, dy: number) => void;
  onZoomDelta: (delta: number) => void;
  onCameraModeChange: (mode: CameraMode) => void;
  onWeatherModeChange: (mode: WeatherMode) => void;
  onAutoTimeChange: (auto: boolean) => void;
  onManualTimeChange: (hours: number) => void;
  onCycleSpeedChange: (speed: number) => void;
  onQualityChange: (quality: QualityPreset) => void;
  onMusicToggle: (enabled: boolean) => void;
  onMusicVolumeChange: (volume: number) => void;
  onSoundToggle: (enabled: boolean) => void;
  onVolumeChange: (volume: number) => void;
  onSitActionClick: () => void;
  onViewportTap: (clientX: number, clientY: number) => void;
  onFirstInteraction: () => void;
}

export class InputAndUI {
  public readonly movementState: MovementInputState = {
    moveX: 0,
    moveY: 0,
    magnitude: 0,
    sprint: false,
  };

  private readonly settings: GameSettings;
  private readonly callbacks: UICallbacks;

  // Strict pointerId isolation between bottom-left analog joystick, bottom-right Run button & viewport look
  private joystickPointerId: number | null = null;
  private joystickCenterX = 0;
  private joystickCenterY = 0;
  private joystickMaxRadius = 38;
  private joyX = 0;
  private joyY = 0;
  private joyMag = 0;

  private runPointerId: number | null = null;
  private runButtonHeld = false;
  private runLastX = 0;
  private runLastY = 0;

  private readonly lookPointers = new Map<
    number,
    { x: number; y: number; startX: number; startY: number; startTime: number }
  >();
  private lastPinchDist: number | null = null;
  private readonly keyState = new Set<string>();

  private readonly joystickBase: HTMLElement;
  private readonly joystickKnob: HTMLElement;
  private readonly runBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly sitActionBtn: HTMLButtonElement;
  private readonly sitActionLabel: HTMLElement;
  private readonly backdropEl: HTMLElement;
  private readonly modalEl: HTMLElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly timeSlider: HTMLInputElement;
  private readonly timeLabel: HTMLElement;
  private readonly autoTimeToggle: HTMLInputElement;
  private readonly speedSlider: HTMLInputElement;
  private readonly speedLabel: HTMLElement;
  private readonly weatherBadge: HTMLElement;
  private readonly musicToggle: HTMLInputElement;
  private readonly musicVolumeSlider: HTMLInputElement;
  private readonly musicVolumeLabel: HTMLElement;
  private readonly audioToggle: HTMLInputElement;
  private readonly volumeSlider: HTMLInputElement;
  private readonly volumeLabel: HTMLElement;

  private sitPromptVisible = false;
  private sitPromptSeated = false;
  private sitPromptText = '';

  constructor(
    viewportEl: HTMLElement,
    initialSettings: GameSettings,
    callbacks: UICallbacks
  ) {
    this.settings = initialSettings;
    this.callbacks = callbacks;

    this.joystickBase = document.getElementById('joystick-base') as HTMLElement;
    this.joystickKnob = document.getElementById('joystick-knob') as HTMLElement;
    this.runBtn = document.getElementById('btn-run') as HTMLButtonElement;
    this.settingsBtn = document.getElementById('btn-settings') as HTMLButtonElement;
    this.sitActionBtn = document.getElementById('btn-sit-action') as HTMLButtonElement;
    this.sitActionLabel = document.getElementById('sit-action-label') as HTMLElement;
    this.backdropEl = document.getElementById('settings-backdrop') as HTMLElement;
    this.modalEl = document.getElementById('settings-modal') as HTMLElement;
    this.closeBtn = document.getElementById('btn-close-settings') as HTMLButtonElement;
    this.timeSlider = document.getElementById('slider-time') as HTMLInputElement;
    this.timeLabel = document.getElementById('label-time-value') as HTMLElement;
    this.autoTimeToggle = document.getElementById('toggle-auto-time') as HTMLInputElement;
    this.speedSlider = document.getElementById('slider-cycle-speed') as HTMLInputElement;
    this.speedLabel = document.getElementById('label-speed-value') as HTMLElement;
    this.weatherBadge = document.getElementById('weather-status-badge') as HTMLElement;
    this.musicToggle = document.getElementById('toggle-music') as HTMLInputElement;
    this.musicVolumeSlider = document.getElementById('slider-music-volume') as HTMLInputElement;
    this.musicVolumeLabel = document.getElementById('label-music-volume-value') as HTMLElement;
    this.audioToggle = document.getElementById('toggle-audio') as HTMLInputElement;
    this.volumeSlider = document.getElementById('slider-volume') as HTMLInputElement;
    this.volumeLabel = document.getElementById('label-volume-value') as HTMLElement;

    this.setupAnalogJoystick();
    this.setupRunButton();
    this.setupViewportMultiTouchLook(viewportEl);
    this.setupKeyboardSupport();
    this.setupSettingsModal();
    this.setupSitActionButton();
    this.syncInitialUIState();
    this.updateTimeReadout(this.settings.timeOfDay);
  }

  public setSitPrompt(visible: boolean, seated: boolean, label = 'Sit & Rest'): void {
    const nextText = seated ? 'Stand Up' : label;
    if (
      visible === this.sitPromptVisible &&
      seated === this.sitPromptSeated &&
      nextText === this.sitPromptText
    ) {
      return;
    }
    this.sitPromptVisible = visible;
    this.sitPromptSeated = seated;
    this.sitPromptText = nextText;

    if (visible) {
      this.sitActionLabel.textContent = nextText;
      this.sitActionBtn.setAttribute('aria-label', nextText);
      this.sitActionBtn.hidden = false;
      this.sitActionBtn.classList.toggle('seated', seated);
      this.sitActionBtn.classList.add('visible');
    } else {
      this.sitActionBtn.classList.remove('visible', 'seated');
      this.sitActionBtn.hidden = true;
    }
  }

  public updateTimeReadout(hours: number): void {
    const wrapped = ((hours % 24) + 24) % 24;
    const h = Math.floor(wrapped);
    const m = Math.floor((wrapped - h) * 60);
    const formatted = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    if (this.timeLabel.textContent !== formatted) {
      this.timeLabel.textContent = formatted;
    }
    if (document.activeElement !== this.timeSlider) {
      this.timeSlider.value = wrapped.toFixed(2);
    }
  }

  public setWeatherStatusBadge(text: string): void {
    this.weatherBadge.textContent = text;
  }

  private notifyInteraction(): void {
    this.callbacks.onFirstInteraction();
  }

  private setupSitActionButton(): void {
    this.sitActionBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });
    this.sitActionBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.notifyInteraction();
      this.callbacks.onSitActionClick();
    });
  }

  private syncInitialUIState(): void {
    const qualityButtons = document.querySelectorAll<HTMLButtonElement>('[data-quality]');
    qualityButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.quality === this.settings.quality);
    });
    const camButtons = document.querySelectorAll<HTMLButtonElement>('[data-camera]');
    camButtons.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.camera === this.settings.cameraMode);
    });
    this.musicToggle.checked = this.settings.musicEnabled;
    const musicPct = Math.round(this.settings.musicVolume * 100);
    this.musicVolumeSlider.value = String(musicPct);
    this.musicVolumeLabel.textContent = `${musicPct}%`;

    this.audioToggle.checked = this.settings.soundEnabled;
    const volPct = Math.round(this.settings.soundVolume * 100);
    this.volumeSlider.value = String(volPct);
    this.volumeLabel.textContent = `${volPct}%`;
  }

  private setupAnalogJoystick(): void {
    const base = this.joystickBase;

    const updateStickFromClient = (clientX: number, clientY: number) => {
      const dx = clientX - this.joystickCenterX;
      const dy = clientY - this.joystickCenterY;
      const dist = Math.hypot(dx, dy);
      const maxR = this.joystickMaxRadius;

      let clampedX = dx;
      let clampedY = dy;
      if (dist > maxR && dist > 0.0001) {
        const scale = maxR / dist;
        clampedX = dx * scale;
        clampedY = dy * scale;
      }

      const normMag = Math.min(1, dist / maxR);
      this.joyX = clampedX / maxR;
      this.joyY = -clampedY / maxR; // Pushing UP (negative screen Y) = +1 forward
      this.joyMag = normMag;

      this.joystickKnob.style.transform = `translate3d(${clampedX.toFixed(1)}px, ${clampedY.toFixed(1)}px, 0px)`;
      this.recomputeMovementState();
    };

    const resetStick = () => {
      this.joystickPointerId = null;
      this.joyX = 0;
      this.joyY = 0;
      this.joyMag = 0;
      this.joystickKnob.style.transform = 'translate3d(0px, 0px, 0px)';
      base.classList.remove('active');
      this.recomputeMovementState();
    };

    base.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      this.notifyInteraction();

      if (this.joystickPointerId !== null) return;
      this.joystickPointerId = e.pointerId;

      const rect = base.getBoundingClientRect();
      this.joystickCenterX = rect.left + rect.width * 0.5;
      this.joystickCenterY = rect.top + rect.height * 0.5;
      this.joystickMaxRadius = Math.max(28, rect.width * 0.31);

      try {
        base.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events gracefully ignore capture
      }

      base.classList.add('active');
      updateStickFromClient(e.clientX, e.clientY);
    });

    base.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.joystickPointerId) return;
      e.stopPropagation();
      e.preventDefault();
      updateStickFromClient(e.clientX, e.clientY);
    });

    const onStickEnd = (e: PointerEvent) => {
      if (e.pointerId !== this.joystickPointerId) return;
      e.stopPropagation();
      resetStick();
    };

    base.addEventListener('pointerup', onStickEnd);
    base.addEventListener('pointercancel', onStickEnd);
    base.addEventListener('lostpointercapture', onStickEnd);
    base.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private setupRunButton(): void {
    const btn = this.runBtn;

    const releaseRun = () => {
      this.runPointerId = null;
      this.runButtonHeld = false;
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
      this.recomputeMovementState();
    };

    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      this.notifyInteraction();

      if (this.runPointerId !== null) return;
      this.runPointerId = e.pointerId;
      this.runButtonHeld = true;
      this.runLastX = e.clientX;
      this.runLastY = e.clientY;

      try {
        btn.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events gracefully ignore capture
      }

      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      this.recomputeMovementState();
    });

    // Multi-touch ergonomic comfort: dragging finger while holding Run ALSO rotates the camera smoothly!
    btn.addEventListener('pointermove', (e) => {
      if (e.pointerId !== this.runPointerId) return;
      e.stopPropagation();
      e.preventDefault();
      const dx = e.clientX - this.runLastX;
      const dy = e.clientY - this.runLastY;
      this.runLastX = e.clientX;
      this.runLastY = e.clientY;
      if (dx !== 0 || dy !== 0) {
        this.callbacks.onLookDelta(dx, dy);
      }
    });

    const onRunEnd = (e: PointerEvent) => {
      if (e.pointerId !== this.runPointerId) return;
      e.stopPropagation();
      releaseRun();
    };

    btn.addEventListener('pointerup', onRunEnd);
    btn.addEventListener('pointercancel', onRunEnd);
    btn.addEventListener('lostpointercapture', onRunEnd);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private setupViewportMultiTouchLook(viewportEl: HTMLElement): void {
    viewportEl.addEventListener('pointerdown', (e) => {
      // Strictly isolate from joystick & Run button pointerIds
      if (e.pointerId === this.joystickPointerId || e.pointerId === this.runPointerId) return;
      e.preventDefault();
      this.notifyInteraction();
      try {
        viewportEl.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events gracefully ignore capture
      }
      this.lookPointers.set(e.pointerId, {
        x: e.clientX,
        y: e.clientY,
        startX: e.clientX,
        startY: e.clientY,
        startTime: performance.now(),
      });
      if (this.lookPointers.size === 2) {
        this.lastPinchDist = this.computePinchDistance();
      }
    });

    viewportEl.addEventListener('pointermove', (e) => {
      if (e.pointerId === this.joystickPointerId || e.pointerId === this.runPointerId) return;
      const prev = this.lookPointers.get(e.pointerId);
      if (!prev) return;
      e.preventDefault();

      if (this.lookPointers.size === 1) {
        const dx = e.clientX - prev.x;
        const dy = e.clientY - prev.y;
        prev.x = e.clientX;
        prev.y = e.clientY;
        this.callbacks.onLookDelta(dx, dy);
      } else if (this.lookPointers.size >= 2) {
        prev.x = e.clientX;
        prev.y = e.clientY;
        const dist = this.computePinchDistance();
        if (this.lastPinchDist !== null && dist !== null) {
          const delta = (this.lastPinchDist - dist) * 0.035;
          this.callbacks.onZoomDelta(delta);
        }
        this.lastPinchDist = dist;
      }
    });

    const endLookPointer = (e: PointerEvent) => {
      const rec = this.lookPointers.get(e.pointerId);
      const wasSingle = this.lookPointers.size === 1;
      if (this.lookPointers.delete(e.pointerId) && this.lookPointers.size < 2) {
        this.lastPinchDist = null;
      }
      if (rec && wasSingle && e.type === 'pointerup') {
        const moveDist = Math.hypot(e.clientX - rec.startX, e.clientY - rec.startY);
        const elapsed = performance.now() - rec.startTime;
        if (moveDist < 12 && elapsed < 320) {
          this.callbacks.onViewportTap(e.clientX, e.clientY);
        }
      }
    };

    viewportEl.addEventListener('pointerup', endLookPointer);
    viewportEl.addEventListener('pointercancel', endLookPointer);
    viewportEl.addEventListener('lostpointercapture', endLookPointer);
    viewportEl.addEventListener('contextmenu', (e) => e.preventDefault());

    viewportEl.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.callbacks.onZoomDelta(e.deltaY * 0.01);
      },
      { passive: false }
    );

    const clearAllInputs = () => {
      this.joystickPointerId = null;
      this.joyX = 0;
      this.joyY = 0;
      this.joyMag = 0;
      this.joystickKnob.style.transform = 'translate3d(0px, 0px, 0px)';
      this.joystickBase.classList.remove('active');

      this.runPointerId = null;
      this.runButtonHeld = false;
      this.runBtn.classList.remove('active');
      this.runBtn.setAttribute('aria-pressed', 'false');

      this.lookPointers.clear();
      this.keyState.clear();
      this.lastPinchDist = null;
      this.recomputeMovementState();
    };

    window.addEventListener('blur', clearAllInputs);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearAllInputs();
    });
  }

  private computePinchDistance(): number | null {
    if (this.lookPointers.size < 2) return null;
    let first: { x: number; y: number } | null = null;
    for (const pt of this.lookPointers.values()) {
      if (!first) {
        first = pt;
      } else {
        return Math.hypot(first.x - pt.x, first.y - pt.y);
      }
    }
    return null;
  }

  private setupKeyboardSupport(): void {
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.backdropEl.hidden) {
        this.closeModal();
        return;
      }
      this.notifyInteraction();
      this.keyState.add(e.code);
      this.recomputeMovementState();
    });

    window.addEventListener('keyup', (e) => {
      this.keyState.delete(e.code);
      this.recomputeMovementState();
    });
  }

  private recomputeMovementState(): void {
    const keyY =
      (this.keyState.has('KeyW') || this.keyState.has('ArrowUp') ? 1 : 0) -
      (this.keyState.has('KeyS') || this.keyState.has('ArrowDown') ? 1 : 0);
    const keyX =
      (this.keyState.has('KeyD') || this.keyState.has('ArrowRight') ? 1 : 0) -
      (this.keyState.has('KeyA') || this.keyState.has('ArrowLeft') ? 1 : 0);
    const keyShift = this.keyState.has('ShiftLeft') || this.keyState.has('ShiftRight');
    const wantsRun = this.runButtonHeld || keyShift;

    if (this.joyMag > 0.08) {
      this.movementState.moveX = this.joyX;
      this.movementState.moveY = this.joyY;
      this.movementState.magnitude = this.joyMag;
      // Joystick NEVER auto-sprints: running requires explicitly holding Run button or Shift!
      this.movementState.sprint = wantsRun;
    } else if (keyX !== 0 || keyY !== 0) {
      const len = Math.hypot(keyX, keyY);
      this.movementState.moveX = keyX / len;
      this.movementState.moveY = keyY / len;
      this.movementState.magnitude = 1.0;
      this.movementState.sprint = wantsRun;
    } else {
      this.movementState.moveX = 0;
      this.movementState.moveY = 0;
      this.movementState.magnitude = 0;
      this.movementState.sprint = false;
    }
  }

  private setupSettingsModal(): void {
    const openModal = () => {
      this.notifyInteraction();
      this.backdropEl.hidden = false;
      this.settingsBtn.setAttribute('aria-expanded', 'true');
    };

    this.settingsBtn.addEventListener('click', openModal);
    this.closeBtn.addEventListener('click', () => this.closeModal());

    this.backdropEl.addEventListener('pointerdown', (e) => {
      if (e.target === this.backdropEl) {
        this.closeModal();
      }
    });
    this.modalEl.addEventListener('pointerdown', (e) => e.stopPropagation());

    const camButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-camera]')
    );
    for (const btn of camButtons) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.camera as CameraMode;
        this.settings.cameraMode = mode;
        for (const b of camButtons) b.classList.toggle('active', b === btn);
        this.callbacks.onCameraModeChange(mode);
      });
    }

    const weatherButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-weather]')
    );
    for (const btn of weatherButtons) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.weather as WeatherMode;
        this.settings.weatherMode = mode;
        for (const b of weatherButtons) b.classList.toggle('active', b === btn);
        this.callbacks.onWeatherModeChange(mode);
      });
    }

    this.autoTimeToggle.addEventListener('change', () => {
      this.settings.autoTime = this.autoTimeToggle.checked;
      this.callbacks.onAutoTimeChange(this.settings.autoTime);
    });

    this.timeSlider.addEventListener('input', () => {
      const val = parseFloat(this.timeSlider.value);
      this.settings.timeOfDay = val;
      this.updateTimeReadout(val);
      this.callbacks.onManualTimeChange(val);
    });

    this.speedSlider.addEventListener('input', () => {
      const val = parseFloat(this.speedSlider.value);
      this.settings.cycleSpeed = val;
      this.speedLabel.textContent = `${val.toFixed(1)}×`;
      this.callbacks.onCycleSpeedChange(val);
    });

    const qualityButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-quality]')
    );
    for (const btn of qualityButtons) {
      btn.addEventListener('click', () => {
        const q = btn.dataset.quality as QualityPreset;
        this.settings.quality = q;
        for (const b of qualityButtons) b.classList.toggle('active', b === btn);
        this.callbacks.onQualityChange(q);
      });
    }

    this.musicToggle.addEventListener('change', () => {
      this.settings.musicEnabled = this.musicToggle.checked;
      this.callbacks.onMusicToggle(this.settings.musicEnabled);
    });

    this.musicVolumeSlider.addEventListener('input', () => {
      const pct = Math.max(0, Math.min(100, parseInt(this.musicVolumeSlider.value, 10) || 0));
      const vol = pct / 100;
      this.settings.musicVolume = vol;
      this.musicVolumeLabel.textContent = `${pct}%`;
      this.callbacks.onMusicVolumeChange(vol);
    });

    this.audioToggle.addEventListener('change', () => {
      this.settings.soundEnabled = this.audioToggle.checked;
      this.callbacks.onSoundToggle(this.settings.soundEnabled);
    });

    this.volumeSlider.addEventListener('input', () => {
      const pct = Math.max(0, Math.min(100, parseInt(this.volumeSlider.value, 10) || 0));
      const vol = pct / 100;
      this.settings.soundVolume = vol;
      this.volumeLabel.textContent = `${pct}%`;
      this.callbacks.onVolumeChange(vol);
    });
  }

  private closeModal(): void {
    this.backdropEl.hidden = true;
    this.settingsBtn.setAttribute('aria-expanded', 'false');
  }
}
