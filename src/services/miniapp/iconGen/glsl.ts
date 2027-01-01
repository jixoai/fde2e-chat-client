/**
 * WebGL2 GLSL ES 3.00 源码：矢量层玻璃合成 + squircle 蒙版。
 *
 * 玻璃公式与高光表参考 Liquid Composer（MIT，Copyright (c) 2026 Eddu，https://github.com/frontedu/liquid-composer）
 * 的 `src/engine/shaders/liquidGlass.frag.glsl` 与 `src/engine/glassContract.ts`：
 * - `glassHL` 高光带 / `GLYPH_HIGHLIGHTS` 参数表（上/下高光 + 侧边深色边缘；bias 按 1/bias-2 编码）；
 * - 折射 `dispUV = nIn · strength · (1 − sqrt(1 − u²)) · inner`（u = 1 − d/height）；
 * - 半透明 `A = alpha·v²(3−2v)`、`v = 1 − T·tY`（tY 为层内容框内垂直位置）与 premultiply 合成；
 * - 图标板「chiclet」边缘高光：距离 10/40px 两档 × 角度衰减（顶亮/底弱亮/左右暗边），`level = t / (1 + (1−t)(1/bias−2))`。
 * Squircle 轮廓与连续圆角思路来自 Vitro（MIT，`ConcentricRing.swift`：1024 画布 corner radius 266.24）。
 * sRGB 工作空间（与 Icon Composer 一致），边缘用精确 SDF 解析抗锯齿。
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

/** 单层玻璃/矢量合成：把 shape（带精确 SDF）叠到已累积画布上，输出 premultiplied RGBA。 */
export const LAYER_SHADER = `#version 300 es
precision highp float;
precision highp int;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uAccum;
uniform sampler2D uShape;
uniform sampler2D uSdf;      // R16F：signed distance（1024 画布像素单位；+ 在形状内）
uniform vec2 uSize;          // 渲染尺寸 px
uniform float uSdfScale;     // 画布像素 → 渲染像素（size / 1024）
uniform float uSdfTexel;     // 每个 SDF 纹素的 uv 步长（1 / grid）
uniform float uGlassAmount;  // 0 = 普通覆盖, 1 = 玻璃层
uniform float uSpecular;     // 0..1
uniform float uShadow;       // 0..1
uniform float uTranslucency; // 0..1
uniform float uBlur;         // 0..1
uniform float uRefraction;   // 0..1
uniform float uOpacity;      // 0..1
uniform vec4 uFrame;         // 内容包围框 (x0, y0, w, h)（uv，y 向下）
uniform float uShadowRadiusPx;
uniform float uShadowOffsetYPx;
uniform float uRefractionHeightPx;
uniform float uRefractionStrengthPx;
uniform float uBlurRadiusPx;
uniform vec3 uTint;          // 玻璃着色（可选）
uniform float uTintAmount;   // 0..1

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
const vec2 LIGHT = vec2(-0.22, -0.975); // 指向光源（y 向下坐标系：上方略偏左）

// Icon Composer 27 高光表（Liquid Composer glassContract.ts GLYPH_HIGHLIGHTS，MIT）
// 距离 px（1024 画布）、inset px、cos(spread)、bias 编码（1/bias - 2）、curvature、方向、深色标记
const float HL_HEIGHT[6] = float[6](4.0, 16.0, 4.0, 16.0, 4.0, 4.0);
const float HL_INSET[6]  = float[6](0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
const float HL_SPREAD[6] = float[6](0.0, 0.5, 0.0, 0.5, 0.0, 0.0);
const float HL_BIAS[6]   = float[6](0.0, 10.5, 0.0, 10.5, 3.0, 3.0);
const float HL_CURV[6]   = float[6](0.75, 1.0, 0.75, 1.0, 0.75, 0.75);
const vec2  HL_L[6]      = vec2[6](vec2(0.0, -1.0), vec2(0.0, -1.0), vec2(0.0, 1.0), vec2(0.0, 1.0), vec2(1.0, 0.0), vec2(-1.0, 0.0));
const float HL_OPACITY[6]= float[6](1.0, 1.0, 1.0, 1.0, 1.0, 1.0);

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
  return texture(uSdf, clamp(uv, vec2(0.0), vec2(1.0))).r * uSdfScale;
}

void main() {
  vec4 accum = texture(uAccum, vUv);
  float accumA = accum.a;
  vec4 shape = texture(uShape, vUv);
  vec3 shapeCol = shape.rgb;
  float shapeA = shape.a;

  if (uGlassAmount <= 0.001) {
    // 普通覆盖（含已栅格化的背景/渐变/描边）：premultiplied over
    float a = shapeA * uOpacity;
    vec3 outPrem = shapeCol * a + accum.rgb * (1.0 - a);
    float outA = a + accumA * (1.0 - a);
    fragColor = vec4(clamp(outPrem, 0.0, 1.0), clamp(outA, 0.0, 1.0));
    return;
  }

  vec2 px = vec2(1.0 / uSize.x, 1.0 / uSize.y);
  float d0 = sdfAt(vUv);
  // 精确 SDF 的梯度（跨 1 个 SDF 纹素做中心差分）
  float texelPx = max(uSdfTexel * uSize.x, 1e-4);
  vec2 grad = vec2(
    sdfAt(vUv + vec2(uSdfTexel, 0.0)) - sdfAt(vUv - vec2(uSdfTexel, 0.0)),
    sdfAt(vUv + vec2(0.0, uSdfTexel)) - sdfAt(vUv - vec2(0.0, uSdfTexel))
  ) / (2.0 * texelPx);
  float glen = length(grad);
  vec2 nOut = glen > 1e-4 ? -grad / glen : vec2(0.0, -1.0);
  float aa = max(1.0, texelPx);
  float cov = clamp(d0 / aa + 0.5, 0.0, 1.0);
  float alpha = shapeA;

  // 累积缓冲（premultiplied）→ straight 背景色（未压暗的玻璃下方原始内容）
  vec3 bgRaw = accum.rgb / max(accumA, 1e-4);

  // ---- 1) 玻璃层投影：把轮廓下移后取形状外侧，落在 bg 上只压暗外侧（不压形状内部）----
  float shadowOff = uShadowOffsetYPx * px.y;
  float dSh = sdfAt(vUv - vec2(0.0, shadowOff));
  float shadowMask = clamp(1.0 + dSh / max(uShadowRadiusPx, 1e-3), 0.0, 1.0);
  shadowMask *= clamp(1.0 - dSh / max(aa * 1.5, 1.0), 0.0, 1.0);
  float shadowA = clamp(uShadow * 0.7 * shadowMask, 0.0, 1.0);
  float keepBg = 1.0 - shadowA;
  vec3 bg = bgRaw * keepBg;

  // ---- 2) 折射 + 磨砂：采样玻璃层下方的已绘制内容 ----
  if (uRefraction > 0.001 || uBlur > 0.001) {
    vec2 disp = vec2(0.0);
    if (uRefraction > 0.001) {
      float h = max(uRefractionHeightPx, 1e-3);
      float u = 1.0 - clamp(d0 / h, 0.0, 1.0);
      float inner = clamp((h - d0) / max(aa, 1e-3) + 0.5, 0.0, 1.0);
      disp = (-nOut) * (uRefractionStrengthPx / uSize.x) * (1.0 - sqrt(max(1.0 - u * u, 0.0))) * inner;
    }
    vec2 baseUv = clamp(vUv + disp, vec2(0.001), vec2(0.999));
    // 色散（Dispersion）：折射边缘 R/G/B 分通道错位（Liquid Composer aberration 观感）
    float dispAmt = length(disp) * 0.9;
    vec2 dispDir = dispAmt > 1e-6 ? normalize(disp) : vec2(0.0);
    vec3 sampledBg;
    if (uBlur > 0.001) {
      float r = (uBlurRadiusPx * uBlur) / uSize.x;
      vec3 acc = vec3(0.0);
      float wsum = 0.0;
      for (int i = -2; i <= 2; i++) {
        for (int j = -2; j <= 2; j++) {
          vec2 off = vec2(float(i), float(j)) * r * 0.5;
          float w = exp(-2.0 * float(i * i + j * j) / 6.0);
          vec4 s = texture(uAccum, clamp(baseUv + off, vec2(0.001), vec2(0.999)));
          acc += (s.rgb / max(s.a, 1e-4)) * w;
          wsum += w;
        }
      }
      sampledBg = (acc / wsum) * keepBg;
    } else {
      vec4 sG = texture(uAccum, baseUv);
      vec4 sR = texture(uAccum, clamp(baseUv + dispDir * dispAmt * 0.35, vec2(0.001), vec2(0.999)));
      vec4 sB = texture(uAccum, clamp(baseUv - dispDir * dispAmt * 0.35, vec2(0.001), vec2(0.999)));
      vec3 cr = (sR.rgb / max(sR.a, 1e-4));
      vec3 cg = (sG.rgb / max(sG.a, 1e-4));
      vec3 cb = (sB.rgb / max(sB.a, 1e-4));
      sampledBg = vec3(cr.r, cg.g, cb.b) * keepBg;
    }
    bg = sampledBg;
  }

  // ---- 3) 半透明 + 形状覆盖（内容框顶部 → 底部渐隐，Liquid Composer 公式）----
  // 玻璃层自身着色按「形状覆盖 cov」铺底：完全透明玻璃（fill 不填/高 translucency）也保留玻璃体积与背光，
  // 再做内容层半透明叠加（Liquid Composer 的 A = alpha·v²(3−2v)）。
  float tY = clamp((vUv.y - uFrame.y) / max(uFrame.w, 1e-4), 0.0, 1.0);
  float T = uTranslucency * 0.85;
  float vv = clamp(1.0 - T * tY, 0.0, 1.0);
  float A = alpha * uOpacity * vv * vv * (3.0 - 2.0 * vv);
  float aOut = A + (1.0 - A) * cov;
  vec3 c = (shapeCol * A + bg * cov * (1.0 - A)) / max(aOut, 1e-4);

  // ---- 4) 玻璃倒角：内缘高光、暗侧内阴影、顶部柔光、Icon Composer 细边高光 ----
  if (uSpecular > 0.001 && cov > 0.001) {
    float dl = dot(nOut, LIGHT);
    float scale = uSize.x / 1024.0;
    float rimW = max(1.0, 0.013 * uSize.x);
    float rimBand = smoothstep(0.0, max(1.0, aa), d0) * (1.0 - smoothstep(rimW * 0.35, rimW, d0));
    float topLit = smoothstep(-0.2, 0.85, dl);
    vec3 bgTint = clamp(mix(vec3(dot(bg, LUMA)), bg, 1.9) * 1.06 + 0.14, 0.0, 1.0);
    vec3 rimCol = mix(vec3(1.0), bgTint, 0.32);
    rimCol = mix(rimCol, uTint, uTintAmount * 0.7);
    c += rimCol * rimBand * mix(0.30, 1.0, topLit) * uSpecular;

    // 玻璃厚度内阴影（暗侧/底侧，宽而柔）
    float thickW = max(2.0, 0.055 * uSize.x);
    float inBand = smoothstep(0.0, max(2.0, aa), d0) * (1.0 - smoothstep(thickW * 0.4, thickW, d0));
    float shSide = smoothstep(0.25, -0.75, dl);
    c *= 1.0 - 0.42 * inBand * shSide * uSpecular;

    // 顶部柔和穹顶高光 + 左上斜向镜面反光带（玻璃板体积感）
    vec2 center = uFrame.xy + uFrame.zw * 0.5;
    float halfW = max(uFrame.z, uFrame.w) * 0.5;
    vec2 litP = center + vec2(LIGHT.x * halfW * 0.7, LIGHT.y * halfW * 0.8);
    float domeDist = length((vUv - litP) / max(halfW, 1e-4));
    float dome = clamp(1.0 - domeDist * 0.58, 0.0, 1.0);
    dome = dome * dome * (3.0 - 2.0 * dome);
    c += vec3(1.0) * dome * 0.22 * uSpecular * cov;
    vec2 q = (vUv - uFrame.xy) / max(uFrame.zw, vec2(1e-4));
    float streak = smoothstep(0.42, 0.0, abs(q.y - q.x * 0.42 - 0.16)) * smoothstep(0.95, 0.55, q.x);
    c += vec3(1.0) * streak * 0.14 * uSpecular * cov;

    // Icon Composer 细边高光 + 侧边深色边缘（宽度随图标尺寸等比缩放）
    float norm = max(abs(nOut.x) + abs(nOut.y), 1.0);
    float aaHL = 0.833 * norm;
    for (int i = 4; i < 6; i++) {
      float hgt = HL_HEIGHT[i] * scale;
      float amt = glassHL(d0, nOut, hgt, HL_INSET[i] * scale, HL_SPREAD[i], HL_BIAS[i], HL_CURV[i], HL_L[i], HL_OPACITY[i], aaHL);
      c = mix(c, vec3(0.14, 0.16, 0.21), clamp(amt * uSpecular * 0.5, 0.0, 1.0));
    }
    for (int i = 0; i < 4; i++) {
      float hgt = HL_HEIGHT[i] * scale;
      float amt = glassHL(d0, nOut, hgt, HL_INSET[i] * scale, HL_SPREAD[i], HL_BIAS[i], HL_CURV[i], HL_L[i], HL_OPACITY[i], aaHL);
      c = mix(c, vec3(1.0), clamp(amt * uSpecular * 0.85, 0.0, 1.0));
    }
  }

  // ---- 5) 合成回累积缓冲（premultiplied）+ 投影暗化背景 ----
  float outA = aOut + accumA * (1.0 - aOut);
  vec3 outPrem = c * aOut + accum.rgb * keepBg * (1.0 - aOut);
  fragColor = vec4(clamp(outPrem, 0.0, 1.0), clamp(outA, 0.0, 1.0));
}
`

