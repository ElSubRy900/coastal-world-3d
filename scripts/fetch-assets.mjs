#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_ASSETS = path.join(ROOT, 'public', 'assets');
const TEX_DIR = path.join(PUBLIC_ASSETS, 'textures');
const HDRI_DIR = path.join(PUBLIC_ASSETS, 'hdri');
const MODEL_DIR = path.join(PUBLIC_ASSETS, 'models');

fs.mkdirSync(TEX_DIR, { recursive: true });
fs.mkdirSync(HDRI_DIR, { recursive: true });
fs.mkdirSync(MODEL_DIR, { recursive: true });

/**
 * Encode raw RGBA buffer into a valid PNG file using Node's built-in zlib.
 */
function encodePNG(width, height, rgba) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  }

  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    const srcStart = y * width * 4;
    rgba.copy(raw, rowStart + 1, srcStart, srcStart + width * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 6 });

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function hash2d(ix, iy, seed = 1) {
  let h = (ix * 374761393 + iy * 668265263 + seed * 1442695041) | 0;
  h = ((h ^ (h >>> 13)) * 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function tileableNoise(u, v, freq, seed) {
  const x = u * freq;
  const y = v * freq;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const ix0 = ((x0 % freq) + freq) % freq;
  const iy0 = ((y0 % freq) + freq) % freq;
  const ix1 = (ix0 + 1) % freq;
  const iy1 = (iy0 + 1) % freq;
  const n00 = hash2d(ix0, iy0, seed);
  const n10 = hash2d(ix1, iy0, seed);
  const n01 = hash2d(ix0, iy1, seed);
  const n11 = hash2d(ix1, iy1, seed);
  const nx0 = n00 + (n10 - n00) * sx;
  const nx1 = n01 + (n11 - n01) * sx;
  return nx0 + (nx1 - nx0) * sy;
}

function generateSandPBR(size = 512) {
  const color = Buffer.alloc(size * size * 4);
  const normal = Buffer.alloc(size * size * 4);
  const rough = Buffer.alloc(size * size * 4);
  const heights = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const ripple = Math.sin((v * 14 + Math.sin(u * Math.PI * 2 * 2) * 0.35 + tileableNoise(u, v, 8, 11) * 0.6) * Math.PI * 2) * 0.5 + 0.5;
      const med = tileableNoise(u, v, 32, 23);
      const fine = hash2d(x, y, 71);
      const shell = hash2d(x, y, 109) > 0.992 ? 0.14 : 0;
      const h = ripple * 0.52 + med * 0.28 + fine * 0.20;
      heights[y * size + x] = h;

      const idx = (y * size + x) * 4;
      const shade = 0.88 + ripple * 0.08 + (med - 0.5) * 0.08 + (fine - 0.5) * 0.1 + shell;
      color[idx] = Math.min(255, Math.max(0, Math.round(224 * shade)));
      color[idx + 1] = Math.min(255, Math.max(0, Math.round(204 * shade)));
      color[idx + 2] = Math.min(255, Math.max(0, Math.round(168 * shade)));
      color[idx + 3] = 255;

      const rVal = Math.min(255, Math.max(80, Math.round((0.82 - shell * 1.5 + (fine - 0.5) * 0.14) * 255)));
      rough[idx] = rVal;
      rough[idx + 1] = rVal;
      rough[idx + 2] = rVal;
      rough[idx + 3] = 255;
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (heights[y * size + xp] - heights[y * size + xm]) * 2.4;
      const dy = (heights[yp * size + x] - heights[ym * size + x]) * 2.4;
      const len = Math.hypot(-dx, -dy, 1);
      const idx = (y * size + x) * 4;
      normal[idx] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
      normal[idx + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
      normal[idx + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
      normal[idx + 3] = 255;
    }
  }

  fs.writeFileSync(path.join(TEX_DIR, 'sand_color.png'), encodePNG(size, size, color));
  fs.writeFileSync(path.join(TEX_DIR, 'sand_normal.png'), encodePNG(size, size, normal));
  fs.writeFileSync(path.join(TEX_DIR, 'sand_roughness.png'), encodePNG(size, size, rough));
}

function generateRoofTilesPBR(size = 512) {
  const color = Buffer.alloc(size * size * 4);
  const normal = Buffer.alloc(size * size * 4);
  const rough = Buffer.alloc(size * size * 4);
  const heights = new Float32Array(size * size);

  const cols = 8;
  const rows = 10;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const row = Math.floor(v * rows);
      const rowFrac = v * rows - row;
      const uShifted = (u + (row % 2) * (0.5 / cols)) % 1;
      const col = Math.floor(uShifted * cols);
      const colFrac = uShifted * cols - col;

      const arch = Math.sin(colFrac * Math.PI);
      const overlap = 1.0 - rowFrac * 0.35;
      const seam = rowFrac < 0.07 || colFrac < 0.04 || colFrac > 0.96 ? 0.15 : 1.0;
      const grain = tileableNoise(u, v, 48, 53) * 0.12 + hash2d(x, y, 89) * 0.05;
      const tileVar = (hash2d(col, row, 31) - 0.5) * 0.16;
      const h = arch * overlap * seam + grain * 0.3;
      heights[y * size + x] = h;

      const idx = (y * size + x) * 4;
      const lit = (0.72 + arch * 0.25) * (seam < 1 ? 0.58 : 1.0) + tileVar + (grain - 0.08);
      // Neutral light clay/ceramic base so material.color can tint terracotta, slate, or charcoal cleanly
      color[idx] = Math.min(255, Math.max(0, Math.round(218 * lit)));
      color[idx + 1] = Math.min(255, Math.max(0, Math.round(206 * lit)));
      color[idx + 2] = Math.min(255, Math.max(0, Math.round(196 * lit)));
      color[idx + 3] = 255;

      const rVal = Math.min(255, Math.max(60, Math.round((0.68 - arch * 0.12 + grain) * 255)));
      rough[idx] = rVal;
      rough[idx + 1] = rVal;
      rough[idx + 2] = rVal;
      rough[idx + 3] = 255;
    }
  }

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const ym = (y - 1 + size) % size;
      const yp = (y + 1) % size;
      const dx = (heights[y * size + xp] - heights[y * size + xm]) * 3.2;
      const dy = (heights[yp * size + x] - heights[ym * size + x]) * 3.2;
      const len = Math.hypot(-dx, -dy, 1);
      const idx = (y * size + x) * 4;
      normal[idx] = Math.round(((-dx / len) * 0.5 + 0.5) * 255);
      normal[idx + 1] = Math.round(((-dy / len) * 0.5 + 0.5) * 255);
      normal[idx + 2] = Math.round(((1 / len) * 0.5 + 0.5) * 255);
      normal[idx + 3] = 255;
    }
  }

  fs.writeFileSync(path.join(TEX_DIR, 'roof_tiles_color.png'), encodePNG(size, size, color));
  fs.writeFileSync(path.join(TEX_DIR, 'roof_tiles_normal.png'), encodePNG(size, size, normal));
  fs.writeFileSync(path.join(TEX_DIR, 'roof_tiles_roughness.png'), encodePNG(size, size, rough));
}

