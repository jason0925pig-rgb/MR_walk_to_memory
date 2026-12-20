import * as THREE from "three";
import { dyno, type GsplatModifier } from "@sparkjsdev/spark";
import type { SceneSidecar } from "./types";

const NO_BOX = new THREE.Vector4(2, 2, 2, 2);

const WIM_SHADER_GLOBALS = `
float wimHash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1) * 17.0;
  return fract(p.x * p.y * p.z);
}

float wimNoise(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float x00 = mix(wimHash(cell), wimHash(cell + vec3(1.0, 0.0, 0.0)), f.x);
  float x10 = mix(wimHash(cell + vec3(0.0, 1.0, 0.0)), wimHash(cell + vec3(1.0, 1.0, 0.0)), f.x);
  float x01 = mix(wimHash(cell + vec3(0.0, 0.0, 1.0)), wimHash(cell + vec3(1.0, 0.0, 1.0)), f.x);
  float x11 = mix(wimHash(cell + vec3(0.0, 1.0, 1.0)), wimHash(cell + vec3(1.0, 1.0, 1.0)), f.x);
  return mix(mix(x00, x10, f.y), mix(x01, x11, f.y), f.z);
}

float wimEdgeProfile(float a, float edge, float w, float nn) {
  float s = clamp((edge - 0.005 - w * 0.18 * (nn + 1.0) - a) / max(w, 1e-4), 0.0, 1.0);
  float g = s * s * (3.0 - 2.0 * s);
  return g * (2.0 - g);
}

bool wimEdgeScreen(
  vec3 pWim,
  mat3 edgeM,
  vec4 edgeProj,
  out float X,
  out float Y,
  out float pz
) {
  vec3 cam = edgeM * pWim;
  pz = cam.z;
  if (pz < 0.05) {
    X = 0.0;
    Y = 0.0;
    return false;
  }
  X = edgeProj.x * cam.x / pz + edgeProj.y;
  Y = edgeProj.z * cam.y / pz + edgeProj.w;
  return true;
}

float wimTouchFactor(vec3 p, vec3 c, float R, float amount, float feather, float t) {
  if (amount <= 0.001 || R <= 0.0) return 0.0;
  float d = length(p - c);
  float fw = max(R * feather, 1e-3);
  if (d > R + 1.5 * fw) return 0.0;
  float n = wimNoise(p * (2.5 / R) + vec3(0.0, t * 0.15, 0.0)) - 0.5;
  float k = 1.0 - smoothstep(R - fw, R + fw, d + n * fw * 1.6);
  return amount * k;
}
`;

export class MemoryEffectController {
  readonly time = dyno.dynoFloat(0, "uWimTime");
  readonly revealProgress = dyno.dynoFloat(1, "uWimReveal");
  readonly revealDepth = dyno.dynoVec2(new THREE.Vector2(0.4, 8.0), "uWimRevealDepth");
  readonly edgeEnabled = dyno.dynoFloat(0, "uWimEdgeEnabled");
  readonly edgeMix = dyno.dynoFloat(0, "uWimEdgeMix");
  readonly edgeM = dyno.dynoMat3(new THREE.Matrix3(), "uWimEdgeM");
  readonly edgeProj = dyno.dynoVec4(new THREE.Vector4(1, 0, 1, 0), "uWimEdgeProj");
  readonly edgeBox = dyno.dynoVec4(NO_BOX.clone(), "uWimEdgeBox");
  readonly windStrength = dyno.dynoFloat(0, "uWimWindStrength");
  readonly windGroundUpDepth = dyno.dynoVec3(new THREE.Vector3(1.5, -1.0, 3.0), "uWimWindGroundUpDepth");
  readonly windStillBox = dyno.dynoVec4(NO_BOX.clone(), "uWimStillBox");
  readonly windWaterBox = dyno.dynoVec4(NO_BOX.clone(), "uWimWaterBox");
  readonly windShimmer = dyno.dynoFloat(0.24, "uWimWindShimmer");
  readonly touchA = dyno.dynoVec4(new THREE.Vector4(0, 0, 0, 0), "uWimTouchA");
  readonly touchB = dyno.dynoVec4(new THREE.Vector4(0, 0, 0, 0), "uWimTouchB");
  readonly touchRadius = dyno.dynoFloat(0.26, "uWimTouchRadius");

