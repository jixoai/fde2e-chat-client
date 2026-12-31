/**
 * WebGL2 GLSL ES 3.00 源码：矢量层玻璃合成 + squircle 蒙版。
 *
 * 玻璃公式参考 Liquid Composer（MIT，Copyright (c) 2026 Eddu，https://github.com/frontedu/liquid-composer）
 * 的 `src/engine/shaders/liquidGlass.frag.glsl` 与 `src/engine/glassContract.ts`：
 * - `glassHL` 高光带 / `GLYPH_HIGHLIGHTS` 参数表（上/下高光 + 深色边缘）；
 * - 折射 `dispUV = nIn · strength · (1 − sqrt(1 − u²)) · inner`（u = 1 − d/height）；
 * - 半透明 `A = alpha·v²(3−2v)`、`v = 1 − T·tY` 与 premultiply 合成；
 * - sRGB 工作空间（与 Icon Composer 一致），边缘用 SDF 解析抗锯齿。
 * Squircle 轮廓与连续圆角思路来自 Vitro（MIT，`ConcentricRing.swift`：1024 画布 corner radius 266.24）。
 */
export const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`

/** 单层玻璃/矢量合成：把 shape（带 SDF）叠到已累积画布上，输出不透明 RGB。 */
export const LAYER_SHADER = `#version 300 es
precision highp float;
precision highp int;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uAccum;
uniform sampler2D uShape;
uniform sampler2D uSdf;
uniform vec2 uSize;
uniform float uSdfRange; // decoded px range: (v-0.5)*2*uSdfRange
uniform float uGlassAmount;      // 0 = 普通覆盖, 1 = 玻璃层
uniform float uSpecular;         // 0..1
uniform float uShadow;           // 0..1
uniform float uTranslucency;     // 0..1
uniform float uBlur;             // 0..1
uniform float uRefraction;       // 0..1
uniform float uOpacity;          // 0..1
uniform float uShadowRadiusPx;
uniform float uShadowOffsetYPx;
uniform float uRefractionHeightPx;
uniform float uRefractionStrengthPx;
uniform float uBlurRadiusPx;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