function downloadViaGhApi(repo, repoPath, ref, destFile) {
  if (fs.existsSync(destFile) && fs.statSync(destFile).size > 256) {
    return;
  }
  console.log(`Fetching ${repo}/${repoPath} -> ${path.relative(ROOT, destFile)}`);
  const metaJson = execFileSync(
    'gh',
    ['api', `repos/${repo}/contents/${repoPath}?ref=${ref}`],
    { maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }
  );
  const meta = JSON.parse(metaJson);
  if (meta.content && meta.encoding === 'base64') {
    fs.writeFileSync(destFile, Buffer.from(meta.content.replace(/\s+/g, ''), 'base64'));
    return;
  }
  const blobJson = execFileSync(
    'gh',
    ['api', `repos/${repo}/git/blobs/${meta.sha}`],
    { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }
  );
  const blob = JSON.parse(blobJson);
  fs.writeFileSync(destFile, Buffer.from(blob.content.replace(/\s+/g, ''), 'base64'));
}

function copyOrFetchThreeAsset(localScratchBase, relPath, destFile) {
  const scratchCandidate = localScratchBase ? path.join(localScratchBase, relPath) : null;
  if (scratchCandidate && fs.existsSync(scratchCandidate)) {
    fs.copyFileSync(scratchCandidate, destFile);
    console.log(`Copied Three.js asset ${relPath} -> ${path.relative(ROOT, destFile)}`);
    return;
  }
  downloadViaGhApi('mrdoob/three.js', relPath, 'r170', destFile);
}

