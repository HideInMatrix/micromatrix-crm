import {
  filterOpsForType,
  type HomeAnalyticsConfig,
  type HomeAnalyticsWidgetConfig,
  type FieldType,
  type FieldVO,
  type QuickSearchItem,
} from './metadata'

/** 配置项从完整模块表单按用途选取。hidden 只决定普通展示，不影响已配置的业务规则。 */
export function isVisibleFormField(field: FieldVO): boolean {
  return !field.hidden
}

export function isPoolVisibilityField(field: FieldVO): boolean {
  return field.key !== 'name'
}

export function isFormValueField(field: FieldVO): boolean {
  return !['alert', 'formula', 'sub_product'].includes(field.type)
}

/** 普通字段映射只写动态字段。hidden 只控制展示，不影响映射资格。 */
export function isFieldMappingTarget(field: FieldVO): boolean {
  return !field.system && isFormValueField(field)
}

export function isDataSourceMappingTarget(field: FieldVO, sourceId?: string): boolean {
  return field.id !== sourceId && isFieldMappingTarget(field)
}

export function isSubTableMappingTarget(field: FieldVO): boolean {
  return !field.system && field.type === 'sub_product'
}

export function isOptionLinkTarget(field: FieldVO): boolean {
  return isFieldMappingTarget(field) && ['select', 'multiselect'].includes(field.type)
}

export function isFormConditionField(field: FieldVO): boolean {
  return isFormValueField(field) && filterOpsForType(field.type).length > 0
}

export function isQuickSearchTextField(field: FieldVO): boolean {
  return ['text', 'textarea', 'phone', 'email'].includes(field.type)
}

export function quickSearchOperators(field: FieldVO): NonNullable<QuickSearchItem['operator']>[] {
  if (isQuickSearchTextField(field)) return ['contains', 'eq']
  if (['date', 'datetime'].includes(field.type)) return ['gte', 'lte']
  if (['number', 'currency', 'percent', 'select', 'radio'].includes(field.type)) return ['eq']
  return []
}

export function isQuickSearchField(field: FieldVO): boolean {
  return quickSearchOperators(field).length > 0
}

export function quickSearchFieldMap(fields: readonly FieldVO[]) {
  return new Map(fields.filter(isQuickSearchField).map((field) => [field.key, field]))
}

/** 池内限制独立于表单显隐，配置的快捷搜索也必须遵守。 */
export function poolFormFields(fields: FieldVO[], hiddenFieldIds: readonly string[] = []) {
  const hidden = new Set(hiddenFieldIds)
  return fields.filter((field) => !isPoolVisibilityField(field) || !hidden.has(field.id))
}

export function isFollowUpCompletionField(field: FieldVO): boolean {
  return (
    isFieldMappingTarget(field) &&
    ['select', 'radio', 'checkbox', 'multiselect', 'switch'].includes(field.type)
  )
}

export const HOME_ANALYTICS_DIMENSION_TYPES = new Set<FieldType>(['text', 'select', 'radio'])
export const HOME_ANALYTICS_RESULT_TYPES = new Set<FieldType>([
  'text',
  'number',
  'currency',
  'percent',
  'date',
  'datetime',
  'select',
  'radio',
  'switch',
  'phone',
  'email',
  'data_source',
])
export const HOME_ANALYTICS_TIME_TYPES = new Set<FieldType>(['date', 'datetime'])
export const HOME_ANALYTICS_AMOUNT_TYPES = new Set<FieldType>(['number', 'currency'])

export function isHomeAnalyticsField(
  field: FieldVO,
  allowed: ReadonlySet<FieldType> = HOME_ANALYTICS_DIMENSION_TYPES,
): boolean {
  return isFieldMappingTarget(field) && allowed.has(field.type)
}

/** 管理页和首页使用同一默认组件。明确配置的字段允许隐藏，未配置时不自动选中隐藏字段。 */
export function homeAnalyticsWidgets(
  config: HomeAnalyticsConfig,
  leadFields: readonly FieldVO[],
): HomeAnalyticsWidgetConfig[] {
  if (config.widgets !== undefined) return config.widgets.map((item) => ({ ...item }))
  const field =
    leadFields.find(
      (item) => item.key === config.leadSourceFieldKey && isHomeAnalyticsField(item),
    ) ??
    leadFields.find(
      (item) => item.key === 'cf_source' && isVisibleFormField(item) && isHomeAnalyticsField(item),
    )
  return field
    ? [
        {
          id: 'default-lead-source',
          title: '渠道来源分析',
          module: 'lead',
          fieldKey: field.key,
          chartType: 'donut',
        },
      ]
    : []
}
