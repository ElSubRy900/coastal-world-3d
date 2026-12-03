import * as THREE from 'three';
import { Capsule } from 'three/addons/math/Capsule.js';
import { Octree } from 'three/addons/math/Octree.js';
import type { CameraMode, MovementInputState } from '../types';
import { PlayerAvatar } from './PlayerAvatar';
import { WATERLINE_Z, getTerrainHeight, getTownProfileY } from '../world/TerrainElevation';

const CAPSULE_RADIUS = 0.35;
const CAPSULE_HEIGHT = 1.70; // total player eye height
const GRAVITY = 22.0;
const WALK_SPEED = 4.1;
const SPRINT_SPEED = 7.2;
const PHYSICS_STEPS = 5;

export class PlayerController {
  public readonly capsule: Capsule;
  public readonly footPosition = new THREE.Vector3();
  public readonly velocity = new THREE.Vector3();

  private readonly camera: THREE.PerspectiveCamera;
  private readonly worldOctree: Octree;
  private readonly avatar: PlayerAvatar;

  private cameraMode: CameraMode = 'third';
  private onFloor = false;

  // 1st & 3rd person look angles (yaw=0 looks toward -Z; yaw=Math.PI looks toward +Z Ocean!)
  private lookYaw = Math.PI;
  private lookPitch = -0.06;

  // 360° Free Orbit angles & zoom
  private orbitYaw = Math.PI + 0.42;
  private orbitPitch = 0.34;
  private orbitDistance = 6.6;

  // Smooth follow camera state
  private smoothCamPos = new THREE.Vector3();
  private smoothLookTarget = new THREE.Vector3();
  private camInitialized = false;
  private headBobPhase = 0;

  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpWishDir = new THREE.Vector3();
  private readonly tmpRay = new THREE.Ray();
  private readonly tmpCamTarget = new THREE.Vector3();
  private readonly tmpDesiredCam = new THREE.Vector3();

  constructor(
    camera: THREE.PerspectiveCamera,
    worldOctree: Octree,
    avatar: PlayerAvatar
  ) {
    this.camera = camera;
    this.worldOctree = worldOctree;
    this.avatar = avatar;

    // Spawn on Coastal Avenue facing South (+Z) framed by coastal cafes, Promenade, Pier, and Ocean!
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

    if (mode === 'orbit' && prev !== 'orbit') {
      this.orbitYaw = this.lookYaw + 0.35;
      this.orbitPitch = Math.max(0.24, -this.lookPitch + 0.22);
    }
    this.camInitialized = false;
  }

  public getCameraMode(): CameraMode {
    return this.cameraMode;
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

    // Determine active reference yaw (orbit camera yaw in 360° mode, lookYaw in 1st/3rd person)
    const refYaw = this.cameraMode === 'orbit' ? this.orbitYaw : this.lookYaw;
    this.tmpForward.set(-Math.sin(refYaw), 0, -Math.cos(refYaw)).normalize();
    this.tmpRight.set(Math.cos(refYaw), 0, -Math.sin(refYaw)).normalize();

    const moveZ = (input.forward ? 1 : 0) - (input.backward ? 1 : 0);
    const moveX = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const hasMoveInput = moveZ !== 0 || moveX !== 0;

    this.tmpWishDir.set(0, 0, 0);
    if (hasMoveInput) {
      this.tmpWishDir
        .addScaledVector(this.tmpForward, moveZ)
        .addScaledVector(this.tmpRight, moveX)
        .normalize();
    }

    const targetSpeed = hasMoveInput
      ? input.sprint
        ? SPRINT_SPEED
        : WALK_SPEED
      : 0;

    const subDt = clampedDt / PHYSICS_STEPS;
    for (let i = 0; i < PHYSICS_STEPS; i++) {
      this.stepPhysics(subDt, hasMoveInput, targetSpeed);
    }

    this.syncFootPosition();
    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);

    // Avatar heading: in 1st person match camera yaw; in 3rd/orbit turn smoothly toward movement vector!
    let avatarTargetYaw: number | null = null;
    if (this.cameraMode === 'first') {
      avatarTargetYaw = this.lookYaw + Math.PI;
    } else if (hasMoveInput && horizSpeed > 0.15) {
      avatarTargetYaw = Math.atan2(this.tmpWishDir.x, this.tmpWishDir.z);
    }