function verifyAsset(filePath, expectedType) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing asset file: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 128) {
    throw new Error(`Asset too small (${stat.size}B): ${filePath}`);
  }
  const fd = fs.openSync(filePath, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  fs.closeSync(fd);

  const ascii = head.toString('utf8');
  if (ascii.startsWith('<!DOCTYPE') || ascii.startsWith('<html') || ascii.startsWith('{"message"')) {
    throw new Error(`Invalid HTML/JSON error payload in asset: ${filePath}`);
  }

  if (expectedType === 'jpg') {
    if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) {
      throw new Error(`Invalid JPEG header in ${filePath}`);
    }
  } else if (expectedType === 'png') {
    if (head[0] !== 0x89 || head[1] !== 0x50 || head[2] !== 0x4e || head[3] !== 0x47) {
      throw new Error(`Invalid PNG header in ${filePath}`);
    }
  } else if (expectedType === 'hdr') {
    if (!ascii.startsWith('#?RADIANCE') && !ascii.startsWith('#?RGBE')) {
      throw new Error(`Invalid Radiance HDR header in ${filePath}`);
    }
  } else if (expectedType === 'glb') {
    if (head.toString('ascii', 0, 4) !== 'glTF') {
      throw new Error(`Invalid glTF binary magic in ${filePath}`);
    }
  }
  return stat.size;
}

