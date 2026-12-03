import * as THREE from 'three';
import { Capsule } from 'three/addons/math/Capsule.js';
import { Octree } from 'three/addons/math/Octree.js';
import type { CameraMode, InteractiveSeat, MovementInputState, SurfaceType } from '../types';
import { PlayerAvatar } from './PlayerAvatar';
import {
  WATERLINE_Z,
  getSurfaceType,
  getTerrainHeight,
  getTownProfileY,
} from '../world/TerrainElevation';

const CAPSULE_RADIUS = 0.35;
const CAPSULE_HEIGHT = 1.70;
const SEATED_EYE_HEIGHT = 1.22;
const GRAVITY = 22.0;
const MIN_WALK_SPEED = 0.65;
const MAX_WALK_SPEED = 1.65;
const RUN_SPEED = 4.3;
const PHYSICS_STEPS = 4;
const JOYSTICK_DEADZONE = 0.08;

export class PlayerController {
  public readonly capsule: Capsule;
  public readonly footPosition = new THREE.Vector3();
  public readonly velocity = new THREE.Vector3();

  private readonly camera: THREE.PerspectiveCamera;
  private readonly worldOctree: Octree;
  private readonly avatar: PlayerAvatar;
  private readonly detectSurface: (x: number, y: number, z: number) => SurfaceType;
  private readonly onFootstep?: (
    surface: SurfaceType,
    isRunning: boolean,
    foot: 'left' | 'right'
  ) => void;

  private cameraMode: CameraMode = 'third';
  private onFloor = false;

  // Interactive seating state
  private activeSeat: InteractiveSeat | null = null;
  private sitBlend = 0;
  private readonly seatAnchorFoot = new THREE.Vector3();

  // 1st & 3rd person look angles (yaw=Math.PI looks toward +Z Ocean)
  private lookYaw = Math.PI;
  private lookPitch = -0.06;

  // 360° Free Orbit angles & zoom
  private orbitYaw = Math.PI + 0.42;
  private orbitPitch = 0.34;
  private orbitDistance = 6.6;

  // Smooth follow camera state
  private readonly smoothCamPos = new THREE.Vector3();
  private readonly smoothLookTarget = new THREE.Vector3();
  private camInitialized = false;
  private headBobPhase = 0;

  // Zero-GC reusable scratch vectors (zero allocations in RAF loop!)
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpWishDir = new THREE.Vector3();
  private readonly tmpRay = new THREE.Ray();
  private readonly tmpCamTarget = new THREE.Vector3();
  private readonly tmpDesiredCam = new THREE.Vector3();
  private readonly tmpTranslate = new THREE.Vector3();
  private readonly tmpPush = new THREE.Vector3();

  constructor(
    camera: THREE.PerspectiveCamera,
    worldOctree: Octree,
    avatar: PlayerAvatar,
    onFootstep?: (surface: SurfaceType, isRunning: boolean, foot: 'left' | 'right') => void,
    detectSurface?: (x: number, y: number, z: number) => SurfaceType
  ) {
    this.camera = camera;
    this.worldOctree = worldOctree;
    this.avatar = avatar;
    this.onFootstep = onFootstep;
    this.detectSurface = detectSurface ?? getSurfaceType;

    // Spawn on Coastal Avenue facing South (+Z) framed by cafes, Promenade, Pier, and Ocean
    const spawnX = 0.0;
    const spawnZ = -2.5;
    const spawnY = getTownProfileY(spawnZ) + 0.06;

    this.capsule = new Capsule(
      new THREE.Vector3(spawnX, spawnY + CAPSULE_RADIUS, spawnZ),
      new THREE.Vector3(spawnX, spawnY + CAPSULE_HEIGHT, spawnZ),
      CAPSULE_RADIUS
    );
    this.syncFootPosition();
    this.setCameraMode('third');
  }

  public setCameraMode(mode: CameraMode): void {
    const prev = this.cameraMode;
    this.cameraMode = mode;
    this.avatar.setVisible(mode !== 'first');

    // Maximize depth buffer precision to eliminate distant Z-fighting on mobile GPUs
    const targetNear = mode === 'first' ? 0.18 : 0.25;
    if (Math.abs(this.camera.near - targetNear) > 0.001) {
      this.camera.near = targetNear;
      this.camera.updateProjectionMatrix();
    }

    if (mode === 'orbit' && prev !== 'orbit') {
      this.orbitYaw = this.lookYaw + 0.35;
      this.orbitPitch = Math.max(0.24, -this.lookPitch + 0.22);
    }
    this.camInitialized = false;
  }

