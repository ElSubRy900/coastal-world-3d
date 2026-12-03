import type { SurfaceType } from '../types';

export interface StaircaseSpec {
  centerX: number;
  width: number;
  zStart: number; // 40.0 (promenade edge)
  zEnd: number; // 44.8 (beach landing)
  yTop: number; // 2.60
  yBottom: number; // 1.16
  steps: number;
}

export const SEAWALL_Z = 40.0;
export const PROMENADE_START_Z = 24.0;
export const WATERLINE_Z = 59.5;

export const PIER_SPEC = {
  centerX: 22.0,
  width: 6.8,
  zStart: 40.0,
  zEnd: 72.0,
  deckY: 2.6,
};

export const BEACH_STAIRS: StaircaseSpec[] = [
  { centerX: -42.0, width: 4.8, zStart: 40.0, zEnd: 44.8, yTop: 2.6, yBottom: 1.16, steps: 9 },
  { centerX: 0.0, width: 5.4, zStart: 40.0, zEnd: 44.8, yTop: 2.6, yBottom: 1.16, steps: 9 },
  { centerX: 42.0, width: 4.8, zStart: 40.0, zEnd: 44.8, yTop: 2.6, yBottom: 1.16, steps: 9 },
];

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Base ground/road elevation along Z before seawall drop and coastal headlands.
 */
export function getTownProfileY(z: number): number {
  if (z <= -36.0) {
    return 5.4;
  }
  if (z <= -22.0) {
    const t = smoothstep(-36.0, -22.0, z);
    return 5.4 + (4.3 - 5.4) * t;
  }
  if (z <= -8.0) {
    return 4.3;
  }
  if (z <= PROMENADE_START_Z) {
    const t = smoothstep(-8.0, PROMENADE_START_Z, z);
    return 4.3 + (2.6 - 4.3) * t;
  }
  if (z <= SEAWALL_Z) {
    return 2.6;
  }
  // South of seawall: sandy shoreline sloping gently into the sea
  if (z <= 55.0) {
    const t = (z - SEAWALL_Z) / (55.0 - SEAWALL_Z);
    return 1.16 + (0.32 - 1.16) * t;
  }
  if (z <= WATERLINE_Z) {
    const t = (z - 55.0) / (WATERLINE_Z - 55.0);
    return 0.32 * (1 - t);
  }
  const t = Math.min(1, (z - WATERLINE_Z) / 22.0);
  return -2.4 * t;
}

/**
 * Full terrain surface height including scenic East/West rocky coastal headlands.
 */
export function getTerrainHeight(x: number, z: number): number {
  const base = getTownProfileY(z);

  // Outer East/West coastal headlands framing the bay beyond |x| > 88
  const absX = Math.abs(x);
  if (absX > 88.0 && z < 66.0) {
    const headlandBlend = smoothstep(88.0, 108.0, absX);
    const seawardFade = z > 46.0 ? 1.0 - smoothstep(46.0, 68.0, z) : 1.0;
    const ridgeNoise =
      Math.sin(x * 0.14 + z * 0.11) * 0.9 + Math.cos(x * 0.27 - z * 0.19) * 0.45;
    return base + (5.2 + ridgeNoise) * headlandBlend * seawardFade;
  }

  // Subtle upland park knolls behind northernmost residential boundary (z < -100)
  if (z < -98.0) {
    const northRise = smoothstep(-98.0, -114.0, z);
    return base + northRise * (2.8 + Math.sin(x * 0.09) * 0.6);
  }

  return base;
}

/**
 * Checks whether (x, z) is within a seawall opening (stairs or pier entrance).
 */
export function isSeawallOpening(x: number): boolean {
  for (const st of BEACH_STAIRS) {
    if (Math.abs(x - st.centerX) <= st.width * 0.5 + 0.15) {
      return true;
    }
  }
  if (Math.abs(x - PIER_SPEC.centerX) <= PIER_SPEC.width * 0.5 + 0.15) {
    return true;
  }
  return false;
}

/**
 * Classifies ground material under (x, y, z) into 5 distinct surfaces for accurate footstep audio:
 * 'wood' (boardwalk & pier), 'sand' (beach), 'asphalt' (town roads & crosswalks),
 * 'concrete' (sidewalks, plaza, stone stairs, patios), and 'grass' (lawns & park turf).
 */
export function getSurfaceType(x: number, y: number, z: number): SurfaceType {
  // 1. Wooden ocean pier deck
  if (
    z >= PIER_SPEC.zStart &&
    z <= PIER_SPEC.zEnd + 0.5 &&
    Math.abs(x - PIER_SPEC.centerX) <= PIER_SPEC.width * 0.5 + 0.3 &&
    y > 2.0
  ) {
    return 'wood';
  }

  // 2. Sandy shoreline south of seawall (except stone beach staircases -> 'concrete')
  if (z > SEAWALL_Z + 0.2 && y < 2.2) {
    for (const st of BEACH_STAIRS) {
      if (Math.abs(x - st.centerX) <= st.width * 0.5 + 0.25 && z <= st.zEnd + 0.2) {
        return 'concrete';
      }
    }
    return 'sand';
  }

  // 3. Waterfront Promenade: timber boardwalk wings (|x| >= 18) vs central stone/concrete plaza (|x| < 18)
  if (z >= PROMENADE_START_Z && z <= SEAWALL_Z + 0.2) {
    return Math.abs(x) >= 18.0 ? 'wood' : 'concrete';
  }

  // 4. Asphalt town road carriageways & signalized intersections/crosswalks (checked before sidewalks)
  const onNSAsphalt =
    (Math.abs(x) <= 4.5 && z >= -98.0 && z <= PROMENADE_START_Z) ||
    (Math.abs(x + 52.0) <= 3.7 && z >= -90.0 && z <= PROMENADE_START_Z) ||
    (Math.abs(x - 52.0) <= 3.7 && z >= -90.0 && z <= PROMENADE_START_Z);
  const onEWAsphalt =
    (Math.abs(z + 15.0) <= 5.0 && Math.abs(x) <= 84.0) ||
    (Math.abs(z + 52.0) <= 3.8 && Math.abs(x) <= 78.0) ||
    (Math.abs(z + 84.0) <= 3.8 && Math.abs(x) <= 78.0);
  if (onNSAsphalt || onEWAsphalt) {
    return 'asphalt';
  }

  // 5. Raised concrete sidewalks & café terrace strips bordering roads
  const onNSSidewalk =
    (Math.abs(x) <= 7.5 && z >= -98.0 && z <= PROMENADE_START_Z) ||
    (Math.abs(x + 52.0) <= 6.0 && z >= -90.0 && z <= PROMENADE_START_Z) ||
    (Math.abs(x - 52.0) <= 6.0 && z >= -90.0 && z <= PROMENADE_START_Z);
  const onEWSidewalk =
    (Math.abs(z + 15.0) <= 8.3 && Math.abs(x) <= 84.0) ||
    (Math.abs(z + 52.0) <= 6.0 && Math.abs(x) <= 78.0) ||
    (Math.abs(z + 84.0) <= 6.0 && Math.abs(x) <= 78.0);
  if (onNSSidewalk || onEWSidewalk) {
    return 'concrete';
  }

  return 'grass';
}
