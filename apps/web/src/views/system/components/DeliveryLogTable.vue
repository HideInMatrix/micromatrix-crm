<script setup lang="ts">
import type { DeliveryLogChannel, DeliveryLogStatus, DeliveryLogVO } from '@micromatrix/shared'
import { MESSAGE_TASK_DEFINITIONS } from '@micromatrix/shared'
import { computed, onMounted, reactive, ref } from 'vue'
import { extractErrorMessage } from '@/api/http'
import { messageDeliveryApi } from '@/api/system'
import { useAuthStore } from '@/stores/auth'

defineEmits<{ policy: [] }>()
const auth = useAuthStore()
const channels: Record<DeliveryLogChannel, string> = {
  SYSTEM: '系统消息',
  WECOM: '企业微信',
  DINGTALK: '钉钉',
  LARK: '飞书',
}
const statuses = {
  READ: { label: '已读', type: 'success' },
  UNREAD: { label: '未读', type: 'info' },
  PENDING: { label: '等待发送', type: 'info' },
  SENDING: { label: '发送中', type: 'warning' },
  SUCCEEDED: { label: '发送成功', type: 'success' },
  FAILED: { label: '等待重试', type: 'warning' },
  DEAD: { label: '已终止', type: 'danger' },
} as const
const systemEvents: Record<string, string> = {
  assign: '分配通知',
  receivable: '回款提醒',
  pool: '公海 / 线索池',
  follow_plan: '跟进计划',
  follow_plan_comment: '跟进计划评论',
  follow_record_comment: '跟进记录评论',
  announcement: '公告',
  system: '系统通知',
}
const externalEvents: Record<string, string> = {
  ...Object.fromEntries(MESSAGE_TASK_DEFINITIONS.map((item) => [item.event, item.eventName])),
  'AGGREGATED:LEAD_ACTIVITY': '线索动态汇总',
  'AGGREGATED:CUSTOMER_ACTIVITY': '客户动态汇总',
  'AGGREGATED:BUSINESS_TODO': '业务待办汇总',
  'AGGREGATED:INTERACTION': '互动消息汇总',
}
const query = reactive({
  page: 1,
  pageSize: 20,
  keyword: '',
  channel: '' as DeliveryLogChannel | '',
  status: '' as DeliveryLogStatus | '',
  event: '',
})
const statusOptions = computed(() =>
  Object.entries(statuses).filter(
    ([value]) =>
      !query.channel || (query.channel === 'SYSTEM') === (value === 'READ' || value === 'UNREAD'),
  ),
)
const eventOptions = computed(() =>
  query.channel === 'SYSTEM'
    ? systemEvents
    : query.channel
      ? externalEvents
      : { ...systemEvents, ...externalEvents },
)
const loading = ref(false)
const items = ref<DeliveryLogVO[]>([])
const total = ref(0)
const detail = ref<DeliveryLogVO | null>(null)
const retryingId = ref('')
let requestId = 0

function eventLabel(row: DeliveryLogVO) {
  const labels = row.channel === 'SYSTEM' ? systemEvents : externalEvents
  return Object.hasOwn(labels, row.event) ? labels[row.event] : row.event
}

async function load() {
  const id = ++requestId
  loading.value = true
  try {
    const { data } = await messageDeliveryApi.list({
      page: query.page,
      pageSize: query.pageSize,
      channel: query.channel || undefined,
      keyword: query.keyword.trim() || undefined,
      status: query.status || undefined,
      event: query.event || undefined,
    })
    if (id !== requestId) return
    items.value = data.items
    total.value = data.total
  } catch (error) {
    if (id === requestId) ElMessage.error(extractErrorMessage(error))
  } finally {
    if (id === requestId) loading.value = false
  }
}

function refresh() {
  query.page = 1
  detail.value = null
  return load()
}

function changeChannel() {
  query.status = ''
  query.event = ''
  void refresh()
}

async function retry(row: DeliveryLogVO) {
  retryingId.value = row.id
  try {
    await messageDeliveryApi.retry(row.id)
    ElMessage.success('已重新加入发送队列')
    await load()
  } catch (error) {
    ElMessage.error(extractErrorMessage(error))
  } finally {
    retryingId.value = ''
  }
}

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '-'
}

defineExpose({ refresh })
onMounted(load)
</script>

