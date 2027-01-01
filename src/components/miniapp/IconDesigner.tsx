/**
 * 图标设计器弹层：液态玻璃图标预览 + 背景渐变/主体（kubai 搜索/自定义 path/SVG）/
 * 玻璃参数滑杆 + 保存（`updateMiniAppIcon` 生成 PNG 缓存写库）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Modal } from '../base/Modal.js'
import { Button } from '../base/Button.js'
import { useTranslate } from '../../i18n/index.js'
import {
  extractSvgPaths,
  validateMiniAppIcon,
  validatePathData,
  isValidKubaiName,
} from '../../services/miniapp/iconGen/validate.js'
import {
  iconSpecHash,
  isWebGl2Available,
  ICON_CACHE_PNG_SIZE,
  ICON_THUMB_SIZE,
  renderIconToPng,
} from '../../services/miniapp/iconGen/glrender.js'
import {
  loadKubaiLayers,
  loadKubaiPath,
  searchKubaiIcons,
  type KubaiIconMeta,
  type KubaiLayerSpec,
} from '../../services/miniapp/iconGen/kubai.js'
import type { IconGlass, IconLayer, MiniAppIcon } from '../../services/miniapp/iconGen/types.js'
import { updateMiniAppIcon, type MiniAppRecord } from '../../services/miniapp/storage.js'
import { syncInstanceRecord } from '../../services/miniapp/host.js'
import styles from './IconDesigner.module.css'

type BodyMode = 'kubai' | 'kubai-layers' | 'path' | 'svg'

/** 两色混合（只处理 #rrggbb；其余原样回退），用于从 bgFrom/bgTo 派生 Paper mesh 的 5 色色场 */
const mixHex = (a: string, b: string, t: number): string => {
  const parse = (hex: string): [number, number, number] | null => {
    const m = /^#([0-9a-f]{6})$/i.exec(hex.trim())
    if (!m) {
      return null
    }
    const v = parseInt(m[1] as string, 16)
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
  }
  const ca = parse(a)
  const cb = parse(b)
  if (!ca || !cb) {
    return a
  }
  const ch = (i: number) => Math.round((ca[i] as number) + ((cb[i] as number) - (ca[i] as number)) * t)
  return `#${[0, 1, 2].map((i) => ch(i).toString(16).padStart(2, '0')).join('').toUpperCase()}`
}

const BG_PALETTE: [string, string][] = [
  ['#7F1D1D', '#F59E0B'],
  ['#064E3B', '#34D399'],
  ['#3730A3', '#8B5CF6'],
  ['#831843', '#FB7185'],
  ['#075985', '#38BDF8'],
  ['#9A3412', '#FBBF24'],
  ['#1E293B', '#64748B'],
  ['#4C1D95', '#EC4899'],
]

const BODY_COLORS = ['#FFFFFF', '#FFF7E6', '#FEF3C7', '#ECFDF5', '#F0F9FF', '#1E293B', '#F472B6', '#FBBF24']

const GLASS_DEFAULTS: Required<Pick<IconGlass, 'specular' | 'shadow' | 'translucency' | 'blur' | 'refraction'>> = {
  specular: 1,
  shadow: 0.34,
  translucency: 0.55,
  blur: 0.3,
  refraction: 0.38,
}

const bodyLayerFrom = (base: IconLayer | undefined): IconLayer | undefined => {
  if (base && (base.kind === 'path' || base.kind === 'svg')) {
    return base
  }
  return undefined
}

