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
  private bones = new Map<string, BoneRestData>();
  private hipsBone: THREE.Bone | null = null;
  private hipsRestPos = new THREE.Vector3();

  private animPhase = 0;
  private smoothSpeed = 0;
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
    targetYaw: number | null
  ): void {
    this.root.position.copy(footPosition);
    if (!this.root.visible) return;

    // Smoothly turn character toward movement heading
    if (targetYaw !== null) {
      let diff = targetYaw - this.currentYaw;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      this.currentYaw += diff * Math.min(1, dt * 11.5);
    }
    this.root.rotation.y = this.currentYaw;

    // Smooth locomotion blend
    this.smoothSpeed = THREE.MathUtils.lerp(this.smoothSpeed, horizontalSpeed, Math.min(1, dt * 10));
    const walkWeight = THREE.MathUtils.clamp(this.smoothSpeed / 3.8, 0, 1);
    const runWeight = THREE.MathUtils.clamp((this.smoothSpeed - 4.2) / 3.0, 0, 1);

    const freq = THREE.MathUtils.lerp(1.5, THREE.MathUtils.lerp(7.6, 11.2, runWeight), walkWeight);
    this.animPhase += dt * freq;

    if (this.glbLoaded) {
      this.animateGLBSkeleton(walkWeight, runWeight);
    } else {
      this.animateFallbackHuman(walkWeight, runWeight);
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
    model.position.y = -scaledBox.min.y;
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

  private animateGLBSkeleton(walkW: number, runW: number): void {
    const p = this.animPhase;
    const sinP = Math.sin(p);
    const cosP = Math.cos(p);

    // Subtle idle breathing
    const idleBreath = Math.sin(p * 1.1) * (1 - walkW * 0.6);

    // Hips subtle vertical bounce during walk/run
    if (this.hipsBone && this.glbRoot) {
      const bounce = Math.abs(cosP) * (0.022 * walkW + 0.032 * runW);
      this.hipsBone.position.set(
        this.hipsRestPos.x,
        this.hipsRestPos.y + bounce,
        this.hipsRestPos.z
      );
    }

    // Torso forward lean & gentle counter-twist
    const torsoLean = 0.04 * walkW + 0.16 * runW + idleBreath * 0.015;
    const torsoYaw = sinP * (0.055 * walkW + 0.08 * runW);
    this.applyCharSpaceBoneRot('Spine', torsoLean * 0.5, torsoYaw * 0.5, 0);
    this.applyCharSpaceBoneRot('Spine1', torsoLean * 0.5, torsoYaw * 0.5, 0);
    this.applyCharSpaceBoneRot('Head', -torsoLean * 0.35, -torsoYaw * 0.45, Math.sin(p * 0.5) * 0.018);

    // Legs: in character space (+X left, +Y up, +Z forward):
    // Negative X rotation swings thigh FORWARD (+Z); positive X bends knee BACKWARD (-Z)
    const strideAmp = THREE.MathUtils.lerp(0.46, 0.78, runW) * walkW;
    const leftThighX = -sinP * strideAmp;
    const rightThighX = sinP * strideAmp;

    const leftKneeX = Math.max(0, cosP) * THREE.MathUtils.lerp(0.68, 1.18, runW) * walkW + 0.03;
    const rightKneeX = Math.max(0, -cosP) * THREE.MathUtils.lerp(0.68, 1.18, runW) * walkW + 0.03;

    this.applyCharSpaceBoneRot('LeftUpLeg', leftThighX, 0, 0);
    this.applyCharSpaceBoneRot('RightUpLeg', rightThighX, 0, 0);
    this.applyCharSpaceBoneRot('LeftLeg', leftKneeX, 0, 0);
    this.applyCharSpaceBoneRot('RightLeg', rightKneeX, 0, 0);
    this.applyCharSpaceBoneRot('LeftFoot', -leftThighX * 0.35 - leftKneeX * 0.25, 0, 0);
    this.applyCharSpaceBoneRot('RightFoot', -rightThighX * 0.35 - rightKneeX * 0.25, 0, 0);

    // Arms: relax A-pose slightly down toward sides (LeftArm roll -Z, RightArm roll +Z) + opposite swing!
    const armSwingAmp = THREE.MathUtils.lerp(0.34, 0.68, runW) * walkW;
    const leftArmX = sinP * armSwingAmp + idleBreath * 0.02;
    const rightArmX = -sinP * armSwingAmp - idleBreath * 0.02;

    // Elbows bend forward (-X in char space) especially when running
    const baseElbow = THREE.MathUtils.lerp(0.14, 0.85, runW) * walkW + 0.08;
    const leftElbowX = -(baseElbow + Math.max(0, -sinP) * 0.28 * walkW);
    const rightElbowX = -(baseElbow + Math.max(0, sinP) * 0.28 * walkW);

    this.applyCharSpaceBoneRot('LeftArm', leftArmX, 0, -0.32);
    this.applyCharSpaceBoneRot('RightArm', rightArmX, 0, 0.32);
    this.applyCharSpaceBoneRot('LeftForeArm', leftElbowX, 0, 0);
    this.applyCharSpaceBoneRot('RightForeArm', rightElbowX, 0, 0);
  }

  private animateFallbackHuman(walkW: number, runW: number): void {
    const p = this.animPhase;
    const sinP = Math.sin(p);
    const cosP = Math.cos(p);

    const stride = THREE.MathUtils.lerp(0.48, 0.82, runW) * walkW;
    this.fLeftLeg.rotation.x = -sinP * stride;
    this.fRightLeg.rotation.x = sinP * stride;

    this.fLeftKnee.rotation.x = Math.max(0, cosP) * 0.72 * walkW;
    this.fRightKnee.rotation.x = Math.max(0, -cosP) * 0.72 * walkW;

    const armAmp = THREE.MathUtils.lerp(0.36, 0.72, runW) * walkW;
    this.fLeftArm.rotation.x = sinP * armAmp;
    this.fRightArm.rotation.x = -sinP * armAmp;

    this.fTorso.rotation.x = 0.04 * walkW + 0.14 * runW;
    this.fTorso.position.y = 0.92 + Math.abs(cosP) * 0.025 * walkW;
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
