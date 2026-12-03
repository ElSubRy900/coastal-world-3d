import * as THREE from 'three';
import { AssetManager } from '../assets/AssetManager';

interface BoneRestData {
  bone: THREE.Bone;
  restLocalQuat: THREE.Quaternion;
  restWorldQuat: THREE.Quaternion;
  restWorldQuatInv: THREE.Quaternion;
  restLocalPos: THREE.Vector3;
}

export interface ArmBoneWorldSnapshot {
  glbLoaded: boolean;
  left: {
    shoulder: { x: number; y: number; z: number };
    elbow: { x: number; y: number; z: number };
    hand: { x: number; y: number; z: number };
    horizOffset: number;
  };
  right: {
    shoulder: { x: number; y: number; z: number };
    elbow: { x: number; y: number; z: number };
    hand: { x: number; y: number; z: number };
    horizOffset: number;
  };
}

const TWO_PI = Math.PI * 2;
const LEFT_HEEL_STRIKE_PHASE = Math.PI * 0.5 + 0.16;
const RIGHT_HEEL_STRIKE_PHASE = Math.PI * 1.5 + 0.16;
const WORLD_DOWN = new THREE.Vector3(0, -1, 0);

function crossedPhaseAngle(prevMod: number, curMod: number, target: number): boolean {
  if (curMod >= prevMod) {
    return prevMod < target && curMod >= target;
  }
  return prevMod < target || curMod >= target;
}

export class PlayerAvatar {
  public readonly root = new THREE.Group();

  private fallbackGroup: THREE.Group;
  private fLeftLeg!: THREE.Group;
  private fRightLeg!: THREE.Group;
  private fLeftKnee!: THREE.Group;
  private fRightKnee!: THREE.Group;
  private fLeftArm!: THREE.Group;
  private fRightArm!: THREE.Group;
  private fLeftForeArm!: THREE.Group;
  private fRightForeArm!: THREE.Group;
  private fLeftHand!: THREE.Object3D;
  private fRightHand!: THREE.Object3D;
  private fTorso!: THREE.Group;
  private fHead!: THREE.Object3D;

  private glbLoaded = false;
  private glbRoot: THREE.Object3D | null = null;
  private glbRestY = 0;

  // Exact bind-pose-to-vertical (-Y) alignment quaternions measured in character space
  private readonly leftUpperZeroQ = new THREE.Quaternion();
  private readonly rightUpperZeroQ = new THREE.Quaternion();
  private readonly leftForeTotalZeroQ = new THREE.Quaternion();
  private readonly rightForeTotalZeroQ = new THREE.Quaternion();

  private bones = new Map<string, BoneRestData>();
  private hipsBone: THREE.Bone | null = null;
  private hipsRestPos = new THREE.Vector3();
  private chestBone: THREE.Bone | null = null;
  private chestRestPos = new THREE.Vector3();
  private chestRestScale = new THREE.Vector3(1, 1, 1);

  // Independent real-time breathing/idle clock & locomotion stride phase
  private idleTime = 0;
  private walkPhase = 0;
  private smoothSpeed = 0;
  private walkBlend = 0;
  private runBlend = 0;
  private sitBlend = 0;
  private currentYaw = 0;

  // Zero-GC reusable scratch math objects
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpCharQuat = new THREE.Quaternion();
  private readonly tmpDeltaLocal = new THREE.Quaternion();
  private readonly tmpPoseQuat = new THREE.Quaternion();
  private readonly tmpUpperWorldQ = new THREE.Quaternion();
  private readonly tmpForeWorldQ = new THREE.Quaternion();
  private readonly tmpInvParentQ = new THREE.Quaternion();
  private readonly tmpCompQ = new THREE.Quaternion();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();
  private readonly tmpVecC = new THREE.Vector3();

  constructor(scene: THREE.Scene, assets: AssetManager, initialYaw = 0) {
    this.currentYaw = initialYaw;
    this.root.rotation.y = initialYaw;
    scene.add(this.root);

    this.fallbackGroup = this.buildProceduralHumanFallback();
    this.root.add(this.fallbackGroup);

    // Load verified realistic casual human GLB mesh
    assets.loadGLTF('./assets/models/explorer_avatar.glb').then((gltf) => {
      if (!gltf) return;
      this.setupLoadedGLBAvatar(gltf.scene);
    });
  }

  public setVisible(visible: boolean): void {
    this.root.visible = visible;
  }

  public resetSitBlend(): void {
    this.sitBlend = 0;
  }

