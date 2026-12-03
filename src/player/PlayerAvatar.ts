import * as THREE from 'three';
import { AssetManager } from '../assets/AssetManager';

interface BoneRestData {
  bone: THREE.Bone;
  restLocalQuat: THREE.Quaternion;
  restWorldQuat: THREE.Quaternion;
  restWorldQuatInv: THREE.Quaternion;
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
  private fTorso!: THREE.Group;

  private glbLoaded = false;
  private glbRoot: THREE.Object3D | null = null;
  private glbRestY = 0;
  private bones = new Map<string, BoneRestData>();
  private hipsBone: THREE.Bone | null = null;
  private hipsRestPos = new THREE.Vector3();

  private animPhase = 0;
  private smoothSpeed = 0;
  private sitBlend = 0;
  private currentYaw = 0;

  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpCharQuat = new THREE.Quaternion();
  private readonly tmpDeltaLocal = new THREE.Quaternion();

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

  public update(
    dt: number,
    footPosition: THREE.Vector3,
    horizontalSpeed: number,
    targetYaw: number | null,
    isSeated = false
  ): void {
    this.root.position.copy(footPosition);
    if (!this.root.visible) return;

    // Smoothly turn character toward movement or bench heading
    if (targetYaw !== null) {
      let diff = targetYaw - this.currentYaw;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      this.currentYaw += diff * Math.min(1, dt * 11.5);
    }
    this.root.rotation.y = this.currentYaw;

    // Smooth sit / stand pose transition
    const targetSit = isSeated ? 1.0 : 0.0;
    this.sitBlend = THREE.MathUtils.lerp(this.sitBlend, targetSit, Math.min(1, dt * 8.5));
    if (Math.abs(this.sitBlend - targetSit) < 0.002) {
      this.sitBlend = targetSit;
    }

    // Smooth locomotion blend (zeroed while seated)
    const effectiveSpeed = isSeated ? 0 : horizontalSpeed;
    this.smoothSpeed = THREE.MathUtils.lerp(this.smoothSpeed, effectiveSpeed, Math.min(1, dt * 10));
    const walkWeight = THREE.MathUtils.clamp(this.smoothSpeed / 3.8, 0, 1) * (1 - this.sitBlend);
    const runWeight = THREE.MathUtils.clamp((this.smoothSpeed - 4.2) / 3.0, 0, 1) * (1 - this.sitBlend);

    const freq = THREE.MathUtils.lerp(1.35, THREE.MathUtils.lerp(7.6, 11.2, runWeight), walkWeight);
    this.animPhase += dt * freq;

    if (this.glbLoaded) {
      this.animateGLBSkeleton(walkWeight, runWeight, this.sitBlend);
    } else {
      this.animateFallbackHuman(walkWeight, runWeight, this.sitBlend);
    }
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

    // Capture rest quaternions in character space (before root rotation)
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
        });
        if (cleanName === 'Hips') {
          this.hipsBone = bone;
          this.hipsRestPos.copy(bone.position);
        }
      }
    });

    this.root.position.copy(savedRootPos);
    this.root.rotation.y = savedRootRot;
    this.root.remove(this.fallbackGroup);
    this.glbRoot = model;
    this.glbLoaded = true;
  }

  /**
   * Apply character-space rotation (X=pitch, Y=yaw, Z=roll) cleanly regardless of bone local roll!
   * q_local = q_rest * inv(R_bone_rest) * Q_char * R_bone_rest
   */
  private applyCharSpaceBoneRot(name: string, rx: number, ry: number, rz: number): void {
    const entry = this.bones.get(name);
    if (!entry) return;
    this.tmpEuler.set(rx, ry, rz, 'XYZ');
    this.tmpCharQuat.setFromEuler(this.tmpEuler);
    this.tmpDeltaLocal
      .copy(entry.restWorldQuatInv)
      .multiply(this.tmpCharQuat)
      .multiply(entry.restWorldQuat);
    entry.bone.quaternion.copy(entry.restLocalQuat).multiply(this.tmpDeltaLocal);
  }

  public resetSitBlend(): void {
    this.sitBlend = 0;
  }

  private animateGLBSkeleton(walkW: number, runW: number, sitW: number): void {
    const p = this.animPhase;
    const sinP = Math.sin(p);
    const cosP = Math.cos(p);

    // Subtle idle breathing (calm & slow while sitting)
    const idleBreath = Math.sin(p * 0.95) * (1 - walkW * 0.6);

    // Position pelvis cleanly on top of the bench wooden slats with knees clear of the front edge
    if (this.glbRoot) {
      this.glbRoot.position.y = this.glbRestY - 0.34 * sitW;
      this.glbRoot.position.z = 0.08 * sitW;
    }

    // Hips subtle vertical bounce during walk/run (0 when seated)
    if (this.hipsBone && this.glbRoot) {
      const bounce = Math.abs(cosP) * (0.022 * walkW + 0.032 * runW) * (1 - sitW);
      this.hipsBone.position.set(
        this.hipsRestPos.x,
        this.hipsRestPos.y + bounce,
        this.hipsRestPos.z
      );
    }

    // Torso: slight forward lean when running, relaxed gentle recline against backrest when seated
    const walkTorsoLean = 0.04 * walkW + 0.16 * runW + idleBreath * 0.015;
    const sitTorsoLean = -0.14 + idleBreath * 0.012;
    const torsoLean = THREE.MathUtils.lerp(walkTorsoLean, sitTorsoLean, sitW);
    const torsoYaw = sinP * (0.055 * walkW + 0.08 * runW) * (1 - sitW);
    const sitHeadScan = Math.sin(p * 0.32) * 0.07 * sitW;

    this.applyCharSpaceBoneRot('Spine', torsoLean * 0.5, torsoYaw * 0.5, 0);
    this.applyCharSpaceBoneRot('Spine1', torsoLean * 0.5, torsoYaw * 0.5, 0);
    this.applyCharSpaceBoneRot(
      'Head',
      THREE.MathUtils.lerp(-torsoLean * 0.35, 0.06, sitW),
      -torsoYaw * 0.45 + sitHeadScan,
      Math.sin(p * 0.5) * 0.015
    );

    // Legs: Negative X swings thigh FORWARD (+Z); Positive X bends knee BACKWARD (-Z)
    const strideAmp = THREE.MathUtils.lerp(0.46, 0.78, runW) * walkW;
    const leftThighX = THREE.MathUtils.lerp(-sinP * strideAmp, -1.48, sitW);
    const rightThighX = THREE.MathUtils.lerp(sinP * strideAmp, -1.48, sitW);
    const thighSplayY = 0.06 * sitW;
    const thighSplayZ = 0.04 * sitW;

    const leftKneeWalk = Math.max(0, cosP) * THREE.MathUtils.lerp(0.68, 1.18, runW) * walkW + 0.03;
    const rightKneeWalk = Math.max(0, -cosP) * THREE.MathUtils.lerp(0.68, 1.18, runW) * walkW + 0.03;
    const leftKneeX = THREE.MathUtils.lerp(leftKneeWalk, 1.42, sitW);
    const rightKneeX = THREE.MathUtils.lerp(rightKneeWalk, 1.42, sitW);

    this.applyCharSpaceBoneRot('LeftUpLeg', leftThighX, thighSplayY, thighSplayZ);
    this.applyCharSpaceBoneRot('RightUpLeg', rightThighX, -thighSplayY, -thighSplayZ);
    this.applyCharSpaceBoneRot('LeftLeg', leftKneeX, 0, 0);
    this.applyCharSpaceBoneRot('RightLeg', rightKneeX, 0, 0);
    this.applyCharSpaceBoneRot(
      'LeftFoot',
      THREE.MathUtils.lerp(-leftThighX * 0.35 - leftKneeWalk * 0.25, 0.08, sitW),
      0,
      0
    );
    this.applyCharSpaceBoneRot(
      'RightFoot',
      THREE.MathUtils.lerp(-rightThighX * 0.35 - rightKneeWalk * 0.25, 0.08, sitW),
      0,
      0
    );

    // Arms: tucked comfortably at sides with forearms resting naturally on lap/thighs when seated
    const armSwingAmp = THREE.MathUtils.lerp(0.34, 0.68, runW) * walkW;
    const leftArmX = THREE.MathUtils.lerp(sinP * armSwingAmp + idleBreath * 0.02, -0.18, sitW);
    const rightArmX = THREE.MathUtils.lerp(-sinP * armSwingAmp - idleBreath * 0.02, -0.18, sitW);

    const baseElbow = THREE.MathUtils.lerp(0.14, 0.85, runW) * walkW + 0.08;
    const leftElbowWalk = -(baseElbow + Math.max(0, -sinP) * 0.28 * walkW);
    const rightElbowWalk = -(baseElbow + Math.max(0, sinP) * 0.28 * walkW);
    const leftElbowX = THREE.MathUtils.lerp(leftElbowWalk, -0.96, sitW);
    const rightElbowX = THREE.MathUtils.lerp(rightElbowWalk, -0.96, sitW);

    this.applyCharSpaceBoneRot('LeftArm', leftArmX, 0.04 * sitW, THREE.MathUtils.lerp(-0.32, -0.52, sitW));
    this.applyCharSpaceBoneRot('RightArm', rightArmX, -0.04 * sitW, THREE.MathUtils.lerp(0.32, 0.52, sitW));
    this.applyCharSpaceBoneRot('LeftForeArm', leftElbowX, -0.26 * sitW, 0);
    this.applyCharSpaceBoneRot('RightForeArm', rightElbowX, 0.26 * sitW, 0);
  }

  private animateFallbackHuman(walkW: number, runW: number, sitW: number): void {
    const p = this.animPhase;
    const sinP = Math.sin(p);
    const cosP = Math.cos(p);

    const stride = THREE.MathUtils.lerp(0.48, 0.82, runW) * walkW;
    this.fLeftLeg.rotation.x = THREE.MathUtils.lerp(-sinP * stride, -1.48, sitW);
    this.fRightLeg.rotation.x = THREE.MathUtils.lerp(sinP * stride, -1.48, sitW);

    this.fLeftKnee.rotation.x = THREE.MathUtils.lerp(Math.max(0, cosP) * 0.72 * walkW, 1.45, sitW);
    this.fRightKnee.rotation.x = THREE.MathUtils.lerp(Math.max(0, -cosP) * 0.72 * walkW, 1.45, sitW);

    const armAmp = THREE.MathUtils.lerp(0.36, 0.72, runW) * walkW;
    this.fLeftArm.rotation.x = THREE.MathUtils.lerp(sinP * armAmp, -0.45, sitW);
    this.fRightArm.rotation.x = THREE.MathUtils.lerp(-sinP * armAmp, -0.45, sitW);

    this.fTorso.rotation.x = THREE.MathUtils.lerp(0.04 * walkW + 0.14 * runW, -0.14, sitW);
    this.fTorso.position.y = THREE.MathUtils.lerp(0.92 + Math.abs(cosP) * 0.025 * walkW, 0.56, sitW);
  }

  private buildProceduralHumanFallback(): THREE.Group {
    const g = new THREE.Group();

    const jacketMat = new THREE.MeshStandardMaterial({ color: 0x2c485e, roughness: 0.72 });
    const pantsMat = new THREE.MeshStandardMaterial({ color: 0xb9aa92, roughness: 0.82 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xdfb18f, roughness: 0.65 });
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

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 16, 14), skinMat);
    head.scale.set(0.92, 1.08, 0.98);
    head.position.y = 0.64;
    head.castShadow = true;
    this.fTorso.add(head);

    const hair = new THREE.Mesh(
      new THREE.SphereGeometry(0.12, 14, 12, 0, Math.PI * 2, 0, Math.PI * 0.62),
      hairMat
    );
    hair.position.set(0, 0.655, -0.01);
    hair.castShadow = true;
    this.fTorso.add(hair);

    const makeArm = (side: number) => {
      const shoulder = new THREE.Group();
      shoulder.position.set(side * 0.23, 0.42, 0);
      const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.052, 0.24, 5, 10), jacketMat);
      upper.position.y = -0.15;
      upper.castShadow = true;
      shoulder.add(upper);

      const lower = new THREE.Mesh(new THREE.CapsuleGeometry(0.045, 0.22, 5, 10), jacketMat);
      lower.position.set(0, -0.38, 0.03);
      lower.rotation.x = -0.18;
      lower.castShadow = true;
      shoulder.add(lower);

      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.045, 8, 8), skinMat);
      hand.position.set(0, -0.52, 0.05);
      shoulder.add(hand);
      this.fTorso.add(shoulder);
      return shoulder;
    };

    this.fLeftArm = makeArm(1);
    this.fRightArm = makeArm(-1);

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
