import type {
  CameraMode,
  GameSettings,
  MovementInputState,
  QualityPreset,
  WeatherMode,
} from '../types';

type DirectionKey = 'forward' | 'backward' | 'left' | 'right';

export interface UICallbacks {
  onLookDelta: (dx: number, dy: number) => void;
  onZoomDelta: (delta: number) => void;
  onCameraModeChange: (mode: CameraMode) => void;
  onWeatherModeChange: (mode: WeatherMode) => void;
  onAutoTimeChange: (auto: boolean) => void;
  onManualTimeChange: (hours: number) => void;
  onCycleSpeedChange: (speed: number) => void;
  onQualityChange: (quality: QualityPreset) => void;
  onSoundToggle: (enabled: boolean) => void;
  onFirstInteraction: () => void;
}

export class InputAndUI {
  public readonly movementState: MovementInputState = {
    forward: false,
    backward: false,
    left: false,
    right: false,
    sprint: false,
  };

  private readonly settings: GameSettings;
  private readonly callbacks: UICallbacks;

  // Independent multi-touch pointer tracking maps (Galaxy Z Fold 5 dual-thumb separation!)
  private readonly padPointers = new Map<number, DirectionKey>();
  private readonly lookPointers = new Map<number, { x: number; y: number }>();
  private lastPinchDist: number | null = null;

  private readonly keyState = new Set<string>();
  private sprintToggled = false;
  private interacted = false;

  private readonly dirButtons: Record<DirectionKey, HTMLButtonElement>;
  private readonly sprintBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly backdropEl: HTMLElement;
  private readonly modalEl: HTMLElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly timeSlider: HTMLInputElement;
  private readonly timeLabel: HTMLElement;
  private readonly autoTimeToggle: HTMLInputElement;
  private readonly speedSlider: HTMLInputElement;
  private readonly speedLabel: HTMLElement;
  private readonly weatherBadge: HTMLElement;

  constructor(
    viewportEl: HTMLElement,
    initialSettings: GameSettings,
    callbacks: UICallbacks
  ) {
    this.settings = initialSettings;
    this.callbacks = callbacks;

    this.dirButtons = {
      forward: document.getElementById('btn-forward') as HTMLButtonElement,
      backward: document.getElementById('btn-backward') as HTMLButtonElement,
      left: document.getElementById('btn-left') as HTMLButtonElement,
      right: document.getElementById('btn-right') as HTMLButtonElement,
    };
    this.sprintBtn = document.getElementById('btn-sprint') as HTMLButtonElement;
    this.settingsBtn = document.getElementById('btn-settings') as HTMLButtonElement;
    this.backdropEl = document.getElementById('settings-backdrop') as HTMLElement;
    this.modalEl = document.getElementById('settings-modal') as HTMLElement;
    this.closeBtn = document.getElementById('btn-close-settings') as HTMLButtonElement;
    this.timeSlider = document.getElementById('slider-time') as HTMLInputElement;
    this.timeLabel = document.getElementById('label-time-value') as HTMLElement;
    this.autoTimeToggle = document.getElementById('toggle-auto-time') as HTMLInputElement;
    this.speedSlider = document.getElementById('slider-cycle-speed') as HTMLInputElement;
    this.speedLabel = document.getElementById('label-speed-value') as HTMLElement;
    this.weatherBadge = document.getElementById('weather-status-badge') as HTMLElement;

    this.setupMovementPadMultiTouch();
    this.setupViewportMultiTouchLook(viewportEl);
    this.setupKeyboardSupport();
    this.setupSettingsModal();
    this.updateTimeReadout(this.settings.timeOfDay);
  }

  public updateTimeReadout(hours: number): void {
    const wrapped = ((hours % 24) + 24) % 24;
    const h = Math.floor(wrapped);
    const m = Math.floor((wrapped - h) * 60);
    const formatted = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    this.timeLabel.textContent = formatted;
    if (document.activeElement !== this.timeSlider) {
      this.timeSlider.value = wrapped.toFixed(2);
    }
  }

  public setWeatherStatusBadge(text: string): void {
    this.weatherBadge.textContent = text;
  }

  private notifyInteraction(): void {
    if (!this.interacted) {
      this.interacted = true;
      this.callbacks.onFirstInteraction();
    }
  }