  public update(
    dt: number,
    footPosition: THREE.Vector3,
    horizontalSpeed: number,
    targetYaw: number | null,
    isSeated = false,
    onFloor = true,
    onFootstep?: (foot: 'left' | 'right', isRunning: boolean) => void
  ): void {
    this.root.position.copy(footPosition);

    // Smoothly turn character toward movement or bench heading
    if (targetYaw !== null) {
      let diff = targetYaw - this.currentYaw;
      while (diff > Math.PI) diff -= TWO_PI;
      while (diff < -Math.PI) diff += TWO_PI;
      this.currentYaw += diff * (1 - Math.exp(-11.5 * dt));
    }
    this.root.rotation.y = this.currentYaw;

    // Independent continuous real-time clock for human breathing (~0.25 Hz) & organic idle life (~0.11 Hz)
    this.idleTime += dt;

    // Fluid damped blending between Idle <-> Walk <-> Run <-> Sit (zero snapping!)
    const targetSit = isSeated ? 1.0 : 0.0;
    this.sitBlend = THREE.MathUtils.damp(this.sitBlend, targetSit, 8.5, dt);
    if (Math.abs(this.sitBlend - targetSit) < 0.0015) {
      this.sitBlend = targetSit;
    }

    const effectiveSpeed = isSeated ? 0 : horizontalSpeed;
    this.smoothSpeed = THREE.MathUtils.damp(this.smoothSpeed, effectiveSpeed, 10.0, dt);

    const targetWalk = THREE.MathUtils.clamp(this.smoothSpeed / 1.55, 0, 1) * (1 - this.sitBlend);
    const targetRun = THREE.MathUtils.clamp((this.smoothSpeed - 2.15) / 1.85, 0, 1) * (1 - this.sitBlend);

    this.walkBlend = THREE.MathUtils.damp(this.walkBlend, targetWalk, 9.0, dt);
    this.runBlend = THREE.MathUtils.damp(this.runBlend, targetRun, 8.0, dt);
    if (this.walkBlend < 0.001 && targetWalk === 0) this.walkBlend = 0;
    if (this.runBlend < 0.001 && targetRun === 0) this.runBlend = 0;

    // Advance stride phase strictly while walking/running and fire exact Left/Right heel-strike footsteps!
    const prevMod = ((this.walkPhase % TWO_PI) + TWO_PI) % TWO_PI;
    if (this.walkBlend > 0.02 && !isSeated) {
      // Natural human cadence: ~7.2 rad/s (~1.15 strides/s) at calm 1.65 m/s walk, ~11.0 rad/s at 4.3 m/s run
      const cadence = THREE.MathUtils.lerp(4.4, 7.2, this.walkBlend) + this.runBlend * 3.85;
      this.walkPhase += dt * cadence;

      if (onFootstep && onFloor && horizontalSpeed > 0.2 && this.smoothSpeed > 0.22) {
        const curMod = ((this.walkPhase % TWO_PI) + TWO_PI) % TWO_PI;
        const isRunning = this.runBlend > 0.32 || horizontalSpeed > 2.65;
        if (crossedPhaseAngle(prevMod, curMod, LEFT_HEEL_STRIKE_PHASE)) {
          onFootstep('left', isRunning);
        } else if (crossedPhaseAngle(prevMod, curMod, RIGHT_HEEL_STRIKE_PHASE)) {
          onFootstep('right', isRunning);
        }
      }
    }

    if (!this.root.visible) return;

    if (this.glbLoaded) {
      this.animateGLBSkeleton(this.walkBlend, this.runBlend, this.sitBlend);
    } else {
      this.animateFallbackHuman(this.walkBlend, this.runBlend, this.sitBlend);
    }
  }

  public getArmBoneWorldPositions(): ArmBoneWorldSnapshot {
    this.root.updateMatrixWorld(true);

    const readTriplet = (
      shoulderObj: THREE.Object3D | undefined,
      elbowObj: THREE.Object3D | undefined,
      handObj: THREE.Object3D | undefined
    ) => {
      if (shoulderObj && elbowObj && handObj) {
        shoulderObj.getWorldPosition(this.tmpVecA);
        elbowObj.getWorldPosition(this.tmpVecB);
        handObj.getWorldPosition(this.tmpVecC);
      } else {
        this.tmpVecA.set(0, 0, 0);
        this.tmpVecB.set(0, 0, 0);
        this.tmpVecC.set(0, 0, 0);
      }
      const horizOffset = Math.hypot(
        this.tmpVecC.x - this.tmpVecA.x,
        this.tmpVecC.z - this.tmpVecA.z
      );
      return {
        shoulder: {
          x: Number(this.tmpVecA.x.toFixed(4)),
          y: Number(this.tmpVecA.y.toFixed(4)),
          z: Number(this.tmpVecA.z.toFixed(4)),
        },
        elbow: {
          x: Number(this.tmpVecB.x.toFixed(4)),
          y: Number(this.tmpVecB.y.toFixed(4)),
          z: Number(this.tmpVecB.z.toFixed(4)),
        },
        hand: {
          x: Number(this.tmpVecC.x.toFixed(4)),
          y: Number(this.tmpVecC.y.toFixed(4)),
          z: Number(this.tmpVecC.z.toFixed(4)),
        },
        horizOffset: Number(horizOffset.toFixed(4)),
      };
    };

    if (this.glbLoaded) {
      return {
        glbLoaded: true,
        left: readTriplet(
          this.bones.get('LeftArm')?.bone,
          this.bones.get('LeftForeArm')?.bone,
          this.bones.get('LeftHand')?.bone
        ),
        right: readTriplet(
          this.bones.get('RightArm')?.bone,
          this.bones.get('RightForeArm')?.bone,
          this.bones.get('RightHand')?.bone
        ),
      };
    }

    return {
      glbLoaded: false,
      left: readTriplet(this.fLeftArm, this.fLeftForeArm, this.fLeftHand),
      right: readTriplet(this.fRightArm, this.fRightForeArm, this.fRightHand),
    };
  }

