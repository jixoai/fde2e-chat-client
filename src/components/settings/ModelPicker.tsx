import { useMemo } from 'react'
import type { SelectOption } from '../base/Select.js'
import { Select } from '../base/Select.js'
import { setActiveModel, useRuntimeConfig } from '../../services/config.js'
import { useTranslate } from '../../i18n/index.js'

/**
 * 模型选择器：当前运行时配置的模型列表（管理员配置或 /v1/models 全集）。
 * 无可选模型（仅本地 Key 且未拉到列表）时不渲染。
 */
export const ModelPicker = ({ className }: { className?: string }) => {
  const t = useTranslate()
  const config = useRuntimeConfig((state) => state.config)
  const modelInfos = useRuntimeConfig((state) => state.modelInfos)

  const options = useMemo<SelectOption<string>[]>(() => {
    if (!config) {
      return []
    }
    const options = config.modelOptions ?? []
    // 列表为空且无默认模型时不渲染
    if (options.length === 0 && !config.model) {
      return []
    }
    const infos = new Map(modelInfos.map((info) => [info.id, info]))
    return options.map((option) => {
      const info = infos.get(option.id)
      // 显示名优先级：Hive 配置 displayName → /v1/models displayName → id（不再拼 (id) 后缀）
      const label = option.displayName || info?.displayName || option.id
      return { value: option.id, label }
    })
  }, [config, modelInfos])

  if (!config || config.showModelSelector === false || options.length === 0) {
    return null
  }
  const infos = new Map(modelInfos.map((info) => [info.id, info]))
  const currentOption = config.modelOptions?.find((option) => option.id === config.model)
  const currentLabel =
    currentOption?.displayName || infos.get(config.model)?.displayName || config.model
  return (
    <Select
      ariaLabel={t('modelSelectLabel')}
      className={className}
      value={config.model}
      options={options}
      placeholder={currentLabel}
      onChange={(value) => setActiveModel(value)}
    />
  )
}
