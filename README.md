# Coastal Haven — 3D Open-World Solo Exploration

A peaceful, visually realistic, solitary 3D coastal town, residential neighbourhood, and waterfront promenade web game built from scratch with **Vite**, **TypeScript**, and **Three.js**.

**Live Playable URL:** https://elsubry900.github.io/coastal-world-3d/

---

## Key Features

- **Peaceful Solitary Exploration:** Strictly zero NPCs, zero pedestrians, and zero traffic — explore a serene coastal world entirely at your own pace.
- **Connected 3-Zone Coastal Map:**
  1. **Residential Neighbourhood:** Quiet paved avenues (`Harborview Lane` & `Cypress Way`), 2-story coastal homes with pitched terracotta/slate tile roofs, recessed glass windows, upper balconies, covered front porches, driveways, picket fences, stone garden walls, hedges, and swaying coastal pine, cypress, and olive trees.
  2. **Town & Main Street:** Asphalt streets with lane markings and zebra crosswalks, raised curbed concrete sidewalks, multi-story town buildings and storefronts with fabric awnings, cornices, wrought-iron balconies, café patio umbrellas, and dark-bronze streetlamps.
  3. **Coastal Promenade, Pier & Sea View:** Gentle avenue slope leading onto a stone-and-hardwood waterfront boardwalk with seawall railings, walkable staircases down to a golden sandy shoreline, a wooden viewing pier over the surf, and an infinite animated Three.js `Water` ocean.
- **Physically Based Rendering & 60 FPS Mobile Optimization:**
  - `WebGLRenderer` with `ACESFilmicToneMapping`, `SRGBColorSpace`, and single-light `1024×1024` `PCFSoftShadowMap` (`±55m` player-tracking frustum).
  - Static world geometry merged by material via `mergeGeometries` and repeated props (streetlamps, benches, swaying coastal trees, boulders) rendered via `THREE.InstancedMesh` with `matrixAutoUpdate = false`, keeping draw calls well under `100`.
  - Mobile-default **Medium** preset (`Low` / `Medium` / `High` / `Ultra` selectable in Settings) with aggressive DPR caps (`0.85` / `1.15` / `1.4` / `1.75`), direct rendering bypassing `EffectComposer` on Low/Medium, single-pass Fresnel + normal-map ocean shader on Low/Medium, and throttled `256×256` `Water` + half-res `UnrealBloomPass` on High/Ultra.
  - Verified CC0 / MIT PBR textures (`asphalt`, `concrete`, `brick`, `plaster`, `wood`, `roof_tiles`, `sand`, `grass`, `waternormals.jpg`), 1K coastal HDRI IBL environment lighting, and `.glb` 3D character & patio props paired with procedural PBR fallbacks.
- **Rock-Solid Collisions (`Octree` + `Capsule`):**
  - Built strictly from simplified low-poly invisible colliders (`three/addons/math/Octree.js` and `Capsule.js`) for smooth ground, slope, curb, beach staircase, building, seawall, pier, and shoreline water-depth protection, with a zero-GC render loop.
- **3 Camera Views (Switchable in Settings):**
  - **1st Person:** Eye-level (`1.70m`) camera with smooth look-around and subtle natural walking head-bob.
  - **3rd Person:** Smooth over-the-shoulder follow camera with `Octree` raycast wall-collision prevention.
  - **360° View:** Free spherical orbit and pinch/wheel zoom camera centered on the player.
- **24-Hour Day/Night Cycle & Dynamic Real Weather:**
  - Continuous solar & lunar cycle with Three.js `Sky` atmospheric scattering, starry night sky, 3D moon with silver ocean reflections, automatic dusk/night instanced streetlamps (with a 3-`PointLight` dynamic proximity pool), and warm glowing building windows.
  - Smooth transitions across **Clear**, **Cloudy**, **Fog**, **Rain**, and **Thunderstorm** (wind-slanted GPU rain streaks, dynamic wet-road roughness reflections, branching 3D sky lightning bolts, and synthesized Web Audio API ocean waves, wind, rain patter, and thunder rumbles).
  - Supports **Dynamic Real Cycle**, **Manual Presets**, and **Live Local Weather** via the keyless Open-Meteo API.
- **Ultra-Clean Minimalist UI & Samsung Galaxy Z Fold 5 Optimization:**
  - Over 97% unobstructed viewport with strictly two HUD elements: a bottom-left glassmorphic **360° Virtual Analog Joystick** (proportional walk-to-sprint outer ring, no extra buttons) and a top-right gear Settings button.
  - Independent multi-touch `PointerEvent` (`pointerId`) isolation so your left thumb steers smoothly on the bottom-left joystick while your right thumb simultaneously rotates the camera, plus seamless `resize` / `visualViewport` adaptation when folding/unfolding between cover and inner displays.

---

## Local Development & Build

```bash
npm ci
npm run fetch-assets
npm run build
npm run preview
```