/** 最终 squircle 蒙版（连续圆角 SDF 纹理）+ 图标板边缘「chiclet」高光（Liquid Composer CHICLET_HIGHLIGHTS 观感）。 */
export const MASK_SHADER = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uAccum;
uniform sampler2D uSdf;      // R16F：连续圆角 signed distance（1024 画布像素单位，+ 在形状内）
uniform vec2 uSize;
uniform float uSdfScale;     // 画布像素 → 渲染像素（size / 1024）

// Liquid Composer 的 edge band 亮度：t = 1 - dist/h，level = t / (1 + (1-t)(1/bias - 2))
float bandLevel(float distPx, float h, float bias) {
  float t = clamp(1.0 - distPx / max(h, 1e-3), 0.0, 1.0);
  float amt = 1.0 / bias - 2.0;
  return t / (1.0 + (1.0 - t) * amt);
}

float angleFalloff(float cosAngle, float spreadDeg) {
  float cs = cos(radians(spreadDeg));
  return clamp((cosAngle - cs) / max(1.0 - cs, 1e-4), 0.0, 1.0);
}

void main() {
  // 纹理 vUv.y=0 对应画布顶部 → 直接映射为画布像素（y 向下）
  vec2 p = vUv * uSize;
  float halfSize = uSize.x * 0.5;
  float scale = uSize.x / 1024.0;
  float d = texture(uSdf, clamp(vUv, vec2(0.0), vec2(1.0))).r * scale; // px，+ 在形状内
  float aa = max(1.0, scale);
  float mask = clamp(0.5 + d / aa, 0.0, 1.0);

  vec4 accum = texture(uAccum, vUv);
  float accA = accum.a;
  vec3 straight = accum.rgb / max(accA, 1e-4);

  // ---- 图标板边缘高光（chiclet bands）----
  float edgeDist = d; // px inside from squircle edge
  if (edgeDist >= 0.0 && edgeDist < 60.0 * scale) {
    float h10 = 10.0 * scale;
    float h40 = 40.0 * scale;
    float l10 = bandLevel(edgeDist, h10, 0.5);
    float l40 = bandLevel(edgeDist, h40, 0.08);
    vec2 rel = p - vec2(halfSize);
    float rl = length(rel);
    vec2 dir = rl > 1e-4 ? rel / rl : vec2(0.0, -1.0);
    float topDot = -dir.y;
    float botDot = dir.y;
    float lightTop = 0.26 * l10 * angleFalloff(topDot, 120.0) + 0.78 * l40 * angleFalloff(topDot, 90.0);
    float lightBot = 0.24 * l10 * angleFalloff(botDot, 120.0) + 0.34 * l40 * angleFalloff(botDot, 90.0);
    float darkSide = 0.26 * l10 * (angleFalloff(-dir.x, 60.0) + angleFalloff(dir.x, 60.0));
    straight += vec3(1.0) * (lightTop + lightBot);
    straight -= vec3(1.0) * darkSide;
  }
  // 图标板左上镜面斜向反光（板面体积）
  {
    float insideMask = clamp(0.5 + d / max(1.0, aa), 0.0, 1.0);
    vec2 q = p / uSize;
    float streak = smoothstep(0.32, 0.0, abs(q.y - q.x * 0.36 - 0.1)) * smoothstep(0.9, 0.45, q.x) * smoothstep(0.0, 0.25, q.y + 0.2);
    straight += vec3(1.0) * streak * 0.12 * insideMask;
    // 底部内暗角（玻璃厚度）
    float bottomDark = smoothstep(0.66, 1.0, q.y) * insideMask;
    straight *= 1.0 - bottomDark * 0.12;
  }

  straight = clamp(straight, 0.0, 1.0);
  float outA = mask * accA;
  fragColor = vec4(straight * outA, outA); // premultiplied for canvas compositing
}
`
