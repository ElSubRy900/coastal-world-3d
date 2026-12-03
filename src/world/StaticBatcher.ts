import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

interface MergeBucket {
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  surfaceType?: string;
  geometries: THREE.BufferGeometry[];
}

/**
 * Normalizes a BufferGeometry into a non-indexed geometry containing strictly
 * position, normal, and uv attributes so mergeGeometries never fails across
 * BoxGeometry, PlaneGeometry, CylinderGeometry, ConeGeometry, and custom BufferGeometries.
 */
export function normalizeForMerge(
  source: THREE.BufferGeometry,
  matrixWorld?: THREE.Matrix4
): THREE.BufferGeometry {
  const geo = source.index ? source.toNonIndexed() : source.clone();

  if (matrixWorld) {
    geo.applyMatrix4(matrixWorld);
  }

  if (!geo.getAttribute('normal')) {
    geo.computeVertexNormals();
  }

  const posAttr = geo.getAttribute('position');
  if (!geo.getAttribute('uv')) {
    const uvs = new Float32Array(posAttr.count * 2);
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }

  // Strip any extra mismatched attributes (e.g. tangent/color) so every bucket matches identically
  for (const attrName of Object.keys(geo.attributes)) {
    if (attrName !== 'position' && attrName !== 'normal' && attrName !== 'uv') {
      geo.deleteAttribute(attrName);
    }
  }

  geo.clearGroups();
  return geo;
}

/**
 * Merges all static Mesh children inside `sourceRoot` by (material, castShadow, receiveShadow)
 * into minimal merged static meshes (matrixAutoUpdate = false) added to `targetGroup`.
 */
export function mergeStaticHierarchy(
  sourceRoot: THREE.Object3D,
  targetGroup: THREE.Group
): number {
  sourceRoot.updateMatrixWorld(true);

  const buckets = new Map<string, MergeBucket>();
  const materialIds = new WeakMap<THREE.Material, number>();
  let nextMatId = 1;

  const getMatId = (mat: THREE.Material): number => {
    let id = materialIds.get(mat);
    if (!id) {
      id = nextMatId++;
      materialIds.set(mat, id);
    }
    return id;
  };

  const toDispose = new Set<THREE.BufferGeometry>();

  sourceRoot.traverse((obj) => {
    if (!(obj as THREE.Mesh).isMesh) return;
    const mesh = obj as THREE.Mesh;
    if ((mesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh) return;
    if (Array.isArray(mesh.material)) return;

    const mat = mesh.material;
    const surfaceTag = typeof mesh.userData?.surfaceType === 'string' ? mesh.userData.surfaceType : undefined;
    // Bucket by (material, castShadow) — receiveShadow stays true across merged static world surfaces
    const key = `${getMatId(mat)}_${mesh.castShadow ? 1 : 0}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        material: mat,
        castShadow: mesh.castShadow,
        receiveShadow: true,
        surfaceType: surfaceTag,
        geometries: [],
      };
      buckets.set(key, bucket);
    } else if (surfaceTag && !bucket.surfaceType) {
      bucket.surfaceType = surfaceTag;
    }

    bucket.geometries.push(normalizeForMerge(mesh.geometry, mesh.matrixWorld));
    toDispose.add(mesh.geometry);
  });

  let mergedMeshCount = 0;
  for (const bucket of buckets.values()) {
    if (bucket.geometries.length === 0) continue;
    const mergedGeo = mergeGeometries(bucket.geometries, false);
    for (const g of bucket.geometries) g.dispose();
    if (!mergedGeo) continue;

    mergedGeo.computeBoundingSphere();
    const mesh = new THREE.Mesh(mergedGeo, bucket.material);
    mesh.castShadow = bucket.castShadow;
    mesh.receiveShadow = bucket.receiveShadow;
    if (bucket.surfaceType) {
      mesh.userData.surfaceType = bucket.surfaceType;
    }
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    targetGroup.add(mesh);
    mergedMeshCount++;
  }

  for (const g of toDispose) {
    g.dispose();
  }

  return mergedMeshCount;
}

/**
 * Helper to create an immutable InstancedMesh with matrixAutoUpdate = false and a valid bounding sphere.
 */
export function createStaticInstancedMesh(
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  matrices: THREE.Matrix4[],
  castShadow: boolean,
  receiveShadow: boolean
): THREE.InstancedMesh {
  const inst = new THREE.InstancedMesh(geometry, material, matrices.length);
  for (let i = 0; i < matrices.length; i++) {
    inst.setMatrixAt(i, matrices[i]);
  }
  inst.instanceMatrix.needsUpdate = true;
  inst.castShadow = castShadow;
  inst.receiveShadow = receiveShadow;
  inst.matrixAutoUpdate = false;
  inst.updateMatrix();
  inst.computeBoundingSphere();
  return inst;
}