  readonly modifier: GsplatModifier;

  constructor() {
    this.modifier = dyno.dynoBlock(
      { gsplat: dyno.Gsplat },
      { gsplat: dyno.Gsplat },
      ({ gsplat }) => {
        if (!gsplat) {
          throw new Error("Missing gsplat input in MemoryEffectController");
        }
        const effectNode = dyno.dyno({
          inTypes: {
            gsplat: dyno.Gsplat,
            uTime: "float",
            uReveal: "float",
            uRevealDepth: "vec2",
            uEdgeEnabled: "float",
            uEdgeMix: "float",
            uEdgeM: "mat3",
            uEdgeProj: "vec4",
            uEdgeBox: "vec4",
            uWindStrength: "float",
            uWindGroundUpDepth: "vec3",
            uWindStillBox: "vec4",
            uWindWaterBox: "vec4",
            uWindShimmer: "float",
            uTouchA: "vec4",
            uTouchB: "vec4",
            uTouchRadius: "float"
          },
          outTypes: { gsplat: dyno.Gsplat },
          inputs: {
            gsplat,
            uTime: this.time,
            uReveal: this.revealProgress,
            uRevealDepth: this.revealDepth,
            uEdgeEnabled: this.edgeEnabled,
            uEdgeMix: this.edgeMix,
            uEdgeM: this.edgeM,
            uEdgeProj: this.edgeProj,
            uEdgeBox: this.edgeBox,
            uWindStrength: this.windStrength,
            uWindGroundUpDepth: this.windGroundUpDepth,
            uWindStillBox: this.windStillBox,
            uWindWaterBox: this.windWaterBox,
            uWindShimmer: this.windShimmer,
            uTouchA: this.touchA,
            uTouchB: this.touchB,
            uTouchRadius: this.touchRadius
          },
          globals: () => [WIM_SHADER_GLOBALS],
          statements: ({ inputs, outputs }) => {
            const out = outputs.gsplat;
            if (!out) return [];
            const g = inputs.gsplat;
            return [
              `${out} = ${g};`,
              `vec3 pRub = ${g}.center;`,
              `vec3 pWim = vec3(pRub.x, -pRub.y, -pRub.z);`,
              `float alpha = ${g}.rgba.a;`,
              `vec3 rgb = ${g}.rgba.rgb;`,
              `vec3 scl = ${g}.scales;`,
              `vec3 pos = pRub;`,
              // 1. Spread Reveal (front-to-back particle formation)
              `if (${inputs.uReveal} < 0.999) {`,
              `  if (${inputs.uReveal} <= 0.001) {`,
              `    alpha = 0.0;`,
              `  } else {`,
              `    float nearD = ${inputs.uRevealDepth}.x;`,
              `    float farD = max(nearD + 0.25, ${inputs.uRevealDepth}.y);`,
              `    float pct = pow(clamp((-pRub.z - nearD) / (farD - nearD), 0.0, 1.0), 0.35);`,
              `    float reg = wimNoise(pRub * 1.3);`,
              `    float grain = wimHash(pRub * 73.19 + vec3(3.1, 7.2, 1.7));`,
              `    float win = 0.24;`,
              `    float arrival = clamp(pct * 0.68 + 0.055 * reg + 0.025 * grain, 0.0, 1.0 - win);`,
              `    float ph = clamp((${inputs.uReveal} - arrival) / win, 0.0, 1.0);`,
              `    if (ph <= 0.001) {`,
              `      alpha = 0.0;`,
              `    } else if (ph < 0.999) {`,
              `      float e = ph * ph * ph * (ph * (ph * 6.0 - 15.0) + 10.0);`,
              `      float grow = mix(0.12, 1.0, e);`,
              `      float aReveal = smoothstep(0.0, 0.55, ph);`,
              `      vec3 rDrift = vec3(wimHash(pRub * 47.31 + vec3(1.8, 8.3, 2.4)), wimHash(pRub * 59.73 + vec3(6.4, 2.1, 9.5)), grain) * 2.0 - 1.0;`,
              `      float rem = 1.0 - e;`,
              `      pos += (0.35 * rDrift + vec3(0.0, -0.25, -0.65)) * 0.045 * rem * rem;`,
              `      scl *= grow;`,
              `      alpha *= aReveal;`,
              `    }`,
              `  }`,
              `}`,
              // Compute original image projection once for Edge Breath & Wind
              `float imgX = 0.0; float imgY = 0.0; float imgZ = 0.0;`,
              `bool inEdge = (${inputs.uEdgeEnabled} > 0.5) && wimEdgeScreen(pWim, ${inputs.uEdgeM}, ${inputs.uEdgeProj}, imgX, imgY, imgZ);`,
              // 2. Edge Breath (MR frame -> soft breathing immersion portal)
              `if (inEdge && alpha > 0.001) {`,
              `  float mixv = clamp(${inputs.uEdgeMix}, 0.0, 1.0);`,
              `  float w = mix(0.048, 0.17, mixv);`,
              `  float wy = w * ${inputs.uEdgeProj}.z / max(${inputs.uEdgeProj}.x, 1e-3);`,
              `  float breath = 0.5 + 0.5 * sin(${inputs.uTime} * 1.0471975);`,
              `  float edge = 1.0 - 0.032 * breath * mixv;`,
              `  float ax = abs(imgX); float ay = abs(imgY);`,
              `  if (!(ax < edge - 0.01 - 1.37 * w && ay < edge - 0.01 - 1.37 * wy)) {`,
              `    float n1 = wimNoise(vec3(imgX * 1.7, imgY * 1.7, 0.05 * ${inputs.uTime}));`,
              `    float n2 = wimNoise(vec3(imgX * 4.3 + 3.7, imgY * 4.3 + 1.3, 0.09 * ${inputs.uTime} + 5.0));`,
              `    float nn = (0.7 * n1 + 0.3 * n2) * 2.0 - 1.0;`,
              `    float f = wimEdgeProfile(ax, edge, w, nn) * wimEdgeProfile(ay, edge, wy, nn);`,
              `    float bx = min(smoothstep(${inputs.uEdgeBox}.x - 0.08, ${inputs.uEdgeBox}.x, imgX), 1.0 - smoothstep(${inputs.uEdgeBox}.y, ${inputs.uEdgeBox}.y + 0.08, imgX));`,
              `    float by = min(smoothstep(${inputs.uEdgeBox}.z - 0.08, ${inputs.uEdgeBox}.z, imgY), 1.0 - smoothstep(${inputs.uEdgeBox}.w, ${inputs.uEdgeBox}.w + 0.08, imgY));`,
              `    f = max(f, bx * by * mixv);`,
              `    if (f < 0.999) {`,
              `      if (mixv > 0.001) rgb *= mix(1.0, f, mixv);`,
              `      alpha *= mix(f, sqrt(max(f, 0.0)), mixv);`,
              `    }`,
              `  }`,
              `}`,
              // 3. Wind & Water Shimmer (leaves/trees sway, people in stillBox stay locked)
              `if (inEdge && ${inputs.uWindStrength} > 0.001 && imgZ >= 0.3 && alpha > 0.001) {`,
              `  float h = ${inputs.uWindGroundUpDepth}.x + ${inputs.uWindGroundUpDepth}.y * pWim.y;`,
              `  float leafy = smoothstep(0.0, 0.07, rgb.g - 0.5 * (rgb.r + rgb.b));`,
              `  float wTree = smoothstep(1.2, 4.0, h) * mix(0.35, 1.0, leafy);`,
              `  float wBush = leafy * smoothstep(0.25, 1.0, h) * 0.8;`,
              `  float wGrass = leafy * (1.0 - smoothstep(0.3, 0.8, h)) * 0.3;`,
              `  float ww = max(max(wTree, wBush), wGrass);`,
              `  float sx = min(smoothstep(${inputs.uWindStillBox}.x - 0.06, ${inputs.uWindStillBox}.x, imgX), 1.0 - smoothstep(${inputs.uWindStillBox}.y, ${inputs.uWindStillBox}.y + 0.06, imgX));`,
              `  float sy = min(smoothstep(${inputs.uWindStillBox}.z - 0.06, ${inputs.uWindStillBox}.z, imgY), 1.0 - smoothstep(${inputs.uWindStillBox}.w, ${inputs.uWindStillBox}.w + 0.06, imgY));`,
              `  float sz = 1.0 - smoothstep(${inputs.uWindGroundUpDepth}.z - 1.0, ${inputs.uWindGroundUpDepth}.z + 1.0, imgZ);`,
              `  float still = sx * sy * sz;`,
              `  ww *= (1.0 - still);`,
              `  float wt = ${inputs.uTime};`,
              `  if (ww > 0.002) {`,
              `    float A = ${inputs.uWindStrength} * min(0.25, 0.012 + 0.0035 * imgZ) * ww;`,
              `    float phase = wimNoise(pRub * 0.6) * 6.2831853;`,
              `    float gust = 0.55 + 0.45 * wimNoise(vec3(wt * 0.23, 3.1, 7.7));`,
              `    float wave = wimNoise(vec3(pRub.x * 0.12 - wt * 0.72, pRub.z * 0.12 - wt * 0.36, 1.3));`,
              `    float sway = 0.5 * sin(wt * 1.7 + phase) + 0.25 * sin(wt * 2.9 + phase * 1.7) + 0.5 * (wimNoise(pRub * 0.9 + vec3(0.0, wt * 0.7, 0.0)) - 0.5);`,
              `    float flutter = 0.15 * leafy * sin(wt * 6.0 + wimHash(pRub * 37.0) * 6.2831853);`,
              `    float m = gust * (0.6 * sway + 0.8 * (wave - 0.35));`,
              `    pos += A * vec3(0.8 * m + flutter, 0.25 * sin(wt * 4.1 + phase * 3.0) * leafy, -0.4 * m);`,
              `  }`,
              `  if (${inputs.uWindShimmer} > 0.0 && ${inputs.uWindWaterBox}.x < 1.5) {`,
              `    float wx = min(smoothstep(${inputs.uWindWaterBox}.x - 0.05, ${inputs.uWindWaterBox}.x, imgX), 1.0 - smoothstep(${inputs.uWindWaterBox}.y, ${inputs.uWindWaterBox}.y + 0.05, imgX));`,
              `    float wy = min(smoothstep(${inputs.uWindWaterBox}.z - 0.03, ${inputs.uWindWaterBox}.z, imgY), 1.0 - smoothstep(${inputs.uWindWaterBox}.w, ${inputs.uWindWaterBox}.w + 0.03, imgY));`,
              `    float water = wx * wy * (1.0 - leafy) * (1.0 - smoothstep(0.15, 0.6, h)) * (1.0 - still);`,
              `    if (water > 0.01) {`,
              `      float shimmer = wimNoise(vec3(pRub.x * 2.5 + wt * 0.4, pRub.z * 4.0 - wt * 0.6, wt * 0.3));`,
              `      rgb *= 1.0 + ${inputs.uWindShimmer} * ${inputs.uWindStrength} * water * (shimmer - 0.5) * 2.0;`,
              `    }`,
              `  }`,
              `}`,
              // 4. Reach Dissolve (open hands disperse nearby splats like dust)
              `if ((${inputs.uTouchA}.w > 0.001 || ${inputs.uTouchB}.w > 0.001) && alpha > 0.001) {`,
              `  float ka = wimTouchFactor(pRub, ${inputs.uTouchA}.xyz, ${inputs.uTouchRadius}, ${inputs.uTouchA}.w, 0.55, ${inputs.uTime});`,
              `  float kb = wimTouchFactor(pRub, ${inputs.uTouchB}.xyz, ${inputs.uTouchRadius}, ${inputs.uTouchB}.w, 0.55, ${inputs.uTime});`,
              `  float k = clamp(max(ka, kb), 0.0, 1.0);`,
              `  if (k > 0.001) {`,
              `    vec3 handC = ka >= kb ? ${inputs.uTouchA}.xyz : ${inputs.uTouchB}.xyz;`,
              `    vec3 away = pRub - handC;`,
              `    float alen = length(away);`,
              `    away = alen > 1e-4 ? away / alen : vec3(0.0, 1.0, 0.0);`,
              `    vec3 jitter = vec3(wimHash(pRub * 41.3), wimHash(pRub * 53.7 + 2.1), wimHash(pRub * 67.9 + 5.3)) * 2.0 - 1.0;`,
              `    vec3 drift = normalize(away * 0.6 + vec3(0.0, 0.45, 0.0) + jitter * 0.35 + vec3(1e-4));`,
              `    float ease = k * k;`,
              `    pos += drift * (0.28 * ease * (0.6 + 0.4 * sin(${inputs.uTime} * 0.7 + wimHash(pRub * 13.1) * 6.2831853)));`,
              `    scl *= (1.0 - 0.45 * ease);`,
              `    float fade = 1.0 - k;`,
              `    alpha *= fade * sqrt(max(fade, 0.0));`,
              `  }`,
              `}`,
              `${out}.center = pos;`,
              `${out}.scales = scl;`,
              `${out}.rgba = vec4(max(rgb, vec3(0.0)), clamp(alpha, 0.0, 1.0));`
            ];
          }
        });
        return { gsplat: effectNode.outputs.gsplat };
      }
    );
  }

