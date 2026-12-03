export type CameraMode = 'first' | 'third' | 'orbit';

export type WeatherPreset = 'clear' | 'cloudy' | 'fog' | 'rain' | 'thunderstorm';

export type WeatherMode = 'auto' | 'live' | WeatherPreset;

export type QualityPreset = 'low' | 'high' | 'ultra';

export interface GameSettings {
  cameraMode: CameraMode;
  weatherMode: WeatherMode;
  autoTime: boolean;
  timeOfDay: number; // 0..24 hours
  cycleSpeed: number; // multiplier 0.2..5
  quality: QualityPreset;
  soundEnabled: boolean;
}

export interface MovementInputState {
  forward: boolean;
  backward: boolean;
  left: boolean;
  right: boolean;
  sprint: boolean;
}