  private setupLoadedGLBAvatar(model: THREE.Object3D): void {
    model.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(model);
    const size = new THREE.Vector3();
    box.getSize(size);
    const targetHeight = 1.74;
    const scale = size.y > 0.1 ? targetHeight / size.y : 1.0;
    model.scale.setScalar(scale);
    model.updateMatrixWorld(true);

    const scaledBox = new THREE.Box3().setFromObject(model);
    this.glbRestY = -scaledBox.min.y;
    model.position.y = this.glbRestY;
    model.updateMatrixWorld(true);

    // Capture rest quaternions and bind-pose limb vectors in neutral character space (root rot=0, pos=0)
    const savedRootRot = this.root.rotation.y;
    this.root.rotation.y = 0;
    const savedRootPos = this.root.position.clone();
    this.root.position.set(0, 0, 0);
    this.root.add(model);
    this.root.updateMatrixWorld(true);

    model.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        const skipShadow =
          mesh.name === 'EyeLeft' ||
          mesh.name === 'EyeRight' ||
          mesh.name === 'Wolf3D_Teeth' ||
          mesh.name === 'Wolf3D_Beard';
        mesh.castShadow = !skipShadow;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
      }
      if ((obj as THREE.Bone).isBone) {
        const bone = obj as THREE.Bone;
        const cleanName = bone.name.replace(/^mixamorig:?/, '');
        const restWorldQuat = new THREE.Quaternion();
        bone.getWorldQuaternion(restWorldQuat);
        this.bones.set(cleanName, {
          bone,
          restLocalQuat: bone.quaternion.clone(),
          restWorldQuat: restWorldQuat.clone(),
          restWorldQuatInv: restWorldQuat.clone().invert(),
          restLocalPos: bone.position.clone(),
        });
        if (cleanName === 'Hips') {
          this.hipsBone = bone;
          this.hipsRestPos.copy(bone.position);
        }
      }
    });

    // Prefer Spine2 (upper ribcage) for breathing expansion, falling back to Spine1
    const chestEntry = this.bones.get('Spine2') ?? this.bones.get('Spine1');
    if (chestEntry) {
      this.chestBone = chestEntry.bone;
      this.chestRestPos.copy(chestEntry.bone.position);
      this.chestRestScale.copy(chestEntry.bone.scale);
    }

    // Calibrate EXACT vertical-hang (-Y) quaternions from actual GLB bind-pose Arm -> ForeArm -> Hand vectors!
    // Guarantees straight-down human arm posture with zero residual A-pose or forward/upward elbow bend.
    const calibrateArmChain = (
      armName: string,
      foreName: string,
      handName: string,
      outUpperZero: THREE.Quaternion,
      outForeTotalZero: THREE.Quaternion
    ) => {
      const armBone = this.bones.get(armName)?.bone;
      const foreBone = this.bones.get(foreName)?.bone;
      const handBone = this.bones.get(handName)?.bone;
      if (!armBone || !foreBone || !handBone) {
        outUpperZero.identity();
        outForeTotalZero.identity();
        return;
      }

      const pArm = new THREE.Vector3();
      const pFore = new THREE.Vector3();
      const pHand = new THREE.Vector3();
      armBone.getWorldPosition(pArm);
      foreBone.getWorldPosition(pFore);
      handBone.getWorldPosition(pHand);

      const vUpper = pFore.clone().sub(pArm).normalize();
      const vLower = pHand.clone().sub(pFore).normalize();

      outUpperZero.setFromUnitVectors(vUpper, WORLD_DOWN);
      const vLowerAfterUpper = vLower.clone().applyQuaternion(outUpperZero).normalize();
      const foreAlignQ = new THREE.Quaternion().setFromUnitVectors(vLowerAfterUpper, WORLD_DOWN);
      outForeTotalZero.copy(foreAlignQ).multiply(outUpperZero);
    };

    calibrateArmChain(
      'LeftArm',
      'LeftForeArm',
      'LeftHand',
      this.leftUpperZeroQ,
      this.leftForeTotalZeroQ
    );
    calibrateArmChain(
      'RightArm',
      'RightForeArm',
      'RightHand',
      this.rightUpperZeroQ,
      this.rightForeTotalZeroQ
    );

    this.root.position.copy(savedRootPos);
    this.root.rotation.y = savedRootRot;
    this.root.remove(this.fallbackGroup);
    this.glbRoot = model;
    this.glbLoaded = true;

    // Immediately pose avatar on load so even frame 0 has natural straight-down arms
    this.animateGLBSkeleton(this.walkBlend, this.runBlend, this.sitBlend);
  }

  /**
   * Apply character-space rotation (X=pitch, Y=yaw, Z=roll) relative to bind pose.
   * q_local = q_rest * inv(R_bone_rest) * Q_char * R_bone_rest
   */
  private applyCharSpaceBoneRot(
    name: string,
    rx: number,
    ry: number,
    rz: number,
    order: THREE.EulerOrder = 'XYZ'
  ): void {
    const entry = this.bones.get(name);
    if (!entry) return;
    this.tmpEuler.set(rx, ry, rz, order);
    this.tmpCharQuat.setFromEuler(this.tmpEuler);
    this.tmpDeltaLocal
      .copy(entry.restWorldQuatInv)
      .multiply(this.tmpCharQuat)
      .multiply(entry.restWorldQuat);
    entry.bone.quaternion.copy(entry.restLocalQuat).multiply(this.tmpDeltaLocal);
  }

  /**
   * Pose an upper-arm + forearm chain from exact calibrated straight-down (-Y) zero poses:
   * - Upper arm points strictly along Q_upperPose * (0, -1, 0)
   * - Forearm points strictly along Q_forePose * (0, -1, 0), fully compensating parent Arm rotation!
   */
  private applyCalibratedArmChain(
    armName: string,
    foreName: string,
    handName: string,
    upperZeroQ: THREE.Quaternion,
    foreTotalZeroQ: THREE.Quaternion,
    armX: number,
    armY: number,
    armZ: number,
    foreX: number,
    foreY: number,
    foreZ: number,
    forePronationTwist: number,
    wristPitch: number
  ): void {
    const armEntry = this.bones.get(armName);
    if (!armEntry) return;

    // 1. Upper Arm: Q_arm_world = Q_upperPose * upperZeroQ
    this.tmpEuler.set(armX, armY, armZ, 'YXZ');
    this.tmpPoseQuat.setFromEuler(this.tmpEuler);
    this.tmpUpperWorldQ.copy(this.tmpPoseQuat).multiply(upperZeroQ);

    this.tmpDeltaLocal
      .copy(armEntry.restWorldQuatInv)
      .multiply(this.tmpUpperWorldQ)
      .multiply(armEntry.restWorldQuat);
    armEntry.bone.quaternion.copy(armEntry.restLocalQuat).multiply(this.tmpDeltaLocal);

    // 2. ForeArm: desired world delta from bind pose = Q_forePose * Q_pronationY * foreTotalZeroQ
    //    Applying pronation twist around Y first spins the palm around the forearm axis without tilting the elbow!
    const foreEntry = this.bones.get(foreName);
    if (foreEntry) {
      this.tmpEuler.set(foreX, foreY, foreZ, 'YXZ');
      this.tmpPoseQuat.setFromEuler(this.tmpEuler);
      if (Math.abs(forePronationTwist) > 0.001) {
        this.tmpEuler.set(0, forePronationTwist, 0, 'YXZ');
        this.tmpCharQuat.setFromEuler(this.tmpEuler);
        this.tmpPoseQuat.multiply(this.tmpCharQuat);
      }
      this.tmpForeWorldQ.copy(this.tmpPoseQuat).multiply(foreTotalZeroQ);

      this.tmpInvParentQ.copy(this.tmpUpperWorldQ).invert();
      this.tmpCompQ.copy(this.tmpInvParentQ).multiply(this.tmpForeWorldQ);

      this.tmpDeltaLocal
        .copy(foreEntry.restWorldQuatInv)
        .multiply(this.tmpCompQ)
        .multiply(foreEntry.restWorldQuat);
      foreEntry.bone.quaternion.copy(foreEntry.restLocalQuat).multiply(this.tmpDeltaLocal);
    }

    // 3. Hand: keep neutral aligned with forearm during stand/walk/run, soft drape when seated
    const handEntry = this.bones.get(handName);
    if (handEntry) {
      if (Math.abs(wristPitch) < 0.001) {
        handEntry.bone.quaternion.copy(handEntry.restLocalQuat);
      } else {
        this.tmpEuler.set(wristPitch, 0, 0, 'XYZ');
        this.tmpPoseQuat.setFromEuler(this.tmpEuler);
        this.tmpInvParentQ.copy(this.tmpForeWorldQ).invert();
        this.tmpCompQ
          .copy(this.tmpInvParentQ)
          .multiply(this.tmpPoseQuat)
          .multiply(this.tmpForeWorldQ);
        this.tmpDeltaLocal
          .copy(handEntry.restWorldQuatInv)
          .multiply(this.tmpCompQ)
          .multiply(handEntry.restWorldQuat);
        handEntry.bone.quaternion.copy(handEntry.restLocalQuat).multiply(this.tmpDeltaLocal);
      }
    }
  }

  private animateGLBSkeleton(walkW: number, runW: number, sitW: number): void {
    const t = this.idleTime;
    const p = this.walkPhase;
    const sinP = Math.sin(p);
    const cosP = Math.cos(p);
    const standIdleW = Math.max(0, 1 - walkW) * (1 - sitW);

    // 1. Lifelike ~4-second (0.25 Hz) Human Breathing & ~0.11 Hz Secondary Idle Life
    // Smooth organic inhale/exhale curve (0..1)
    const rawBreath = 0.5 - 0.5 * Math.cos(t * TWO_PI * 0.25);
    const breath01 = Math.pow(rawBreath, 1.15);
    const breathCentered = breath01 - 0.5; // -0.5 .. +0.5

    // Subtle slow secondary idle weight-settle & micro head glance (~0.11 Hz)
    const idleShift = Math.sin(t * TWO_PI * 0.11) * standIdleW;
    const idleHeadYaw = (Math.sin(t * TWO_PI * 0.11 + 0.7) * 0.024 + Math.sin(t * 0.43) * 0.006) * standIdleW;
    const idleHeadTilt = Math.cos(t * TWO_PI * 0.095) * 0.015 * standIdleW;
    const idleHeadPitch = Math.sin(t * TWO_PI * 0.13 + 1.4) * 0.012 * standIdleW;

    // 2. Pelvis placement (resting cleanly ON TOP of seat surface when seated, zero ground sink!)
    if (this.glbRoot) {
      this.glbRoot.position.y = this.glbRestY - 0.35 * sitW;
      this.glbRoot.position.z = 0.06 * sitW;
    }

    // 3. Hips: double-frequency vertical bob + lateral hip sway during walk/run, subtle weight settle when idle
    if (this.hipsBone) {
      const doubleBob = Math.abs(cosP) * (0.022 * walkW + 0.036 * runW) * (1 - sitW);
      const walkLatSway = sinP * (0.015 * walkW + 0.008 * runW) * (1 - sitW);
      const idleLatSettle = idleShift * 0.012; // ±0.012m gentle human weight shift
      this.hipsBone.position.set(
        this.hipsRestPos.x + walkLatSway + idleLatSettle,
        this.hipsRestPos.y + doubleBob,
        this.hipsRestPos.z
      );

      const hipYaw = -sinP * (0.045 * walkW + 0.065 * runW) * (1 - sitW);
      const hipRoll = (sinP * 0.028 * walkW + idleShift * 0.012) * (1 - sitW);
      this.applyCharSpaceBoneRot('Hips', 0, hipYaw, hipRoll);
    }

    // 4. Ribcage Breathing Expansion (scale 1.0 -> 1.018 + slight +0.007m lift) & Torso Counter-Twist
    if (this.chestBone) {
      const breathAmp = 1.0 - runW * 0.35;
      const b = breath01 * breathAmp;
      this.chestBone.scale.set(
        this.chestRestScale.x * (1.0 + 0.013 * b),
        this.chestRestScale.y * (1.0 + 0.009 * b),
        this.chestRestScale.z * (1.0 + 0.018 * b)
      );
      this.chestBone.position.set(
        this.chestRestPos.x,
        this.chestRestPos.y + 0.007 * b,
        this.chestRestPos.z
      );
    }

    // Torso lean: upright in idle, tiny ~2° walk lean, ~9° (0.16 rad) athletic forward lean ONLY when running
    const walkTorsoLean = 0.025 * walkW + 0.135 * runW - breathCentered * 0.01 * (1 - runW);
    const sitTorsoLean = -0.10 - breathCentered * 0.012;
    const torsoLean = THREE.MathUtils.lerp(walkTorsoLean, sitTorsoLean, sitW);

    // Counter-rotating upper spine/chest twist (~3.5° = 0.062 rad walking, ~6.5° running) opposing hips
    const chestCounterYaw = sinP * (0.062 * walkW + 0.052 * runW) * (1 - sitW);
    const torsoRoll = -idleShift * 0.01 * (1 - sitW);

    this.applyCharSpaceBoneRot('Spine', torsoLean * 0.45, chestCounterYaw * 0.45, torsoRoll * 0.5);
    this.applyCharSpaceBoneRot('Spine1', torsoLean * 0.55, chestCounterYaw * 0.55, torsoRoll * 0.5);

    // Gentle clavicle / shoulder rise & fall with breathing (~0.25 Hz)
    const shoulderLift = breath01 * 0.018 * (1 - runW * 0.4);
    this.applyCharSpaceBoneRot('LeftShoulder', 0, 0, shoulderLift);
    this.applyCharSpaceBoneRot('RightShoulder', 0, 0, -shoulderLift);

    // Head: counter-stabilized during walk/run + subtle natural idle micro-look/tilt + scenic scan when seated
    const sitHeadScan = Math.sin(t * 0.45) * 0.065 * sitW;
    const headPitch = THREE.MathUtils.lerp(
      -torsoLean * 0.42 + idleHeadPitch + breathCentered * 0.008 * standIdleW,
      0.04,
      sitW
    );
    const headYaw = -chestCounterYaw * 0.55 + idleHeadYaw + sitHeadScan;
    const headRoll = idleHeadTilt + Math.sin(t * 0.35) * 0.01 * sitW;
    this.applyCharSpaceBoneRot('Head', headPitch, headYaw, headRoll);

    // 5. Legs: Asymmetric Knee Bend (~42° swing, nearly straight stance) + Heel-to-Toe Foot Pitch
    // Negative X swings thigh FORWARD (+Z); Positive X bends knee BACKWARD (-Z)
    const strideAmp = THREE.MathUtils.lerp(0.42, 0.78, runW) * walkW;
    const leftThighX = THREE.MathUtils.lerp(-sinP * strideAmp, -1.50, sitW);
    const rightThighX = THREE.MathUtils.lerp(sinP * strideAmp, -1.50, sitW);
    const thighSplayY = 0.05 * sitW;
    const thighSplayZ = 0.03 * sitW;

    // Asymmetric knee flexion: ~0.04 rad (straight) during stance, ~0.73 rad (~42°) walking / ~1.22 rad running ONLY on swing!
    const swingKneePeak = THREE.MathUtils.lerp(0.73, 1.22, runW);
    const leftSwing = Math.max(0, cosP);
    const rightSwing = Math.max(0, -cosP);
    const leftStanceMicro = Math.max(0, -cosP) * 0.08 * walkW;
    const rightStanceMicro = Math.max(0, cosP) * 0.08 * walkW;

    const leftKneeWalk = (leftSwing * swingKneePeak + leftStanceMicro) * walkW + 0.02 * (1 - sitW);
    const rightKneeWalk = (rightSwing * swingKneePeak + rightStanceMicro) * walkW + 0.02 * (1 - sitW);
    const leftKneeX = THREE.MathUtils.lerp(leftKneeWalk, 1.48, sitW);
    const rightKneeX = THREE.MathUtils.lerp(rightKneeWalk, 1.48, sitW);

    // Heel-to-toe foot pitch: slight dorsiflexion (-X) into heel-strike, plantarflexion (+X) on toe push-off
    const leftFootWalk =
      (-Math.max(0, sinP) * 0.18 + Math.max(0, -sinP) * 0.28 - leftSwing * 0.14) * walkW;
    const rightFootWalk =
      (-Math.max(0, -sinP) * 0.18 + Math.max(0, sinP) * 0.28 - rightSwing * 0.14) * walkW;

    this.applyCharSpaceBoneRot('LeftUpLeg', leftThighX, thighSplayY, thighSplayZ);
    this.applyCharSpaceBoneRot('RightUpLeg', rightThighX, -thighSplayY, -thighSplayZ);
    this.applyCharSpaceBoneRot('LeftLeg', leftKneeX, 0, 0);
    this.applyCharSpaceBoneRot('RightLeg', rightKneeX, 0, 0);
    this.applyCharSpaceBoneRot('LeftFoot', THREE.MathUtils.lerp(leftFootWalk, 0.04, sitW), 0, 0);
    this.applyCharSpaceBoneRot('RightFoot', THREE.MathUtils.lerp(rightFootWalk, 0.04, sitW), 0, 0);

    // 6. Calibrated Natural Human Arms (measured directly from true vertical -Y!):
    // - Standing Idle: BOTH upper arms & forearms hang STRAIGHT DOWN along outer thighs:
    //   shoulder pitch ~0 rad, outward clearance ~1.8° (0.032 rad), elbow bend strictly 0.025 rad (~1.4°)!
    // - Walking: calm relaxed low shoulder swing (±16° = ±0.28 rad) + loose nearly straight elbows (3° back -> max 15° forward)!
    // - Running: dynamic athletic shoulder swing (±39° = ±0.68 rad) + rhythmic 55°–65° (0.96–1.13 rad) elbow bend!
    // - Sitting: upper arms relax slightly forward beside torso, elbows bent forward resting hands comfortably on lap!
    const armSwingAmp = THREE.MathUtils.lerp(0.28, 0.68, runW) * walkW;
    const idleArmBreathPitch = -breathCentered * 0.012 * standIdleW;
    const idleArmClearanceZ = 0.032 + breath01 * 0.008; // ~1.8°–2.3° natural side clearance (< 0.025m horiz!)
    const walkArmClearanceZ = THREE.MathUtils.lerp(0.048, 0.075, runW);
    const armOutZ = THREE.MathUtils.lerp(
      THREE.MathUtils.lerp(idleArmClearanceZ, walkArmClearanceZ, walkW),
      0.085,
      sitW
    );

    // Upper arm pitch: +sinP swings Left arm back when Left leg swings forward (natural contralateral gait!)
    const leftArmStandWalkX = idleArmBreathPitch + sinP * armSwingAmp;
    const rightArmStandWalkX = idleArmBreathPitch - sinP * armSwingAmp;
    const sitArmX = -0.14;

    const leftArmX = THREE.MathUtils.lerp(leftArmStandWalkX, sitArmX, sitW);
    const rightArmX = THREE.MathUtils.lerp(rightArmStandWalkX, sitArmX, sitW);

    // Forearm elbow flexion (positive angle = bend forward in -X direction from upper arm line!)
    const idleElbowFlex = 0.025; // ~1.4° micro-softness (strictly within 0.0..0.05 rad!)
    const leftFwdSwing = Math.max(0, -sinP); // 0 on backswing, 1 at peak forward swing
    const rightFwdSwing = Math.max(0, sinP);

    // Walking elbow: 3° (0.05 rad) on backswing -> max 15° (0.26 rad) on forward swing (hands stay low below waist!)
    const walkLeftFlex = 0.05 + leftFwdSwing * 0.21;
    const walkRightFlex = 0.05 + rightFwdSwing * 0.21;

    // Running elbow: 55° (0.96 rad) on backswing -> 65° (1.13 rad) on forward pump
    const runLeftFlex = 0.96 + leftFwdSwing * 0.17;
    const runRightFlex = 0.96 + rightFwdSwing * 0.17;

    const moveLeftFlex = THREE.MathUtils.lerp(walkLeftFlex, runLeftFlex, runW);
    const moveRightFlex = THREE.MathUtils.lerp(walkRightFlex, runRightFlex, runW);

    const activeLeftFlex = THREE.MathUtils.lerp(idleElbowFlex, moveLeftFlex, walkW);
    const activeRightFlex = THREE.MathUtils.lerp(idleElbowFlex, moveRightFlex, walkW);

    const sitElbowFlex = 1.18;
    const leftElbowFlex = THREE.MathUtils.lerp(activeLeftFlex, sitElbowFlex, sitW);
    const rightElbowFlex = THREE.MathUtils.lerp(activeRightFlex, sitElbowFlex, sitW);

    // Forearm world pitch = upperArm pitch - elbowFlex (negative X pitches forearm FORWARD toward +Z)
    const leftForeX = leftArmX - leftElbowFlex;
    const rightForeX = rightArmX - rightElbowFlex;

    // Subtle inward arm swing convergence during running & resting hands inward onto thighs when seated
    const leftForeYaw = -0.08 * runW * (1 - sitW) - 0.26 * sitW;
    const rightForeYaw = 0.08 * runW * (1 - sitW) + 0.26 * sitW;
    const leftForeZ = armOutZ * (1 - sitW * 0.65);
    const rightForeZ = -armOutZ * (1 - sitW * 0.65);
    const leftPronation = 0.72 * sitW;
    const rightPronation = -0.72 * sitW;

    this.applyCalibratedArmChain(
      'LeftArm',
      'LeftForeArm',
      'LeftHand',
      this.leftUpperZeroQ,
      this.leftForeTotalZeroQ,
      leftArmX,
      0,
      armOutZ,
      leftForeX,
      leftForeYaw,
      leftForeZ,
      leftPronation,
      0.14 * sitW
    );

    this.applyCalibratedArmChain(
      'RightArm',
      'RightForeArm',
      'RightHand',
      this.rightUpperZeroQ,
      this.rightForeTotalZeroQ,
      rightArmX,
      0,
      -armOutZ,
      rightForeX,
      rightForeYaw,
      rightForeZ,
      rightPronation,
      0.14 * sitW
    );
  }

  private animateFallbackHuman(walkW: number, runW: number, sitW: number): void {
    const t = this.idleTime;
    const p = this.walkPhase;
    const sinP = Math.sin(p);
    const cosP = Math.cos(p);
    const breath = 0.5 - 0.5 * Math.cos(t * TWO_PI * 0.25);

    const stride = THREE.MathUtils.lerp(0.42, 0.78, runW) * walkW;
    this.fLeftLeg.rotation.x = THREE.MathUtils.lerp(-sinP * stride, -1.48, sitW);
    this.fRightLeg.rotation.x = THREE.MathUtils.lerp(sinP * stride, -1.48, sitW);

    const kneePeak = THREE.MathUtils.lerp(0.73, 1.2, runW);
    this.fLeftKnee.rotation.x = THREE.MathUtils.lerp(Math.max(0, cosP) * kneePeak * walkW, 1.45, sitW);
    this.fRightKnee.rotation.x = THREE.MathUtils.lerp(Math.max(0, -cosP) * kneePeak * walkW, 1.45, sitW);

    const armAmp = THREE.MathUtils.lerp(0.28, 0.68, runW) * walkW;
    this.fLeftArm.rotation.x = THREE.MathUtils.lerp(sinP * armAmp, -0.14, sitW);
    this.fRightArm.rotation.x = THREE.MathUtils.lerp(-sinP * armAmp, -0.14, sitW);

    const leftFlex = THREE.MathUtils.lerp(
      0.025,
      THREE.MathUtils.lerp(0.05 + Math.max(0, -sinP) * 0.21, 0.96 + Math.max(0, -sinP) * 0.17, runW),
      walkW
    );
    const rightFlex = THREE.MathUtils.lerp(
      0.025,
      THREE.MathUtils.lerp(0.05 + Math.max(0, sinP) * 0.21, 0.96 + Math.max(0, sinP) * 0.17, runW),
      walkW
    );
    this.fLeftForeArm.rotation.x = -THREE.MathUtils.lerp(leftFlex, 1.18, sitW);
    this.fRightForeArm.rotation.x = -THREE.MathUtils.lerp(rightFlex, 1.18, sitW);

    this.fTorso.rotation.x = THREE.MathUtils.lerp(0.025 * walkW + 0.135 * runW, -0.1, sitW);
    this.fTorso.rotation.y = sinP * (0.06 * walkW + 0.05 * runW) * (1 - sitW);
    this.fTorso.scale.set(1 + 0.012 * breath, 1 + 0.008 * breath, 1 + 0.018 * breath);
    this.fTorso.position.y = THREE.MathUtils.lerp(
      0.92 + Math.abs(cosP) * (0.022 * walkW + 0.036 * runW) + 0.007 * breath,
      0.56,
      sitW
    );
    this.fHead.rotation.y = Math.sin(t * TWO_PI * 0.11) * 0.025 * (1 - walkW);
  }

  private buildProceduralHumanFallback(): THREE.Group {
    const g = new THREE.Group();

    const jacketMat = new THREE.MeshStandardMaterial({ color: 0x2c485e, roughness: 0.72 });
    const pantsMat = new THREE.MeshStandardMaterial({ color: 0x9c8e7a, roughness: 0.82 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xc89d7e, roughness: 0.65 });
    const hairMat = new THREE.MeshStandardMaterial({ color: 0x2b221c, roughness: 0.85 });
    const shoeMat = new THREE.MeshStandardMaterial({ color: 0x24282e, roughness: 0.7 });

    this.fTorso = new THREE.Group();
    this.fTorso.position.set(0, 0.92, 0);
    g.add(this.fTorso);

    const chest = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.34, 6, 12), jacketMat);
    chest.scale.set(1.15, 1.0, 0.78);
    chest.position.y = 0.24;
    chest.castShadow = true;
    this.fTorso.add(chest);

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.065, 0.1, 10), skinMat);
    neck.position.y = 0.52;
    this.fTorso.add(neck);

    const headGroup = new THREE.Group();
    headGroup.position.y = 0.64;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 16, 14), skinMat);
    head.scale.set(0.92, 1.08, 0.98);
    head.castShadow = true;
    headGroup.add(head);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 14, 12, 0, Math.PI * 2, 0, Math.PI * 0.62),
      hairMat
    );
    hair.position.set(0, 0.015, -0.01);
    hair.castShadow = true;
    headGroup.add(hair);
    this.fTorso.add(headGroup);
    this.fHead = headGroup;

    const makeArm = (side: number) => {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.22, 0.42, 0);
      const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.22, 5, 10), jacketMat);
      upper.position.y = -0.14;
      upper.castShadow = true;
      shoulder.add(upper);

      const elbow = new THREE.Group();
      elbow.position.set(0, -0.27, 0);
      shoulder.add(elbow);

      const lower = new THREE.Mesh(new THREE.CapsuleGeometry(0.042, 0.2, 5, 10), jacketMat);
      lower.position.set(0, -0.12, 0);
      lower.castShadow = true;
      elbow.add(lower);

      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.042, 8, 8), skinMat);
      hand.position.set(0, -0.25, 0);
      elbow.add(hand);

      this.fTorso.add(shoulder);
      return { shoulder, elbow, hand };
    };

    const leftArm = makeArm(1);
    const rightArm = makeArm(-1);
    this.fLeftArm = leftArm.shoulder;
    this.fLeftForeArm = leftArm.elbow;
    this.fLeftHand = leftArm.hand;
    this.fRightArm = rightArm.shoulder;
    this.fRightForeArm = rightArm.elbow;
    this.fRightHand = rightArm.hand;

    const makeLeg = (side: number) => {
      const hip = new THREE.Group();
      hip.position.set(side * 0.1, 0.88, 0);
      const thigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.072, 0.3, 5, 10), pantsMat);
      thigh.position.y = -0.2;
      thigh.castShadow = true;
      hip.add(thigh);

      const knee = new THREE.Group();
      knee.position.y = -0.42;
      hip.add(knee);

      const calf = new THREE.Mesh(new THREE.CapsuleGeometry(0.058, 0.3, 5, 10), pantsMat);
      calf.position.y = -0.2;
      calf.castShadow = true;
      knee.add(calf);

      const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.08, 0.23), shoeMat);
      shoe.position.set(0, -0.42, 0.04);
      shoe.castShadow = true;
      knee.add(shoe);

      g.add(hip);
      return { hip, knee };
    };

    const left = makeLeg(1);
    const right = makeLeg(-1);
    this.fLeftLeg = left.hip;
    this.fLeftKnee = left.knee;
    this.fRightLeg = right.hip;
    this.fRightKnee = right.knee;

    return g;
  }
}