  applySidecar(sidecar: SceneSidecar | null, fallbackWaterBox?: [number, number, number, number]): void {
    if (!sidecar?.edgeFrame || sidecar.edgeFrame.length < 20) {
      this.edgeEnabled.value = 0;
      this.edgeBox.value.copy(NO_BOX);
      this.windStillBox.value.copy(NO_BOX);
      this.windWaterBox.value.copy(NO_BOX);
      return;
    }

    const ef = sidecar.edgeFrame;
    this.edgeEnabled.value = 1;
    // sidecar edgeFrame[0..8] is row-major M; Matrix3.set accepts row-major order.
    this.edgeM.value.set(
      ef[0], ef[1], ef[2],
      ef[3], ef[4], ef[5],
      ef[6], ef[7], ef[8]
    );
    this.edgeProj.value.set(ef[12], ef[13], ef[14], ef[15]);
    this.edgeBox.value.set(ef[16], ef[17], ef[18], ef[19]);

    const wind = sidecar.wind;
    if (wind) {
      this.windGroundUpDepth.value.set(wind.ground, wind.up, wind.stillDepth || 3.0);
      this.windStillBox.value.set(
        wind.stillBox[0],
        wind.stillBox[1],
        wind.stillBox[2],
        wind.stillBox[3]
      );
      const wb = wind.waterBox ?? fallbackWaterBox;
      if (wb && wb.length === 4) {
        this.windWaterBox.value.set(wb[0], wb[1], wb[2], wb[3]);
      } else {
        this.windWaterBox.value.copy(NO_BOX);
      }
    } else {
      this.windStillBox.value.copy(NO_BOX);
      this.windWaterBox.value.copy(NO_BOX);
    }
  }
}