  public getCameraMode(): CameraMode {
    return this.cameraMode;
  }

  public isSeated(): boolean {
    return this.activeSeat !== null;
  }

  public getActiveSeat(): InteractiveSeat | null {
    return this.activeSeat;
  }

  public findNearestSeat(seats: InteractiveSeat[], maxDist = 2.2): InteractiveSeat | null {
    let best: InteractiveSeat | null = null;
    let bestDistSq = maxDist * maxDist;
    const px = this.footPosition.x;
    const py = this.footPosition.y;
    const pz = this.footPosition.z;

    for (let i = 0; i < seats.length; i++) {
      const s = seats[i];
      const dy = Math.abs(s.seatPos.y - s.seatHeight - py);
      if (dy > 1.3) continue;
      const dx = s.seatPos.x - px;
      const dz = s.seatPos.z - pz;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = s;
      }
    }
    return best;
  }

  public sitOnSeat(seat: InteractiveSeat): void {
    this.activeSeat = seat;
    this.velocity.set(0, 0, 0);
    // Exact floor elevation directly beneath the seat surface (zero double-offset or ground sinking!)
    this.seatAnchorFoot.set(
      seat.seatPos.x,
      seat.seatPos.y - seat.seatHeight,
      seat.seatPos.z
    );
    // Naturally orient camera toward the seat's scenic view direction (e.g. ocean on boardwalk, table at café!)
    this.lookYaw = seat.facingYaw + Math.PI;
    this.lookPitch = -0.04;
    if (this.cameraMode === 'orbit') {
      this.orbitYaw = seat.facingYaw + 0.65;
      this.orbitPitch = 0.28;
      this.orbitDistance = Math.min(this.orbitDistance, 4.6);
    }
  }

  public standUp(): void {
    if (!this.activeSeat) return;
    const stand = this.activeSeat.standPos;
    const surfaceY =
      stand.z >= 40
        ? Math.max(stand.y, getTerrainHeight(stand.x, stand.z))
        : Math.max(stand.y, this.seatAnchorFoot.y, getTerrainHeight(stand.x, stand.z), getTownProfileY(stand.z) + 0.16);
    const safeGroundY = surfaceY + 0.05;
    this.capsule.start.set(stand.x, safeGroundY + CAPSULE_RADIUS, stand.z);
    this.capsule.end.set(stand.x, safeGroundY + CAPSULE_HEIGHT, stand.z);
    this.velocity.set(0, 0, 0);
    this.activeSeat = null;
    this.syncFootPosition();
  }

  public setPoseForTest(x: number, z: number, lookYaw?: number, lookPitch?: number): void {
    this.activeSeat = null;
    this.sitBlend = 0;
    this.avatar.resetSitBlend();
    const y =
      z >= 40
        ? getTerrainHeight(x, z) + 0.12
        : Math.max(getTerrainHeight(x, z), getTownProfileY(z)) + 0.14;
    this.capsule.start.set(x, y + CAPSULE_RADIUS, z);
    this.capsule.end.set(x, y + CAPSULE_HEIGHT, z);
    this.velocity.set(0, 0, 0);
    if (typeof lookYaw === 'number') this.lookYaw = lookYaw;
    if (typeof lookPitch === 'number') this.lookPitch = lookPitch;
    this.syncFootPosition();
    this.camInitialized = false;
  }

  public applyLookDelta(dxPx: number, dyPx: number): void {
    const sensitivity = 0.0042;
    if (this.cameraMode === 'orbit') {
      this.orbitYaw -= dxPx * sensitivity;
      this.orbitPitch = THREE.MathUtils.clamp(
        this.orbitPitch + dyPx * sensitivity,
        0.08,
        1.42
      );
    } else {
      this.lookYaw -= dxPx * sensitivity;
      this.lookPitch = THREE.MathUtils.clamp(
        this.lookPitch - dyPx * sensitivity,
        -1.38,
        1.32
      );
    }
  }

  public applyZoomDelta(delta: number): void {
    if (this.cameraMode === 'orbit') {
      this.orbitDistance = THREE.MathUtils.clamp(
        this.orbitDistance + delta,
        2.2,
        26.0
      );
    }
  }

  public update(dt: number, input: MovementInputState): void {
    const clampedDt = Math.min(dt, 0.05);

    // Pushing the bottom-left joystick (or pressing WASD) automatically stands up cleanly!
    if (this.activeSeat && input.magnitude > 0.22) {
      this.standUp();
    }

    const seatedNow = this.activeSeat !== null;
    this.sitBlend = THREE.MathUtils.lerp(
      this.sitBlend,
      seatedNow ? 1.0 : 0.0,
      Math.min(1, clampedDt * 8.0)
    );

    if (seatedNow && this.activeSeat) {
      // Smoothly settle player onto seat slats without colliding against bench box
      const settleK = Math.min(1, clampedDt * 12.0);
      this.footPosition.lerp(this.seatAnchorFoot, settleK);
      this.capsule.start.set(
        this.footPosition.x,
        this.footPosition.y + CAPSULE_RADIUS,
        this.footPosition.z
      );
      this.capsule.end.set(
        this.footPosition.x,
        this.footPosition.y + CAPSULE_HEIGHT,
        this.footPosition.z
      );
      this.velocity.set(0, 0, 0);
      this.onFloor = true;

      this.avatar.update(clampedDt, this.footPosition, 0, this.activeSeat.facingYaw, true);
      this.updateCamera(clampedDt, 0);
      return;
    }

    // Camera-relative 360° movement basis
    const refYaw = this.cameraMode === 'orbit' ? this.orbitYaw : this.lookYaw;
    this.tmpForward.set(-Math.sin(refYaw), 0, -Math.cos(refYaw)).normalize();
    this.tmpRight.set(Math.cos(refYaw), 0, -Math.sin(refYaw)).normalize();

    const mag = input.magnitude;
    const hasMoveInput = mag > JOYSTICK_DEADZONE;

    this.tmpWishDir.set(0, 0, 0);
    let targetSpeed = 0;

    if (hasMoveInput) {
      this.tmpWishDir
        .addScaledVector(this.tmpForward, input.moveY)
        .addScaledVector(this.tmpRight, input.moveX);
      const lenSq = this.tmpWishDir.lengthSq();
      if (lenSq > 0.0001) {
        this.tmpWishDir.multiplyScalar(1 / Math.sqrt(lenSq));
      }

      // Calm realistic human walk on joystick (0.65 -> 1.65 m/s); Run ONLY when Run button or Shift held (4.3 m/s)!
      const norm = THREE.MathUtils.clamp(
        (mag - JOYSTICK_DEADZONE) / (1.0 - JOYSTICK_DEADZONE),
        0,
        1
      );
      if (input.sprint) {
        targetSpeed = THREE.MathUtils.lerp(2.6, RUN_SPEED, Math.max(0.55, norm));
      } else {
        targetSpeed = THREE.MathUtils.lerp(MIN_WALK_SPEED, MAX_WALK_SPEED, norm);
      }
    }

    const subDt = clampedDt / PHYSICS_STEPS;
    for (let i = 0; i < PHYSICS_STEPS; i++) {
      this.stepPhysics(subDt, hasMoveInput, targetSpeed);
    }

    this.syncFootPosition();
    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);

    let avatarTargetYaw: number | null = null;
    if (this.cameraMode === 'first') {
      avatarTargetYaw = this.lookYaw + Math.PI;
    } else if (hasMoveInput && horizSpeed > 0.15) {
      avatarTargetYaw = Math.atan2(this.tmpWishDir.x, this.tmpWishDir.z);
    }

    // Footsteps fire strictly on PlayerAvatar's exact Left/Right heel-strike phase while grounded & moving!
    this.avatar.update(
      clampedDt,
      this.footPosition,
      horizSpeed,
      avatarTargetYaw,
      false,
      this.onFloor,
      (foot, isRunning) => {
        if (!this.onFootstep) return;
        const surface = this.detectSurface(
          this.footPosition.x,
          this.footPosition.y,
          this.footPosition.z
        );
        this.onFootstep(surface, isRunning, foot);
      }
    );
    this.updateCamera(clampedDt, horizSpeed);
  }

  public getCurrentSpeed(): number {
    return Math.hypot(this.velocity.x, this.velocity.z);
  }

  public getLookYaw(): number {
    return this.cameraMode === 'orbit' ? this.orbitYaw : this.lookYaw;
  }

  private stepPhysics(subDt: number, hasMoveInput: boolean, targetSpeed: number): void {
    const accelRate = this.onFloor ? 10.5 : 4.5;
    const desiredVx = this.tmpWishDir.x * targetSpeed;
    const desiredVz = this.tmpWishDir.z * targetSpeed;

    const k = Math.min(1, subDt * accelRate);
    this.velocity.x += (desiredVx - this.velocity.x) * k;
    this.velocity.z += (desiredVz - this.velocity.z) * k;

    if (!hasMoveInput && this.onFloor && Math.hypot(this.velocity.x, this.velocity.z) < 0.05) {
      this.velocity.x = 0;
      this.velocity.z = 0;
    }

    if (this.onFloor && !hasMoveInput) {
      this.velocity.y = 0;
    } else {
      this.velocity.y -= GRAVITY * subDt;
    }

    // Zero-GC translation using reusable scratch vector
    this.tmpTranslate.set(
      this.velocity.x * subDt,
      this.velocity.y * subDt,
      this.velocity.z * subDt
    );
    this.capsule.translate(this.tmpTranslate);

    this.onFloor = false;
    const result = this.worldOctree.capsuleIntersect(this.capsule);
    if (result) {
      if (result.normal.y > 0.52) {
        this.onFloor = true;
        if (!hasMoveInput) {
          const liftY = result.depth / Math.max(0.55, result.normal.y);
          this.capsule.start.y += liftY;
          this.capsule.end.y += liftY;
          this.velocity.set(0, 0, 0);
        } else {
          this.tmpPush.copy(result.normal).multiplyScalar(result.depth);
          this.capsule.translate(this.tmpPush);
          const vn = result.normal.dot(this.velocity);
          if (vn < 0) {
            this.velocity.addScaledVector(result.normal, -vn);
          }
        }
      } else {
        this.tmpPush.copy(result.normal).multiplyScalar(result.depth);
        this.capsule.translate(this.tmpPush);
        const vn = result.normal.dot(this.velocity);
        if (vn < 0) {
          this.velocity.addScaledVector(result.normal, -vn);
        }
      }
    }

    // Terrain & shoreline safety guards
    const footX = this.capsule.start.x;
    const footZ = this.capsule.start.z;
    const footY = this.capsule.start.y - CAPSULE_RADIUS;
    const minGroundY = getTerrainHeight(footX, footZ);

    if (footY < minGroundY - 0.15) {
      const correction = minGroundY - footY;
      this.capsule.start.y += correction;
      this.capsule.end.y += correction;
      this.velocity.y = Math.max(0, this.velocity.y);
      this.onFloor = true;
    }

    if (footY < 2.1 && footZ > WATERLINE_Z - 0.55) {
      const pushBack = footZ - (WATERLINE_Z - 0.55);
      this.capsule.start.z -= pushBack;
      this.capsule.end.z -= pushBack;
      if (this.velocity.z > 0) this.velocity.z = 0;
    }
  }

  private syncFootPosition(): void {
    this.footPosition.set(
      this.capsule.start.x,
      this.capsule.start.y - CAPSULE_RADIUS,
      this.capsule.start.z
    );
  }

  private updateCamera(dt: number, horizSpeed: number): void {
    if (this.cameraMode === 'first') {
      const walkRatio = THREE.MathUtils.clamp(horizSpeed / MAX_WALK_SPEED, 0, 1);
      const runRatio = THREE.MathUtils.clamp((horizSpeed - 2.15) / 1.85, 0, 1);
      if (this.onFloor && horizSpeed > 0.2) {
        const cadence = THREE.MathUtils.lerp(4.4, 7.2, walkRatio) + runRatio * 3.85;
        this.headBobPhase += dt * cadence;
      } else {
        this.headBobPhase = THREE.MathUtils.lerp(this.headBobPhase, 0, Math.min(1, dt * 6));
      }
      const bobWeight = this.onFloor ? THREE.MathUtils.clamp(horizSpeed / 1.5, 0, 1.25) : 0;
      const bobY = Math.sin(this.headBobPhase * 2.0) * 0.024 * bobWeight;
      const bobSide = Math.cos(this.headBobPhase) * 0.012 * bobWeight;

      const eyeHeight = THREE.MathUtils.lerp(CAPSULE_HEIGHT, SEATED_EYE_HEIGHT, this.sitBlend);
      const eyeX = this.footPosition.x + Math.cos(this.lookYaw) * bobSide;
      const eyeY = this.footPosition.y + eyeHeight + bobY * (1 - this.sitBlend);
      const eyeZ = this.footPosition.z - Math.sin(this.lookYaw) * bobSide;

      this.camera.position.set(eyeX, eyeY, eyeZ);
      this.camera.rotation.order = 'YXZ';
      this.camera.rotation.y = this.lookYaw;
      this.camera.rotation.x = this.lookPitch;
      this.camera.rotation.z = 0;
      return;
    }

    if (this.cameraMode === 'third') {
      const shoulderScale = 1 - this.sitBlend * 0.55;
      const shoulderRightX = Math.cos(this.lookYaw) * 0.34 * shoulderScale;
      const shoulderRightZ = -Math.sin(this.lookYaw) * 0.34 * shoulderScale;

      this.tmpCamTarget.set(
        this.footPosition.x + shoulderRightX * 0.5,
        this.footPosition.y + THREE.MathUtils.lerp(1.48, 1.06, this.sitBlend),
        this.footPosition.z + shoulderRightZ * 0.5
      );

      const maxDist = THREE.MathUtils.lerp(3.35, 3.65, this.sitBlend);
      const cosPitch = Math.cos(this.lookPitch);
      const dirX = Math.sin(this.lookYaw) * cosPitch;
      const dirY = -Math.sin(this.lookPitch);
      const dirZ = Math.cos(this.lookYaw) * cosPitch;

      this.tmpDesiredCam.set(dirX, dirY, dirZ).normalize();
      this.tmpRay.origin.copy(this.tmpCamTarget);
      this.tmpRay.direction.copy(this.tmpDesiredCam);

      let safeDist = maxDist;
      const hit = this.worldOctree.rayIntersect(this.tmpRay);
      if (hit && hit.distance < maxDist + 0.3) {
        safeDist = Math.max(0.6, hit.distance - 0.28);
      }

      this.tmpDesiredCam.multiplyScalar(safeDist).add(this.tmpCamTarget);
      this.tmpDesiredCam.x += shoulderRightX * 0.5;
      this.tmpDesiredCam.z += shoulderRightZ * 0.5;

      const groundAtCam = getTerrainHeight(this.tmpDesiredCam.x, this.tmpDesiredCam.z);
      if (this.tmpDesiredCam.y < groundAtCam + 0.35) {
        this.tmpDesiredCam.y = groundAtCam + 0.35;
      }

      if (!this.camInitialized) {
        this.smoothCamPos.copy(this.tmpDesiredCam);
        this.smoothLookTarget.copy(this.tmpCamTarget);
        this.camInitialized = true;
      } else {
        const k = Math.min(1, dt * 14.0);
        this.smoothCamPos.lerp(this.tmpDesiredCam, k);
        this.smoothLookTarget.lerp(this.tmpCamTarget, k);
      }

      this.camera.position.copy(this.smoothCamPos);
      this.camera.lookAt(this.smoothLookTarget);
      return;
    }

    // 360° Free Orbit & Zoom Camera centered on Player
    this.tmpCamTarget.set(
      this.footPosition.x,
      this.footPosition.y + THREE.MathUtils.lerp(1.25, 0.96, this.sitBlend),
      this.footPosition.z
    );

    const cosEl = Math.cos(this.orbitPitch);
    const dirX = Math.sin(this.orbitYaw) * cosEl;
    const dirY = Math.sin(this.orbitPitch);
    const dirZ = Math.cos(this.orbitYaw) * cosEl;

    this.tmpDesiredCam.set(dirX, dirY, dirZ).normalize();
    this.tmpRay.origin.copy(this.tmpCamTarget);
    this.tmpRay.direction.copy(this.tmpDesiredCam);

    let safeOrbitDist = this.orbitDistance;
    const hit = this.worldOctree.rayIntersect(this.tmpRay);
    if (hit && hit.distance < safeOrbitDist + 0.35) {
      safeOrbitDist = Math.max(1.1, hit.distance - 0.32);
    }

    this.tmpDesiredCam.multiplyScalar(safeOrbitDist).add(this.tmpCamTarget);
    const minCamY = Math.max(0.45, getTerrainHeight(this.tmpDesiredCam.x, this.tmpDesiredCam.z) + 0.4);
    if (this.tmpDesiredCam.y < minCamY) {
      this.tmpDesiredCam.y = minCamY;
    }

    if (!this.camInitialized) {
      this.smoothCamPos.copy(this.tmpDesiredCam);
      this.smoothLookTarget.copy(this.tmpCamTarget);
      this.camInitialized = true;
    } else {
      const k = Math.min(1, dt * 12.0);
      this.smoothCamPos.lerp(this.tmpDesiredCam, k);
      this.smoothLookTarget.lerp(this.tmpCamTarget, k);
    }

    this.camera.position.copy(this.smoothCamPos);
    this.camera.lookAt(this.smoothLookTarget);
  }
}