<template>
  <div class="mb-3 flex flex-wrap items-center gap-2">
    <el-select
      v-model="query.channel"
      clearable
      placeholder="全部渠道"
      class="!w-36"
      @change="changeChannel"
    >
      <el-option v-for="(label, value) in channels" :key="value" :label="label" :value="value" />
    </el-select>
    <el-select
      v-model="query.status"
      clearable
      placeholder="全部状态"
      class="!w-32"
      @change="refresh"
    >
      <el-option
        v-for="[value, meta] in statusOptions"
        :key="value"
        :label="meta.label"
        :value="value"
      />
    </el-select>
    <el-select
      v-model="query.event"
      clearable
      filterable
      placeholder="全部场景"
      class="!w-48"
      @change="refresh"
    >
      <el-option
        v-for="(label, value) in eventOptions"
        :key="value"
        :label="label"
        :value="value"
      />
    </el-select>
    <el-input
      v-model="query.keyword"
      placeholder="接收人 / 标题 / 正文 / 错误信息"
      clearable
      class="!w-64"
      @keyup.enter="refresh"
      @clear="refresh"
    />
    <el-button type="primary" @click="refresh">查询</el-button>
    <div class="ml-auto"><el-button @click="$emit('policy')">日志策略</el-button></div>
  </div>

  <el-table v-loading="loading" :data="items" stripe>
    <el-table-column label="创建时间" width="175">
      <template #default="{ row }">{{ formatDate(row.createdAt) }}</template>
    </el-table-column>
    <el-table-column label="渠道" width="100">
      <template #default="{ row }">{{ channels[row.channel as DeliveryLogChannel] }}</template>
    </el-table-column>
    <el-table-column label="接收人" width="155" show-overflow-tooltip>
      <template #default="{ row }">
        <div>{{ row.userName || row.userId || '-' }}</div>
        <div v-if="row.externalSubject" class="text-xs text-[var(--el-text-color-secondary)]">
          {{ row.externalSubject }}
        </div>
      </template>
    </el-table-column>
    <el-table-column label="通知场景" width="145" show-overflow-tooltip>
      <template #default="{ row }">{{ eventLabel(row as DeliveryLogVO) }}</template>
    </el-table-column>
    <el-table-column prop="title" label="消息标题" min-width="200" show-overflow-tooltip />
    <el-table-column label="状态" width="105">
      <template #default="{ row }">
        <el-tag :type="statuses[row.status as DeliveryLogStatus].type">
          {{ statuses[row.status as DeliveryLogStatus].label }}
        </el-tag>
      </template>
    </el-table-column>
    <el-table-column label="结果" min-width="175" show-overflow-tooltip>
      <template #default="{ row }">
        <span v-if="row.readAt">{{ formatDate(row.readAt) }} 已读</span>
        <span v-else-if="row.status === 'SUCCEEDED'">{{ formatDate(row.sentAt) }}</span>
        <span v-else>{{ row.errorMessage || '-' }}</span>
      </template>
    </el-table-column>
    <el-table-column label="操作" width="120" fixed="right">
      <template #default="{ row }">
        <el-button link type="primary" @click="detail = row as DeliveryLogVO">查看</el-button>
        <el-button
          v-if="auth.hasPerm('system:message:update') && ['FAILED', 'DEAD'].includes(row.status)"
          link
          type="primary"
          :loading="retryingId === row.id"
          :disabled="!!retryingId"
          @click="retry(row as DeliveryLogVO)"
          >重试</el-button
        >
      </template>
    </el-table-column>
  </el-table>
  <div class="mt-4 flex justify-end">
    <el-pagination
      v-model:current-page="query.page"
      :page-size="query.pageSize"
      :total="total"
      layout="total, prev, pager, next"
      @current-change="load"
    />
  </div>

  <el-drawer :model-value="!!detail" title="投递详情" size="580px" @close="detail = null">
    <template v-if="detail">
      <h3 class="mb-3 break-all text-base">{{ detail.title }}</h3>
      <div class="mb-5 whitespace-pre-wrap break-all leading-6">
        {{ detail.content || '无正文' }}
      </div>
      <el-descriptions :column="1" border class="break-all">
        <el-descriptions-item label="接收人"
          >{{ detail.userName || '-' }}（{{ detail.userId || '无成员 ID' }}）</el-descriptions-item
        >
        <el-descriptions-item v-if="detail.externalSubject" label="渠道账号">{{
          detail.externalSubject
        }}</el-descriptions-item>
        <el-descriptions-item label="渠道 / 场景"
          >{{ channels[detail.channel] }} / {{ eventLabel(detail) }}</el-descriptions-item
        >
        <el-descriptions-item label="状态">{{
          statuses[detail.status].label
        }}</el-descriptions-item>
        <el-descriptions-item label="创建时间">{{
          formatDate(detail.createdAt)
        }}</el-descriptions-item>
        <el-descriptions-item v-if="detail.channel === 'SYSTEM'" label="阅读时间">{{
          formatDate(detail.readAt)
        }}</el-descriptions-item>
        <template v-else>
          <el-descriptions-item label="发送时间">{{
            formatDate(detail.sentAt)
          }}</el-descriptions-item>
          <el-descriptions-item label="尝试次数"
            >{{ detail.attempts }} / {{ detail.maxAttempts }}</el-descriptions-item
          >
          <el-descriptions-item v-if="detail.nextAttemptAt" label="下次尝试">{{
            formatDate(detail.nextAttemptAt)
          }}</el-descriptions-item>
          <el-descriptions-item v-if="detail.providerMessageId" label="渠道消息 ID">{{
            detail.providerMessageId
          }}</el-descriptions-item>
          <el-descriptions-item v-if="detail.errorCode || detail.errorMessage" label="错误信息"
            >{{ detail.errorCode }} {{ detail.errorMessage }}</el-descriptions-item
          >
        </template>
        <el-descriptions-item v-if="detail.link" label="消息链接">{{
          detail.link
        }}</el-descriptions-item>
      </el-descriptions>
    </template>
  </el-drawer>
</template>
