import { BadRequestException, Injectable } from '@nestjs/common'
import type { LogCategory, OperationLogSettingVO } from '@micromatrix/shared'
import type { Models } from '../../prisma/contract.js'
import { instantFromDate, instantToISOString, nowInstant } from '../../prisma/temporal.js'
import { PrismaService } from '../../prisma.service.js'
import { resolveOperationLogCleanupConfig } from './operation-log-config'

const PERMANENT_SENTINEL = 0
export const MIN_RETENTION_DAYS = 30
export const MAX_RETENTION_DAYS = 3650

export const OperationLogCleanupSources = {
  AUTO: 'AUTO',
  MANUAL: 'MANUAL',
} as const
export type OperationLogCleanupSource =
  (typeof OperationLogCleanupSources)[keyof typeof OperationLogCleanupSources]

type Settings = Omit<Models.public_OperationLogSettings, 'tenant'>

const fields = {
  operation: {
    days: 'retentionDays',
    at: 'lastCleanupAt',
    deleted: 'lastCleanupDeleted',
    source: 'lastCleanupSource',
  },
  login: {
    days: 'loginRetentionDays',
    at: 'loginLastCleanupAt',
    deleted: 'loginLastCleanupDeleted',
    source: 'loginLastCleanupSource',
  },
  event: {
    days: 'eventRetentionDays',
    at: 'eventLastCleanupAt',
    deleted: 'eventLastCleanupDeleted',
    source: 'eventLastCleanupSource',
  },
  delivery: {
    days: 'deliveryRetentionDays',
    at: 'deliveryLastCleanupAt',
    deleted: 'deliveryLastCleanupDeleted',
    source: 'deliveryLastCleanupSource',
  },
} as const satisfies Record<LogCategory, Record<string, keyof Settings>>

@Injectable()
export class OperationLogSettingsService {
  private readonly defaultRetentionDays = resolveOperationLogCleanupConfig().retentionDays

  constructor(private readonly prisma: PrismaService) {}

  async get(tenantId: string, category: LogCategory = 'operation'): Promise<OperationLogSettingVO> {
    const row = await this.prisma.client.orm.public.OperationLogSettings.where({ tenantId }).first()
    return this.toVO(row, category)
  }

  async resolvePolicy(tenantId: string, category: LogCategory = 'operation') {
    const setting = await this.get(tenantId, category)
    return { retentionDays: setting.permanent ? null : setting.retentionDays, setting }
  }

  async update(
    tenantId: string,
    retentionDays: number | null,
    category: LogCategory = 'operation',
  ): Promise<OperationLogSettingVO> {
    if (
      retentionDays !== null &&
      (!Number.isInteger(retentionDays) ||
        retentionDays < MIN_RETENTION_DAYS ||
        retentionDays > MAX_RETENTION_DAYS)
    ) {
      throw new BadRequestException(
        `日志保留天数必须为永久保留或 ${MIN_RETENTION_DAYS}～${MAX_RETENTION_DAYS} 的整数`,
      )
    }
    const storedValue = retentionDays === null ? PERMANENT_SENTINEL : retentionDays
    return this.save(tenantId, category, { [fields[category].days]: storedValue })
  }

  async recordCleanup(
    tenantId: string,
    deleted: number,
    source: OperationLogCleanupSource,
    at: Date,
    category: LogCategory = 'operation',
  ): Promise<OperationLogSettingVO> {
    const keys = fields[category]
    return this.save(tenantId, category, {
      [keys.at]: instantFromDate(at),
      [keys.deleted]: deleted,
      [keys.source]: source,
    })
  }

  // Only touch the requested fields so scheduled cleanup cannot overwrite a concurrent policy edit.
  private async save(
    tenantId: string,
    category: LogCategory,
    patch: Partial<Omit<Settings, 'tenantId' | 'updatedAt'>>,
  ) {
    const data = { ...patch, updatedAt: nowInstant() }
    const row = await this.prisma.client.orm.public.OperationLogSettings.upsert({
      conflictOn: { tenantId },
      create: { tenantId, ...data },
      update: data,
    })
    return this.toVO(row, category)
  }

  private toVO(row: Settings | null, category: LogCategory): OperationLogSettingVO {
    const keys = fields[category]
    const days =
      row?.[keys.days] ?? (category === 'delivery' ? PERMANENT_SENTINEL : this.defaultRetentionDays)
    const at = row?.[keys.at]
    return {
      retentionDays: days === PERMANENT_SENTINEL ? null : days,
      permanent: days === PERMANENT_SENTINEL,
      lastCleanupAt: at ? instantToISOString(at) : null,
      lastCleanupDeleted: row?.[keys.deleted] ?? 0,
      lastCleanupSource: row?.[keys.source] ?? null,
    }
  }
}
