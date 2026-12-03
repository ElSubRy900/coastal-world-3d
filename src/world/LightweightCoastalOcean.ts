import * as THREE from 'three';

/**
 * Ultra-fast, zero-second-pass realistic coastal ocean shader for Low & Medium mobile presets.
 * Uses dual-octave animated normal mapping, Schlick Fresnel sky/horizon reflection,
 * dynamic sun/moon specular glitter path, and exponential atmospheric fog in 1 single draw call.
 */
export class LightweightCoastalOcean {
  public readonly mesh: THREE.Mesh;
  private readonly uniforms: {
    uTime: { value: number };
    uNormalMap: { value: THREE.Texture };
    uSunDirection: { value: THREE.Vector3 };
    uSunColor: { value: THREE.Color };
    uWaterColor: { value: THREE.Color };
    uSkyColor: { value: THREE.Color };
    uHorizonColor: { value: THREE.Color };
    uFogColor: { value: THREE.Color };
    uFogDensity: { value: number };
    uWaveStrength: { value: number };
  };

  constructor(waterNormals: THREE.Texture) {
    this.uniforms = {
      uTime: { value: 0 },
      uNormalMap: { value: waterNormals },
      uSunDirection: { value: new THREE.Vector3(0.4, 0.35, 0.85).normalize() },
      uSunColor: { value: new THREE.Color(0xffd79e) },
      uWaterColor: { value: new THREE.Color(0x094a68) },
      uSkyColor: { value: new THREE.Color(0x6da6d8) },
      uHorizonColor: { value: new THREE.Color(0xc5dced) },
      uFogColor: { value: new THREE.Color(0x8bbbe0) },
      uFogDensity: { value: 0.0011 },
      uWaveStrength: { value: 0.65 },
    };

    const material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: /* glsl */ `
        varying vec3 vWorldPos;
        void main() {
          vec4 worldPosition = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPosition.xyz;
          gl_Position = projectionMatrix * viewMatrix * worldPosition;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform sampler2D uNormalMap;
        uniform vec3 uSunDirection;
        uniform vec3 uSunColor;
        uniform vec3 uWaterColor;
        uniform vec3 uSkyColor;
        uniform vec3 uHorizonColor;
        uniform vec3 uFogColor;
        uniform float uFogDensity;
        uniform float uWaveStrength;

        varying vec3 vWorldPos;

        vec3 sampleWaterNormal(vec2 uv) {
          float t = uTime * 0.45;
          vec2 uv0 = uv * 0.014 + vec2(t * 0.032, t * 0.024);
          vec2 uv1 = uv * 0.031 + vec2(-t * 0.028, t * 0.041);
          vec2 uv2 = uv * 0.072 + vec2(t * 0.055, -t * 0.038);

          vec3 n0 = texture2D(uNormalMap, uv0).xzy * 2.0 - 1.0;
          vec3 n1 = texture2D(uNormalMap, uv1).xzy * 2.0 - 1.0;
          vec3 n2 = texture2D(uNormalMap, uv2).xzy * 2.0 - 1.0;

          vec3 n = n0 * 0.50 + n1 * 0.35 + n2 * 0.15;
          n.xz *= uWaveStrength;
          n.y = abs(n.y) + 1.35;
          return normalize(n);
        }

        void main() {
          vec3 toCam = cameraPosition - vWorldPos;
          float dist = length(toCam);
          vec3 viewDir = toCam / max(dist, 0.0001);

          // Attenuate high-frequency ripple aliasing at extreme horizon distances
          float distFade = clamp(1.0 - dist / 1400.0, 0.18, 1.0);
          vec3 normal = sampleWaterNormal(vWorldPos.xz);
          normal = normalize(mix(vec3(0.0, 1.0, 0.0), normal, distFade));

          // Schlick Fresnel reflection of sky & horizon gradient
          float NdotV = max(dot(normal, viewDir), 0.0);
          float fresnel = 0.04 + 0.96 * pow(1.0 - NdotV, 4.2);

          vec3 reflDir = reflect(-viewDir, normal);
          float skyGrad = clamp(pow(max(reflDir.y, 0.0), 0.55), 0.0, 1.0);
          vec3 skyRefl = mix(uHorizonColor, uSkyColor, skyGrad);

          // Subtle shallow turquoise scattering right near the beach shoreline (z < 95)
          float shallowMask = clamp(1.0 - (vWorldPos.z - 54.0) / 55.0, 0.0, 1.0);
          vec3 shallowTint = uWaterColor * vec3(1.15, 1.48, 1.35) + vec3(0.01, 0.04, 0.04);
          vec3 bodyColor = mix(uWaterColor, shallowTint, shallowMask * 0.65);

          // Diffuse sun illumination on wave slopes
          vec3 sunDir = normalize(uSunDirection);
          float NdotL = max(dot(normal, sunDir), 0.0);
          vec3 waterBase = bodyColor * (0.48 + 0.62 * NdotL);

          // Dual-lobe crisp specular sun/moon glitter path across waves
          vec3 halfVec = normalize(sunDir + viewDir);
          float NdotH = max(dot(normal, halfVec), 0.0);
          float specTight = pow(NdotH, 220.0) * 2.1;
          float specBroad = pow(NdotH, 28.0) * 0.24;
          vec3 specular = uSunColor * (specTight + specBroad) * (0.35 + 0.65 * fresnel);

          vec3 color = mix(waterBase, skyRefl, clamp(fresnel * 0.88, 0.06, 0.92)) + specular;

          // Match Three.js FogExp2 horizon mist seamlessly
          float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
          color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));

          gl_FragColor = vec4(color, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });

    const geo = new THREE.PlaneGeometry(4600, 4600, 1, 1);
    geo.rotateX(-Math.PI * 0.5);
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.position.set(0, 0.0, 2348.0);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
  }

  public update(
    dt: number,
    windStrength: number,
    sunDirection: THREE.Vector3,
    sunColor: THREE.Color,
    deepWaterColor: THREE.Color,
    skyColor: THREE.Color,
    horizonColor: THREE.Color,
    fogColor: THREE.Color,
    fogDensity: number
  ): void {
    this.uniforms.uTime.value += dt * (0.65 + windStrength * 0.9);
    this.uniforms.uWaveStrength.value = 0.52 + windStrength * 0.68;
    this.uniforms.uSunDirection.value.copy(sunDirection);
    this.uniforms.uSunColor.value.copy(sunColor);
    this.uniforms.uWaterColor.value.copy(deepWaterColor);
    this.uniforms.uSkyColor.value.copy(skyColor);
    this.uniforms.uHorizonColor.value.copy(horizonColor);
    this.uniforms.uFogColor.value.copy(fogColor);
    this.uniforms.uFogDensity.value = fogDensity;
  }
}