  private setupMovementPadMultiTouch(): void {
    const pad = document.getElementById('movement-pad') as HTMLElement;

    const resolveDirFromElement = (el: Element | null): DirectionKey | null => {
      if (!el) return null;
      const btn = el.closest('button');
      if (!btn) return null;
      if (btn.id === 'btn-forward') return 'forward';
      if (btn.id === 'btn-backward') return 'backward';
      if (btn.id === 'btn-left') return 'left';
      if (btn.id === 'btn-right') return 'right';
      return null;
    };

    // Sprint toggle button
    this.sprintBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      this.notifyInteraction();
      this.sprintToggled = !this.sprintToggled;
      this.sprintBtn.classList.toggle('sprint-active', this.sprintToggled);
      this.sprintBtn.setAttribute('aria-pressed', String(this.sprintToggled));
      this.recomputeMovementState();
    });

    // Directional pad buttons with per-pointerId tracking + smooth thumb-slide support
    pad.addEventListener('pointerdown', (e) => {
      const target = e.target as Element | null;
      if (target?.closest('#btn-sprint')) return;
      e.stopPropagation();
      e.preventDefault();
      this.notifyInteraction();

      const dir = resolveDirFromElement(target);
      if (dir) {
        try {
          pad.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events without active pointer id capture gracefully ignored
        }
        this.padPointers.set(e.pointerId, dir);
        this.recomputeMovementState();
      }
    });

    pad.addEventListener('pointermove', (e) => {
      if (!this.padPointers.has(e.pointerId)) return;
      e.stopPropagation();
      e.preventDefault();
      const hovered = document.elementFromPoint(e.clientX, e.clientY);
      const dir = resolveDirFromElement(hovered);
      if (dir) {
        this.padPointers.set(e.pointerId, dir);
        this.recomputeMovementState();
      }
    });

    const releasePadPointer = (e: PointerEvent) => {
      if (this.padPointers.delete(e.pointerId)) {
        e.stopPropagation();
        this.recomputeMovementState();
      }
    };

    pad.addEventListener('pointerup', releasePadPointer);
    pad.addEventListener('pointercancel', releasePadPointer);
    pad.addEventListener('lostpointercapture', releasePadPointer);

    // Prevent context menu on long-press on mobile browsers
    pad.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  private setupViewportMultiTouchLook(viewportEl: HTMLElement): void {
    viewportEl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.notifyInteraction();
      try {
        viewportEl.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic event capture errors
      }
      this.lookPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.lookPointers.size === 2) {
        this.lastPinchDist = this.computePinchDistance();
      }
    });

    viewportEl.addEventListener('pointermove', (e) => {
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
      this.lookPointers.delete(e.pointerId);
      if (this.lookPointers.size < 2) {
        this.lastPinchDist = null;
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

    // Clear stuck inputs on tab switch / fold transition blur
    const clearAllPointers = () => {
      this.padPointers.clear();
      this.lookPointers.clear();
      this.keyState.clear();
      this.lastPinchDist = null;
      this.recomputeMovementState();
    };
    window.addEventListener('blur', clearAllPointers);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) clearAllPointers();
    });
  }

  private computePinchDistance(): number | null {
    const pts = Array.from(this.lookPointers.values());
    if (pts.length < 2) return null;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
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
    let f = false;
    let b = false;
    let l = false;
    let r = false;

    for (const dir of this.padPointers.values()) {
      if (dir === 'forward') f = true;
      if (dir === 'backward') b = true;
      if (dir === 'left') l = true;
      if (dir === 'right') r = true;
    }

    this.dirButtons.forward.classList.toggle('pressed', f);
    this.dirButtons.backward.classList.toggle('pressed', b);
    this.dirButtons.left.classList.toggle('pressed', l);
    this.dirButtons.right.classList.toggle('pressed', r);

    if (this.keyState.has('KeyW') || this.keyState.has('ArrowUp')) f = true;
    if (this.keyState.has('KeyS') || this.keyState.has('ArrowDown')) b = true;
    if (this.keyState.has('KeyA') || this.keyState.has('ArrowLeft')) l = true;
    if (this.keyState.has('KeyD') || this.keyState.has('ArrowRight')) r = true;

    const keySprint = this.keyState.has('ShiftLeft') || this.keyState.has('ShiftRight');

    this.movementState.forward = f;
    this.movementState.backward = b;
    this.movementState.left = l;
    this.movementState.right = r;
    this.movementState.sprint = this.sprintToggled || keySprint;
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

    // 1. Camera Mode Buttons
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

    // 2. Weather Mode & Manual Preset Buttons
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

    // 3. Auto Day/Night Toggle, Manual Time Slider & Cycle Speed Slider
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

    // 4. Graphics Quality Selector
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

    // 5. Ambient Sound Toggle
    const audioToggle = document.getElementById('toggle-audio') as HTMLInputElement;
    audioToggle.addEventListener('change', () => {
      this.settings.soundEnabled = audioToggle.checked;
      this.callbacks.onSoundToggle(this.settings.soundEnabled);
    });
  }

  private closeModal(): void {
    this.backdropEl.hidden = true;
    this.settingsBtn.setAttribute('aria-expanded', 'false');
  }
}