export const IconDesigner = ({
  record,
  onClose,
  onSaved,
}: {
  record: MiniAppRecord
  onClose: () => void
  onSaved?: (record: MiniAppRecord) => void
}) => {
  const t = useTranslate()
  const initial = record.icon
  const initialBg = useMemo(() => {
    const bg = initial?.layers.find((layer) => layer.kind === 'background')
    if (bg && bg.fill && typeof bg.fill === 'object') {
      return { from: bg.fill.from, to: bg.fill.to, angle: bg.fill.angle ?? 135 }
    }
    if (bg && typeof bg.fill === 'string') {
      return { from: bg.fill, to: bg.fill, angle: 135 }
    }
    return { from: BG_PALETTE[0]?.[0] ?? '#6366F1', to: BG_PALETTE[0]?.[1] ?? '#A855F7', angle: 135 }
  }, [initial])
  const initialBody = bodyLayerFrom(initial?.layers.find((layer) => layer.kind !== 'background'))
  const [bgFrom, setBgFrom] = useState(initialBg.from)
  const [bgTo, setBgTo] = useState(initialBg.to)
  const [bgAngle, setBgAngle] = useState(initialBg.angle)
  const [bodyMode, setBodyMode] = useState<BodyMode>('kubai-layers')
  const [bodyColor, setBodyColor] = useState(
    initialBody?.stroke ?? (typeof initialBody?.fill === 'string' ? initialBody.fill : '#FFFFFF')
  )
  const [kubaiQuery, setKubaiQuery] = useState('')
  const [kubaiResults, setKubaiResults] = useState<KubaiIconMeta[]>([])
  const [kubaiLoading, setKubaiLoading] = useState(false)
  const [kubaiName, setKubaiName] = useState('')
  const [kubaiPath, setKubaiPath] = useState<{ d: string; viewBox: string } | null>(() => {
    if (!initialBody?.d) {
      return null
    }
    return { d: initialBody.d, viewBox: initialBody.viewBox ?? '0 0 24 24' }
  })
  const [kubaiLayers, setKubaiLayers] = useState<{ layers: KubaiLayerSpec[]; viewBox: string } | null>(null)
  const [pathD, setPathD] = useState(initialBody?.d ?? '')
  const [pathViewBox, setPathViewBox] = useState(initialBody?.viewBox ?? '0 0 24 24')
  const [svgText, setSvgText] = useState('')
  const [glass, setGlass] = useState({ ...GLASS_DEFAULTS, ...(initialBody?.glass ?? {}) })
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewHash, setPreviewHash] = useState<string | null>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const webglAvailable = useMemo(() => isWebGl2Available(), [])

  // kubai 搜索（防抖）
  useEffect(() => {
    if (bodyMode !== 'kubai' && bodyMode !== 'kubai-layers') {
      return
    }
    let live = true
    setKubaiLoading(true)
    const timer = setTimeout(() => {
      void searchKubaiIcons(kubaiQuery, 18)
        .then((items) => {
          if (live) {
            setKubaiResults(items)
          }
        })
        .catch(() => {
          if (live) {
            setKubaiResults([])
          }
        })
        .finally(() => {
          if (live) {
            setKubaiLoading(false)
          }
        })
    }, 120)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [bodyMode, kubaiQuery])

  // 选择 kubai 图标 → 加载路径
  const pickKubai = useCallback(
    async (name: string) => {
      if (!isValidKubaiName(name)) {
        return
      }
      setKubaiName(name)
      setError(null)
      try {
        const loaded = await loadKubaiPath(name)
        if (!loaded) {
          setError(t('miniAppIconDesignerKubaiMissing', { name }))
          return
        }
        setKubaiPath(loaded)
        const layersLoaded = await loadKubaiLayers(name).catch(() => null)
        setKubaiLayers(layersLoaded)
      } catch {
        setError(t('miniAppIconDesignerKubaiMissing', { name }))
      }
    },
    [t]
  )

  // 自定义 path / SVG 文本 → 主体路径；解析失败显式记录错误（不得静默保存纯渐变）
  const bodyResolution = useMemo<{
    body: { d: string; viewBox: string } | null
    error: string | null
  }>(() => {
    if (bodyMode === 'kubai') {
      return { body: kubaiPath, error: null }
    }
    if (bodyMode === 'kubai-layers') {
      // 分层玻璃：底层（back）+ 前景层由 draftIcon 特殊组装（见下），body 仅取首层 path 作占位
      const first = kubaiLayers?.layers[0]
      return { body: first ? { d: first.d, viewBox: kubaiLayers?.viewBox ?? '0 0 16 16' } : null, error: null }
    }
    if (bodyMode === 'svg') {
      if (!svgText.trim()) {
        return { body: null, error: null }
      }
      const parsed = extractSvgPaths(svgText)
      if (!parsed.ok) {
        return { body: null, error: t('miniAppIconDesignerSvgInvalid', { message: parsed.message }) }
      }
      return { body: { d: parsed.value.d, viewBox: parsed.value.viewBox ?? pathViewBox }, error: null }
    }
    if (!pathD.trim()) {
      return { body: null, error: null }
    }
    const checked = validatePathData(pathD)
    if (!checked.ok) {
      return { body: null, error: t('miniAppIconDesignerPathInvalid', { message: checked.message }) }
    }
    return { body: { d: checked.value, viewBox: pathViewBox.trim() || '0 0 24 24' }, error: null }
  }, [bodyMode, kubaiPath, kubaiLayers, svgText, pathD, pathViewBox, t])
  const effectiveBody = bodyResolution.body
  const bodyError = bodyResolution.error

  const draftIcon: MiniAppIcon = useMemo(() => {
    const layers: IconLayer[] = [
      {
        id: 'bg',
        kind: 'background',
        fill: {
          from: bgFrom,
          to: bgTo,
          angle: bgAngle,
          // Paper Shaders mesh 渐变背景（5 色流动色场，确定性静态帧；from/to 为降级兜底）
          mesh: [bgFrom, bgTo, mixHex(bgFrom, '#FFFFFF', 0.45), mixHex(bgFrom, '#000000', 0.28), mixHex(bgTo, '#000000', 0.22)],
          meshDistortion: 0.55,
          meshSwirl: 0.32,
          meshGrainMixer: 0.1,
          meshGrainOverlay: 0.04,
          meshFrame: 1200,
        },
      },
    ]
    if (bodyMode === 'kubai-layers' && kubaiLayers && kubaiLayers.layers.length > 0) {
      // 分层玻璃（duotone 参考素材）：底层半透明玻璃板 + 前景层玻璃（每层独立材质）
      for (const layer of kubaiLayers.layers) {
        const stroke = layer.mode === 'stroke'
        const back = layer.back === true
        layers.push({
          id: `layer-${layer.id}`,
          kind: 'path',
          d: layer.d,
          viewBox: kubaiLayers.viewBox,
          ...(stroke ? { stroke: bodyColor, strokeWidth: layer.strokeWidth ?? 1.25 } : { fill: bodyColor }),
          opacity: back ? 0.42 : 0.97,
          glass: back
            ? { specular: 1, shadow: 0.46, translucency: 0.72, blur: 0.42, refraction: 0.55 }
            : {
                specular: glass.specular,
                shadow: glass.shadow,
                translucency: 0.12,
                blur: 0.1,
                refraction: 0.22,
              },
        })
      }
    } else if (effectiveBody) {
      layers.push({
        id: 'glyph',
        kind: 'path',
        d: effectiveBody.d,
        viewBox: effectiveBody.viewBox,
        stroke: bodyColor,
        strokeWidth: 2,
        opacity: 0.95,
        glass: {
          specular: glass.specular,
          shadow: glass.shadow,
          translucency: glass.translucency,
          blur: glass.blur,
          refraction: glass.refraction,
        },
      })
    }
    return { generator: 'vitro-web', version: 1, appearance: 'default', layers }
  }, [bgFrom, bgTo, bgAngle, effectiveBody, bodyColor, glass, bodyMode, kubaiLayers])

  const draftHash = useMemo(() => iconSpecHash(draftIcon), [draftIcon])
  const draftValid = useMemo(() => validateMiniAppIcon(draftIcon), [draftIcon])

  // 预览渲染（异步 → 画到 canvas；同时保留 dataURL 用于探针）
  useEffect(() => {
    let live = true
    if (bodyError) {
      setError(bodyError)
      return
    }
    if (!draftValid.ok) {
      setError(draftValid.message)
      return
    }
    setError(bodyError ?? null)
    void renderIconToPng(draftIcon, 256)
      .then((png) => {
        if (!live) {
          return
        }
        setPreviewUrl(png)
        setPreviewHash(draftHash)
      })
      .catch(() => {
        if (live) {
          setPreviewUrl(null)
        }
      })
    return () => {
      live = false
    }
  }, [draftIcon, draftValid, draftHash, bodyError])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !previewUrl) {
      return
    }
    let live = true
    const img = new Image()
    img.onload = () => {
      if (!live) {
        return
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        return
      }
      canvas.width = 256
      canvas.height = 256
      ctx.clearRect(0, 0, 256, 256)
      ctx.drawImage(img, 0, 0, 256, 256)
    }
    img.src = previewUrl
    return () => {
      live = false
    }
  }, [previewUrl])

  const applyPalette = (from: string, to: string) => {
    setBgFrom(from)
    setBgTo(to)
  }

  const canSave = draftValid.ok && !bodyError
  const save = async () => {
    if (saving) {
      return
    }
    if (bodyError) {
      setError(bodyError)
      return
    }
    if (!draftValid.ok) {
      setError(t('miniAppIconDesignerInvalid', { message: draftValid.message }))
      return
    }
    setSaving(true)
    try {
      const renderedPng = await renderIconToPng(draftValid.value, ICON_CACHE_PNG_SIZE)
      const png = renderedPng || undefined
      const thumb = renderedPng ? (await renderIconToPng(draftValid.value, ICON_THUMB_SIZE).catch(() => '')) || undefined : undefined
      const iconWithThumb: MiniAppIcon = thumb ? { ...draftValid.value, thumb } : draftValid.value
      const result = await updateMiniAppIcon(record.id, iconWithThumb, png)
      if (!result.ok) {
        setError(t('miniAppIconDesignerInvalid', { message: result.message }))
        return
      }
      syncInstanceRecord(result.record.id, result.record)
      onSaved?.(result.record)
      onClose()
    } catch (saveError) {
      setError(t('miniAppIconDesignerInvalid', { message: saveError instanceof Error ? saveError.message : String(saveError) }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={t('miniAppIconDesignerTitle')}
      closable
      onClose={onClose}
      className={styles.dialog}
      footer={
        <div className={styles.footer}>
          <Button type="button" variant="outlined" onClick={onClose} data-testid="icon-designer-cancel">
            {t('miniAppIconDesignerCancel')}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={saving || !canSave}
            data-testid="icon-designer-save"
            onClick={() => void save()}
          >
            {saving ? t('miniAppIconDesignerSaving') : t('miniAppIconDesignerSave')}
          </Button>
        </div>
      }
    >
      <div className={styles.body} data-testid="icon-designer">
        <section className={styles.previewColumn}>
          <div className={styles.previewFrame}>
            <canvas
              ref={canvasRef}
              width={256}
              height={256}
              className={styles.previewCanvas}
              data-testid="icon-designer-preview"
              data-preview-hash={previewHash ?? ''}
              aria-label={t('miniAppIconDesignerPreview')}
            />
          </div>
          {!webglAvailable ? <p className={styles.hint}>{t('miniAppIconDesignerWebglOff')}</p> : null}
          {error ? (
            <div className={styles.error} role="alert" data-testid="icon-designer-error">
              {error}
            </div>
          ) : null}
        </section>

        <section className={styles.controls}>
          <div className={styles.group}>
            <p className={styles.groupTitle}>{t('miniAppIconDesignerBackground')}</p>
            <div className={styles.swatches} role="group" aria-label={t('miniAppIconDesignerBackground')}>
              {BG_PALETTE.map(([from, to]) => (
                <button
                  key={`${from}-${to}`}
                  type="button"
                  className={styles.swatch}
                  style={{ backgroundImage: `linear-gradient(135deg, ${from}, ${to})` }}
                  aria-label={`${from} → ${to}`}
                  aria-pressed={bgFrom === from && bgTo === to}
                  data-testid="icon-designer-palette"
                  onClick={() => applyPalette(from, to)}
                />
              ))}
            </div>
            <div className={styles.colorRow}>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('miniAppIconDesignerFrom')}</span>
                <input
                  type="color"
                  className={styles.colorInput}
                  value={/^#[0-9a-f]{6}$/i.test(bgFrom) ? bgFrom : '#6366f1'}
                  onChange={(event) => setBgFrom(event.target.value)}
                  data-testid="icon-designer-bg-from"
                />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('miniAppIconDesignerTo')}</span>
                <input
                  type="color"
                  className={styles.colorInput}
                  value={/^#[0-9a-f]{6}$/i.test(bgTo) ? bgTo : '#a855f7'}
                  onChange={(event) => setBgTo(event.target.value)}
                  data-testid="icon-designer-bg-to"
                />
              </label>
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('miniAppIconDesignerAngle')}</span>
                <input
                  type="range"
                  min={0}
                  max={360}
                  step={5}
                  value={bgAngle}
                  className={styles.slider}
                  onChange={(event) => setBgAngle(Number(event.target.value))}
                  data-testid="icon-designer-bg-angle"
                />
              </label>
            </div>
          </div>

          <div className={styles.group}>
            <p className={styles.groupTitle}>{t('miniAppIconDesignerBody')}</p>
            <div className={styles.modeRow} role="tablist" aria-label={t('miniAppIconDesignerBody')}>
              {(
                [
                  ['kubai-layers', t('miniAppIconDesignerBodyModeKubaiLayers')],
                  ['kubai', t('miniAppIconDesignerBodyModeKubai')],
                  ['path', t('miniAppIconDesignerBodyModePath')],
                  ['svg', t('miniAppIconDesignerBodyModeSvg')],
                ] as [BodyMode, string][]
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={bodyMode === mode}
                  className={bodyMode === mode ? `${styles.modeButton} ${styles.modeButtonActive}` : styles.modeButton}
                  data-testid={`icon-designer-mode-${mode}`}
                  onClick={() => setBodyMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>

            {(bodyMode === 'kubai' || bodyMode === 'kubai-layers') ? (
              <>
                <input
                  type="text"
                  className={styles.input}
                  value={kubaiQuery}
                  placeholder={t('miniAppIconDesignerKubaiSearchPlaceholder')}
                  aria-label={t('miniAppIconDesignerKubaiSearch')}
                  data-testid="icon-designer-kubai-search"
                  onChange={(event) => setKubaiQuery(event.target.value)}
                />
                <div className={styles.kubaiList} data-testid="icon-designer-kubai-results">
                  {kubaiLoading ? (
                    <span className={styles.hint}>{t('miniAppIconDesignerKubaiLoading')}</span>
                  ) : kubaiResults.length === 0 ? (
                    <span className={styles.hint}>{t('miniAppIconDesignerKubaiEmpty')}</span>
                  ) : (
                    kubaiResults.map((item) => (
                      <button
                        key={item.name}
                        type="button"
                        className={item.name === kubaiName ? `${styles.kubaiItem} ${styles.kubaiItemActive}` : styles.kubaiItem}
                        aria-pressed={item.name === kubaiName}
                        title={item.tags.join(', ')}
                        data-testid="icon-designer-kubai-item"
                        data-kubai-name={item.name}
                        onClick={() => void pickKubai(item.name)}
                      >
                        {item.name}
                      </button>
                    ))
                  )}
                </div>
              </>
            ) : null}

            {bodyMode === 'path' ? (
              <>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>{t('miniAppIconDesignerPathLabel')}</span>
                  <textarea
                    className={styles.textarea}
                    rows={3}
                    value={pathD}
                    placeholder={t('miniAppIconDesignerPathPlaceholder')}
                    data-testid="icon-designer-path-d"
                    onChange={(event) => setPathD(event.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>{t('miniAppIconDesignerViewBoxLabel')}</span>
                  <input
                    type="text"
                    className={styles.input}
                    value={pathViewBox}
                    data-testid="icon-designer-path-viewbox"
                    onChange={(event) => setPathViewBox(event.target.value)}
                  />
                </label>
              </>
            ) : null}

            {bodyMode === 'svg' ? (
              <label className={styles.field}>
                <span className={styles.fieldLabel}>{t('miniAppIconDesignerSvgLabel')}</span>
                <textarea
                  className={styles.textarea}
                  rows={4}
                  value={svgText}
                  placeholder={t('miniAppIconDesignerSvgPlaceholder')}
                  data-testid="icon-designer-svg-text"
                  onChange={(event) => setSvgText(event.target.value)}
                />
              </label>
            ) : null}

            <div className={styles.colorRow}>
              <span className={styles.fieldLabel}>{t('miniAppIconDesignerBodyColor')}</span>
              <div className={styles.swatches} role="group" aria-label={t('miniAppIconDesignerBodyColor')}>
                {BODY_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={styles.colorSwatch}
                    style={{ backgroundColor: color }}
                    aria-label={color}
                    aria-pressed={bodyColor.toLowerCase() === color.toLowerCase()}
                    onClick={() => setBodyColor(color)}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className={styles.group}>
            <p className={styles.groupTitle}>{t('miniAppIconDesignerGlass')}</p>
            {(
              [
                ['specular', t('miniAppIconDesignerSpecular')],
                ['shadow', t('miniAppIconDesignerShadow')],
                ['translucency', t('miniAppIconDesignerTranslucency')],
                ['blur', t('miniAppIconDesignerBlur')],
                ['refraction', t('miniAppIconDesignerRefraction')],
              ] as [keyof typeof GLASS_DEFAULTS, string][]
            ).map(([key, label]) => (
              <label key={key} className={styles.sliderRow}>
                <span className={styles.fieldLabel}>{label}</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={glass[key]}
                  className={styles.slider}
                  data-testid={`icon-designer-glass-${key}`}
                  onChange={(event) =>
                    setGlass((prev) => ({ ...prev, [key]: Number(event.target.value) }))
                  }
                />
                <span className={styles.sliderValue}>{Math.round(glass[key] * 100)}%</span>
              </label>
            ))}
          </div>
        </section>
      </div>
    </Modal>
  )
}
