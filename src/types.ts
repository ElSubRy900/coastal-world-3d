export type CameraMode = 'first' | 'third' | 'orbit';

export type WeatherPreset = 'clear' | 'cloudy' | 'fog' | 'rain' | 'thunderstorm';

export type WeatherMode = 'auto' | 'live' | WeatherPreset;

export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra';

export type SurfaceType = 'wood' | 'pavement' | 'sand' | 'grass';

export interface GameSettings {
  cameraMode: CameraMode;
  weatherMode: WeatherMode;
  autoTime: boolean;
  timeOfDay: number; // 0..24 hours
  cycleSpeed: number; // multiplier 0.2..5
  quality: QualityPreset;
  soundEnabled: boolean;
  soundVolume: number; // 0..1 (default 0.85)
}

export interface MovementInputState {
  moveX: number; // -1 (left) .. +1 (right)
  moveY: number; // -1 (backward) .. +1 (forward)
  magnitude: number; // 0..1 analog intensity
  sprint: boolean; // outer ring auto-sprint or Shift key
}