// Icon Composer 27 高光表（Liquid Composer glassContract.ts GLYPH_HIGHLIGHTS，MIT）
// (height px, inset px, cos spread, bias amount, curvature, lightX, lightY, opacity, dark)
const float HL_HEIGHT[6] = float[6](4.0, 16.0, 4.0, 16.0, 4.0, 4.0);
const float HL_INSET[6]  = float[6](0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
const float HL_SPREAD[6] = float[6](0.0, 0.284, 0.0, 0.284, 0.0, 0.0);
const float HL_BIAS[6]   = float[6](0.5, 0.08, 0.5, 0.08, 0.2, 0.2);
const float HL_CURV[6]   = float[6](0.75, 1.0, 0.75, 1.0, 0.75, 0.75);
const vec2  HL_L[6]      = vec2[6](vec2(0.0, 1.0), vec2(0.0, 1.0), vec2(0.0, -1.0), vec2(0.0, -1.0), vec2(1.0, 0.0), vec2(-1.0, 0.0));
const float HL_OPACITY[6]= float[6](1.0, 1.0, 1.0, 1.0, 1.0, 1.0);
const float HL_DARK[6]   = float[6](0.0, 0.0, 0.0, 0.0, 1.0, 1.0);

// d in px (+ inside); returns highlight amount (0..1)
float glassHL(float d, vec2 nOut, float height, float inset, float spreadCos, float bias, float curvature, vec2 L, float opacity, float aa) {
  float x = d - inset;
  float band = clamp(x / aa + 0.5, 0.0, 1.0) * clamp((height - x) / aa + 0.5, 0.0, 1.0);
  float k = smoothstep(0.0, 1.0, (height - 1.0) * 0.5) * curvature;
  float prof = mix(1.0, 1.0 - clamp(x / height, 0.0, 1.0), k);
  float f = clamp((dot(L, nOut) - spreadCos) / max(1.0 - spreadCos, 1.0 / 1024.0), 0.0, 1.0) * prof;
  return band * f / max(1.0 + (1.0 - f) * bias, 1.0 / 1024.0) * opacity;
}

float sdfAt(vec2 uv) {
  return (texture(uSdf, uv).r - 0.5) * 2.0 * uSdfRange; // px, + inside
}

void main() {
  vec4 accumTex = texture(uAccum, vUv);
  vec3 accum = accumTex.rgb;
  float accumA = accumTex.a;
  vec4 shape = texture(uShape, vUv);
  float alpha = shape.a;
  float dpx = sdfAt(vUv);
  float px = 1.0 / uSize.x;
  vec2 g = vec2(sdfAt(vUv + vec2(px, 0.0)) - sdfAt(vUv - vec2(px, 0.0)),
                sdfAt(vUv + vec2(0.0, px)) - sdfAt(vUv - vec2(0.0, px)));
  vec2 grad = g * 0.5;
  float glen = length(grad);
  vec2 nOut = glen > 1e-5 ? -grad / glen : vec2(0.0, -1.0);
  float aa = 1.0;
  float cov = clamp(dpx / aa + 0.5, 0.0, 1.0);

  if (uGlassAmount <= 0.001) {
    // 普通覆盖（含已栅格化的渐变/描边）
    float a = alpha * uOpacity;
    vec3 c = mix(accum, shape.rgb, a);
    float outA = a + accumA * (1.0 - a);
    fragColor = vec4(c, outA);
    return;
  }

  // ---- 1) 阴影：把 SDF 向下偏移采样，形状外侧衰减 ----
  vec2 suv = vUv - vec2(0.0, -uShadowOffsetYPx / uSize.y);
  float dShadow = sdfAt(suv);
  float outside = 1.0 - clamp(dShadow / aa + 0.5, 0.0, 1.0);
  float shadowFall = 1.0 - smoothstep(0.0, uShadowRadiusPx, max(dShadow, 0.0));
  float shadowA = uShadow * 0.55 * outside * shadowFall;
  vec3 bg = accum * (1.0 - shadowA);

  // ---- 2) 折射 + 模糊：采样下方内容 ----
  vec2 disp = vec2(0.0);
  if (uRefraction > 0.001) {
    float u = 1.0 - clamp(dpx / uRefractionHeightPx, 0.0, 1.0);
    disp = (-nOut) * (uRefractionStrengthPx / uSize.x) * (1.0 - sqrt(max(1.0 - u * u, 0.0)));
  }
  if (uBlur > 0.001) {
    float r = uBlurRadiusPx * uBlur / uSize.x;
    vec3 blur = vec3(0.0);
    float wsum = 0.0;
    for (int i = -2; i <= 2; i++) {
      for (int j = -2; j <= 2; j++) {
        vec2 o = vec2(float(i), float(j)) * r / 2.0;
        float w = exp(-2.0 * (float(i * i + j * j)) / 6.0);
        blur += texture(uAccum, clamp(vUv + disp + o, 0.001, 0.999)).rgb * w;
        wsum += w;
      }
    }
    bg = mix(bg, blur / wsum, clamp(uBlur * 2.0, 0.0, 1.0));
  } else if (uRefraction > 0.001) {
    bg = texture(uAccum, clamp(vUv + disp, 0.001, 0.999)).rgb;
  }

  // ---- 3) 半透明 + 形状覆盖（Liquid Composer 公式，sRGB） ----
  float tY = clamp(vUv.y, 0.0, 1.0); // 0 = top, 1 = bottom
  float T = uTranslucency * 0.85;
  float v = clamp(1.0 - T * tY, 0.0, 1.0);
  float A = alpha * uOpacity * v * v * (3.0 - 2.0 * v);
  float aOut = A + (1.0 - A) * cov;
  vec3 c = (shape.rgb * A + bg * cov * (1.0 - A)) / max(aOut, 1e-4);

  // ---- 4) 高光 + 深色边缘（glassHL） ----
  if (uSpecular > 0.001) {
    float norm = max(abs(nOut.x) + abs(nOut.y), 1.0);
    float aaHL = 0.833 * norm;
    vec3 hlCol = vec3(1.0);
    // 深色边缘（下侧）：先乘性压暗
    for (int i = 4; i < 6; i++) {
      float amt = glassHL(dpx, nOut, HL_HEIGHT[i], HL_INSET[i], HL_SPREAD[i], HL_BIAS[i], HL_CURV[i], HL_L[i], HL_OPACITY[i], aaHL);
      vec3 dk = vec3(0.18, 0.2, 0.26);
      c = mix(c, dk, clamp(amt * uSpecular * 0.5, 0.0, 1.0));
    }
    // 高光（上/下边缘）
    for (int i = 0; i < 4; i++) {
      float amt = glassHL(dpx, nOut, HL_HEIGHT[i], HL_INSET[i], HL_SPREAD[i], HL_BIAS[i], HL_CURV[i], HL_L[i], HL_OPACITY[i], aaHL);
      c = mix(c, hlCol, clamp(amt * uSpecular * 0.9, 0.0, 1.0));
    }
  }

  // 合成到累积（premultiplied over）
  float outA = aOut + accumA * (1.0 - aOut);
  vec3 outC = c * aOut + bg * (1.0 - aOut);
  fragColor = vec4(clamp(outC, 0.0, 1.0), clamp(outA, 0.0, 1.0));
}
`

/** 最终 squircle 蒙版 + 图标板边缘高光/暗边（Vitro / Liquid Composer 观感）。 */
export const MASK_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uAccum;
uniform vec2 uSize;
uniform float uCornerRadius;
uniform float uExponent;

float sdSquircle(vec2 p, vec2 c, float half, float r, float n) {
  vec2 q = abs(p - c);
  float inner = half - r;
  vec2 u = max(q - vec2(inner), 0.0) / r;
  if (u.x == 0.0 || u.y == 0.0) {
    return max(q.x, q.y) - half;
  }
  float d = pow(pow(u.x, n) + pow(u.y, n), 1.0 / n) - 1.0;
  return d * r;
}

void main() {
  // 纹理 vUv.y=0 对应画布顶部 → 直接映射为画布像素（y 向下）
  vec2 p = vUv * uSize;
  float half = uSize.x * 0.5;
  float r = uCornerRadius * (uSize.x / 1024.0);
  float d = sdSquircle(p, vec2(half), half, r, uExponent); // negative inside
  float mask = clamp(0.5 - d, 0.0, 1.0); // 1px antialias
  vec3 c = texture(uAccum, vUv).rgb;

  // 图标板边缘：顶部内高光 + 底部暗边（连续圆角内缩 4..10px）
  float ys = p.y / uSize.y; // 0 top .. 1 bottom
  float edge = clamp(1.0 - abs(d + 9.0) / 7.0, 0.0, 1.0); // inner band around -9px
  float topLight = smoothstep(0.52, 0.02, ys);
  float bottomDark = smoothstep(0.55, 1.0, ys);
  c += vec3(0.32, 0.34, 0.38) * edge * topLight * 0.55;
  c *= 1.0 - edge * bottomDark * 0.16;
  // 顶部柔和穹顶高光（light from above）
  float dome = smoothstep(0.62, 0.0, length((p / uSize - vec2(0.5, 0.22)) * vec2(1.0, 1.35)));
  c += vec3(0.10) * dome * 0.5;
  // 底部轻微环境反光
  float bounce = smoothstep(0.78, 1.0, ys) * smoothstep(0.25, 0.9, 1.0 - abs(p.x / uSize.x - 0.5) * 2.0);
  c += vec3(0.06, 0.07, 0.09) * bounce;

  c = clamp(c, 0.0, 1.0);
  fragColor = vec4(c * mask, mask); // premultiplied for canvas compositing
}
`