async function main() {
  const scratchEnv = process.env.THREE_SCRATCH_DIR || '';

  // 1. Official Three.js PBR textures, HDRI, and GLB models
  const threeAssets = [
    ['examples/textures/waternormals.jpg', path.join(TEX_DIR, 'waternormals.jpg'), 'jpg'],
    ['examples/textures/brick_diffuse.jpg', path.join(TEX_DIR, 'brick_color.jpg'), 'jpg'],
    ['examples/textures/brick_bump.jpg', path.join(TEX_DIR, 'brick_bump.jpg'), 'jpg'],
    ['examples/textures/brick_roughness.jpg', path.join(TEX_DIR, 'brick_roughness.jpg'), 'jpg'],
    ['examples/textures/hardwood2_diffuse.jpg', path.join(TEX_DIR, 'wood_color.jpg'), 'jpg'],
    ['examples/textures/hardwood2_bump.jpg', path.join(TEX_DIR, 'wood_bump.jpg'), 'jpg'],
    ['examples/textures/hardwood2_roughness.jpg', path.join(TEX_DIR, 'wood_roughness.jpg'), 'jpg'],
    ['examples/textures/terrain/grasslight-big.jpg', path.join(TEX_DIR, 'grass_color.jpg'), 'jpg'],
    ['examples/textures/equirectangular/blouberg_sunrise_2_1k.hdr', path.join(HDRI_DIR, 'coastal_sunrise_1k.hdr'), 'hdr'],
    ['examples/models/gltf/readyplayer.me.glb', path.join(MODEL_DIR, 'explorer_avatar.glb'), 'glb'],
    ['examples/models/gltf/coffeeMug.glb', path.join(MODEL_DIR, 'coffee_mug.glb'), 'glb'],
  ];

  for (const [rel, dest] of threeAssets) {
    copyOrFetchThreeAsset(scratchEnv, rel, dest);
  }

  // 2. CC0 1.0 AmbientCG PBR texture sets (Asphalt, Concrete Sidewalk, Plaster)
  const cc0Assets = [
    ['itz019/tls-textures', 'street_asphalt_Color.png', 'main', path.join(TEX_DIR, 'asphalt_color.png'), 'png'],
    ['itz019/tls-textures', 'street_asphalt_NormalGL.jpg', 'main', path.join(TEX_DIR, 'asphalt_normal.jpg'), 'jpg'],
    ['itz019/tls-textures', 'street_asphalt_Roughness.jpg', 'main', path.join(TEX_DIR, 'asphalt_roughness.jpg'), 'jpg'],
    ['itz019/tls-textures', 'sidewalk_concrete_Color.png', 'main', path.join(TEX_DIR, 'concrete_color.png'), 'png'],
    ['itz019/tls-textures', 'sidewalk_concrete_NormalGL.jpg', 'main', path.join(TEX_DIR, 'concrete_normal.jpg'), 'jpg'],
    ['itz019/tls-textures', 'sidewalk_concrete_Roughness.jpg', 'main', path.join(TEX_DIR, 'concrete_roughness.jpg'), 'jpg'],
    ['itz019/tls-textures', 'wall_plaster_dirty_Color.png', 'main', path.join(TEX_DIR, 'plaster_color.png'), 'png'],
    ['itz019/tls-textures', 'wall_plaster_dirty_NormalGL.jpg', 'main', path.join(TEX_DIR, 'plaster_normal.jpg'), 'jpg'],
    ['itz019/tls-textures', 'wall_plaster_dirty_Roughness.jpg', 'main', path.join(TEX_DIR, 'plaster_roughness.jpg'), 'jpg'],
  ];

  for (const [repo, repoPath, ref, dest] of cc0Assets) {
    downloadViaGhApi(repo, repoPath, ref, dest);
  }

  // 3. Khronos Official glTF Sample Asset prop (.glb)
  downloadViaGhApi(
    'KhronosGroup/glTF-Sample-Assets',
    'Models/GlassVaseFlowers/glTF-Binary/GlassVaseFlowers.glb',
    'main',
    path.join(MODEL_DIR, 'cafe_flowers.glb')
  );

  // 4. Seamless Sand & Roof Tiles PBR texture sets
  if (!fs.existsSync(path.join(TEX_DIR, 'sand_color.png'))) {
    console.log('Generating seamless Sand PBR texture set...');
    generateSandPBR(512);
  }
  if (!fs.existsSync(path.join(TEX_DIR, 'roof_tiles_color.png'))) {
    console.log('Generating seamless Roof Tiles PBR texture set...');
    generateRoofTilesPBR(512);
  }

  // 5. Strict verification of every asset
  const checks = [
    ...threeAssets.map(([, dest, type]) => [dest, type]),
    ...cc0Assets.map(([, , , dest, type]) => [dest, type]),
    [path.join(MODEL_DIR, 'cafe_flowers.glb'), 'glb'],
    [path.join(TEX_DIR, 'sand_color.png'), 'png'],
    [path.join(TEX_DIR, 'sand_normal.png'), 'png'],
    [path.join(TEX_DIR, 'sand_roughness.png'), 'png'],
    [path.join(TEX_DIR, 'roof_tiles_color.png'), 'png'],
    [path.join(TEX_DIR, 'roof_tiles_normal.png'), 'png'],
    [path.join(TEX_DIR, 'roof_tiles_roughness.png'), 'png'],
  ];

  let totalBytes = 0;
  for (const [filePath, type] of checks) {
    const sz = verifyAsset(filePath, type);
    totalBytes += sz;
    console.log(`  [OK] ${path.relative(ROOT, filePath)} (${(sz / 1024).toFixed(1)} KB, valid ${type.toUpperCase()})`);
  }
  console.log(`\nAll ${checks.length} assets verified (${(totalBytes / (1024 * 1024)).toFixed(2)} MB total).`);
}

main().catch((err) => {
  console.error('Asset fetch/verification failed:', err);
  process.exit(1);
});
