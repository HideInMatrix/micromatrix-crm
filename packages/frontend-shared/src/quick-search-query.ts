import { isFormConditionField, quickSearchFieldMap } from '@micromatrix/shared'
import type {
  FieldVO,
  FilterCondition,
  ModuleQuickSearchConfig,
  QuickSearchItem,
  QuickSearchQueryGroup,
} from '@micromatrix/shared'

/** 下拉只展示配置项，清空筛选由各端控件处理。 */
export function getQuickSearchOptions(item: QuickSearchItem, field?: FieldVO) {
  if (item.kind === 'preset_select') {
    return (item.options ?? []).map(({ label, id }) => ({ label, value: id }))
  }
  return (field?.options ?? []).map(({ label, value }) => ({ label, value }))
}

// 预设条件中有字段已被删除或被池隐藏时，整项排除，避免部分条件生效。
export function availableQuickSearchItems(config: ModuleQuickSearchConfig, fields: FieldVO[]) {
  const fieldMap = quickSearchFieldMap(fields)
  const conditionKeys = new Set(fields.filter(isFormConditionField).map((field) => field.key))
  return config.items.flatMap((item): QuickSearchItem[] => {
    if (item.kind !== 'preset_select') return fieldMap.has(item.fieldKey ?? '') ? [item] : []
    const options = item.options?.filter(
      (option) =>
        option.conditions.length &&
        option.conditions.every((condition) => conditionKeys.has(condition.key)),
    )
    return options?.length ? [{ ...item, options }] : []
  })
}

/** 每个输入框使用同一关键字；多字段在组内 OR，不同输入框/预设之间 AND。 */
export function buildQuickSearchPayload(
  config: ModuleQuickSearchConfig,
  fields: FieldVO[],
  values: Record<string, string>,
): { filters: FilterCondition[]; quickGroups: QuickSearchQueryGroup[] } {
  const fieldMap = quickSearchFieldMap(fields)
  const filters: FilterCondition[] = []
  const quickGroups: QuickSearchQueryGroup[] = []
  for (const item of availableQuickSearchItems(config, fields)) {
    const raw = (values[item.id] ?? '').trim()
    if (!raw) continue
    if (item.kind === 'preset_select') {
      const selected = item.options?.find((option) => option.id === raw)
      if (selected?.conditions.length) {
        quickGroups.push({
          mode: selected.searchMode,
          conditions: selected.conditions.map((condition) => ({ ...condition })),
        })
      }
      continue
    }
    if (item.kind !== 'field' || !item.fieldKey) continue
    const field = fieldMap.get(item.fieldKey)
    if (!field) continue
    const value = ['number', 'currency', 'percent'].includes(field.type) ? Number(raw) : raw
    if (typeof value === 'number' && !Number.isFinite(value)) continue
    const condition: FilterCondition = { key: field.key, op: item.operator ?? 'eq', value }
    const extras = (item.fieldKeys ?? [])
      .filter((key) => key !== field.key && fieldMap.has(key))
      .map((key): FilterCondition => ({ key, op: condition.op, value: raw }))
    if (extras.length) quickGroups.push({ mode: 'OR', conditions: [condition, ...extras] })
    else filters.push(condition)
  }
  return { filters, quickGroups }
}
