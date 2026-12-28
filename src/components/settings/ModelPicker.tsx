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
    const list = config.models ?? []
    if (list.length === 0 && !config.model) {
      return []
    }
    const infos = new Map(modelInfos.map((info) => [info.id, info]))
    return list.map((id) => {
      const info = infos.get(id)
      const name = info?.displayName || id
      return { value: id, label: name === id ? id : `${name} (${id})` }
    })
  }, [config, modelInfos])

  if (!config || config.showModelSelector === false || options.length === 0) {
    return null
  }
  return (
    <Select
      ariaLabel={t('modelSelectLabel')}
      className={className}
      value={config.model}
      options={options}
      placeholder={config.model}
      onChange={(value) => setActiveModel(value)}
    />
  )
}