    this.avatar.update(clampedDt, this.footPosition, horizSpeed, avatarTargetYaw);
    this.updateCamera(clampedDt, horizSpeed);
  }

  private stepPhysics(subDt: number, hasMoveInput: boolean, targetSpeed: number): void {
    // Horizontal acceleration & crisp stop damping
    const accelRate = this.onFloor ? 16.0 : 5.0;
    const desiredVx = this.tmpWishDir.x * targetSpeed;
    const desiredVz = this.tmpWishDir.z * targetSpeed;

    this.velocity.x = THREE.MathUtils.lerp(
      this.velocity.x,
      desiredVx,
      Math.min(1, subDt * accelRate)
    );
    this.velocity.z = THREE.MathUtils.lerp(
      this.velocity.z,
      desiredVz,
      Math.min(1, subDt * accelRate)
    );

    if (!hasMoveInput && this.onFloor && Math.hypot(this.velocity.x, this.velocity.z) < 0.05) {
      this.velocity.x = 0;
      this.velocity.z = 0;
    }

    // Gravity (light downward stick when grounded so walking down slopes/stairs stays planted)
    if (this.onFloor && !hasMoveInput) {
      this.velocity.y = 0;
    } else {
      this.velocity.y -= GRAVITY * subDt;
    }

    const dx = this.velocity.x * subDt;
    const dy = this.velocity.y * subDt;
    const dz = this.velocity.z * subDt;
    this.capsule.translate(new THREE.Vector3(dx, dy, dz));

    this.onFloor = false;
    const result = this.worldOctree.capsuleIntersect(this.capsule);
    if (result) {
      if (result.normal.y > 0.52) {
        this.onFloor = true;
        if (!hasMoveInput) {
          // Pure vertical resolution when standing idle on hills/stairs -> zero phantom slope sliding!
          const liftY = result.depth / Math.max(0.55, result.normal.y);
          this.capsule.start.y += liftY;
          this.capsule.end.y += liftY;
          this.velocity.set(0, 0, 0);
        } else {
          this.capsule.translate(result.normal.clone().multiplyScalar(result.depth));
          const vn = result.normal.dot(this.velocity);
          if (vn < 0) {
            this.velocity.addScaledVector(result.normal, -vn);
          }
        }
      } else {
        // Wall, building, seawall railing, or fence collision
        this.capsule.translate(result.normal.clone().multiplyScalar(result.depth));
        const vn = result.normal.dot(this.velocity);
        if (vn < 0) {
          this.velocity.addScaledVector(result.normal, -vn);
        }
      }
    }

    // Rock-solid terrain & shoreline safety guards so player NEVER falls through terrain or walks underwater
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

    // Prevent walking into deep water when on the beach (below Pier deck elevation)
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
      // 1st-Person eye-level camera (1.70m) with natural walking head-bob
      const speedFactor = THREE.MathUtils.clamp(horizSpeed / WALK_SPEED, 0, 1.5);
      if (this.onFloor && horizSpeed > 0.2) {
        this.headBobPhase += dt * (6.2 + speedFactor * 3.4);
      } else {
        this.headBobPhase = THREE.MathUtils.lerp(this.headBobPhase, 0, Math.min(1, dt * 6));
      }
      const bobWeight = this.onFloor ? Math.min(1, horizSpeed / 3.2) : 0;
      const bobY = Math.sin(this.headBobPhase * 2.0) * 0.032 * bobWeight;
      const bobSide = Math.cos(this.headBobPhase) * 0.016 * bobWeight;

      const eyeX = this.footPosition.x + Math.cos(this.lookYaw) * bobSide;
      const eyeY = this.footPosition.y + CAPSULE_HEIGHT + bobY;
      const eyeZ = this.footPosition.z - Math.sin(this.lookYaw) * bobSide;

      this.camera.position.set(eyeX, eyeY, eyeZ);
      this.camera.rotation.order = 'YXZ';
      this.camera.rotation.y = this.lookYaw;
      this.camera.rotation.x = this.lookPitch;
      this.camera.rotation.z = 0;
      return;
    }

    if (this.cameraMode === 'third') {
      // 3rd-Person over-the-shoulder follow camera with Octree wall-collision prevention
      const shoulderRightX = Math.cos(this.lookYaw) * 0.34;
      const shoulderRightZ = -Math.sin(this.lookYaw) * 0.34;

      this.tmpCamTarget.set(
        this.footPosition.x + shoulderRightX * 0.5,
        this.footPosition.y + 1.48,
        this.footPosition.z + shoulderRightZ * 0.5
      );

      const maxDist = 3.35;
      const cosPitch = Math.cos(this.lookPitch);
      // Camera sits BEHIND look direction (+sin(yaw), -sin(pitch), +cos(yaw))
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

      this.tmpDesiredCam
        .multiplyScalar(safeDist)
        .add(this.tmpCamTarget)
        .add(new THREE.Vector3(shoulderRightX * 0.5, 0, shoulderRightZ * 0.5));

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
      this.footPosition.y + 1.25,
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
