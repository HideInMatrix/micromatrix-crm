import { createHash, randomUUID } from 'node:crypto'
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  ForbiddenException,
  NotFoundException,
  Optional,
} from '@nestjs/common'
import type { AuthUser } from '../../common/auth-user'
import { ExternalEventPerformance } from '../../common/external-event-performance'
import { createBusinessPreparationReads } from '../../common/services/business-preparation-reads'
import {
  hasPermission,
  type ExternalEventExecuteInput,
  type ExternalEventTemplateVO,
} from '@micromatrix/shared'
import { ExternalEventTemplatesService } from './external-event-templates.service'
import { CustomersService } from '../../customers/customers.service'
import type { PrismaClient } from '../../prisma/db.js'
import { PrismaService } from '../../prisma.service'
import { nowInstant } from '../../prisma/temporal'
import { jsonValue } from '../../prisma/json-value'
import { LeadsService } from '../leads/leads.service'
import { ExternalEventNotificationOutboxService } from '../notifications/external-event-notification-outbox.service'
import { withFormConfigReadMemo } from '../metadata/form-config-read-memo'
import { externalEventNotificationIntent } from '../notifications/external-event-notification-intent'
import type { ApplyExternalCustomerEventDto } from './dto/external-event.dto'
import { ExternalResourceResolverService } from './external-resource-resolver.service'
import { auditExternalEventRequest } from './external-event-audit-payload'
import { acquirePoolTransactionLocksPrisma } from '../pool-rules/pool-transaction-lock'

type PrismaTransaction = Parameters<Parameters<PrismaClient['transaction']>[0]>[0]

interface InboxClaimRow {
  id: string
  source: string
  externalEventId: string
  requestHash: string
  status: string
  resolvedType: string | null
  resolvedId: string | null
  customerId: string | null
  attempts: number
  updatedAt: { epochMilliseconds: number }
}

interface ExternalEventRequestMeta {
  ip?: string
  accessKey?: string
}

interface ExternalEventAudit {
  user: AuthUser
  source: string
  externalEventId: string
  eventType: string
  businessAction: string
  request: unknown
  requestMeta?: ExternalEventRequestMeta
}

const PROCESSING_STALE_MS = 15 * 60 * 1000

@Injectable()
export class ExternalEventsService {
  private readonly logger = new Logger(ExternalEventsService.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: ExternalResourceResolverService,
    private readonly customers: CustomersService,
    private readonly leads: LeadsService,
    private readonly notificationOutbox: ExternalEventNotificationOutboxService,
    @Optional() private readonly templates?: ExternalEventTemplatesService,
  ) {}

  async applyCustomerEvent(
    user: AuthUser,
    dto: ApplyExternalCustomerEventDto,
    requestMeta?: ExternalEventRequestMeta,
  ) {
    const source = dto.source.trim()
    if (!source) {
      throw new BadRequestException({ code: 'INVALID_SOURCE', message: 'source 不能为空' })
    }
    const externalEventId = this.resolveExternalEventId(dto.externalEventId)
    const requestHash = this.requestHash(dto.where, dto.set)
    const audit: ExternalEventAudit = {
      user,
      source,
      externalEventId,
      eventType: 'CUSTOMER_SYNC',
      businessAction: 'sync',
      request: auditExternalEventRequest({
        source,
        externalEventId,
        where: dto.where,
        set: dto.set,
      }),
      requestMeta,
    }
    const claim = await this.claimInbox(user, source, externalEventId, requestHash)
    if (claim.replayed) {
      await this.recordReplayed(audit, claim.row)
      return this.successResponse(claim.row, true)
    }

    try {
      const resolved = await this.resolver.resolve(user, dto.where)
      if (resolved.kind === 'CUSTOMER') {
        const prepared = await this.customers.prepareDynamicFieldUpdate(
          user,
          resolved.customerId,
          dto.set,
        )
        const resolvedType = resolved.sourceLeadId ? 'LEAD' : 'CUSTOMER'
        const resolvedId = resolved.sourceLeadId ?? resolved.customerId
        const result = await this.prisma.client.transaction(async (tx) => {
          const customer = await this.customers.applyPreparedDynamicFieldUpdateInTransaction(
            user,
            prepared,
            tx,
          )
          const inbox = await this.markSuccessInTransaction(tx, {
            inboxId: claim.row.id,
            attempts: claim.row.attempts,
            requestHash,
            resolvedType,
            resolvedId,
            customerId: String(customer.id),
            audit: { ...audit, businessAction: 'updateCustomer' },
          })
          return { inbox }
        })
        if (prepared.hasChanges) {
          await this.customers
            .notifyExternalEventCustomerUpdated(
              user,
              prepared.existing.id,
              prepared.existing.name,
              prepared.existing.owner,
            )
            .catch((error: unknown) =>
              this.logger.warn(`外部事件更新客户通知失败 inbox=${claim.row.id}: ${String(error)}`),
            )
        }
        return this.successResponse(result.inbox, false)
      }

      const customerSet = await this.customers.normalizeWritableDynamicFields(user, dto.set)
      const prepared = await this.leads.prepareResolvedLeadConversion(
        user,
        resolved.leadId,
        customerSet,
      )
      const result = await this.prisma.client.transaction(async (tx) => {
        const converted = await this.leads.convertResolvedLeadInTransaction(user, prepared, tx)
        const inbox = await this.markSuccessInTransaction(tx, {
          inboxId: claim.row.id,
          attempts: claim.row.attempts,
          requestHash,
          resolvedType: 'LEAD',
          resolvedId: resolved.leadId,
          customerId: converted.customerId,
          audit: { ...audit, businessAction: 'convert' },
        })
        return { converted, inbox }
      })
      await this.leads
        .notifyResolvedLeadConversion(user, prepared, result.converted)
        .catch((error: unknown) =>
          this.logger.warn(
            `外部事件已成功提交，但转换通知发送失败 inbox=${claim.row.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        )
      return this.successResponse(result.inbox, false)
    } catch (error) {
      await this.markFailed(audit, claim.row.id, claim.row.attempts, requestHash, error).catch(
        (markError: unknown) =>
          this.logger.error(
            `外部事件失败状态记录失败 inbox=${claim.row.id}: ${
              markError instanceof Error ? markError.message : String(markError)
            }`,
          ),
      )
      throw error
    }
  }

  /** One API call executes a persisted, enabled template with transactional/idempotent CRM actions. */
  async executeConfigured(
    user: AuthUser,
    dto: ExternalEventExecuteInput,
    requestMeta?: ExternalEventRequestMeta,
  ) {
    const templates = this.templates
    if (!templates) throw new BadRequestException('外部事件配置服务不可用')
    const perf = new ExternalEventPerformance()
    const template = await perf.measure('template', () =>
      templates.findEnabled(user, dto.eventType),
    )
    // Stable internal source comes from the saved template, not the request.
    // Existing template namespaces and their idempotency history stay intact.
    const source = template.source
    const externalEventId = this.resolveExternalEventId(dto.externalEventId)
    const requestHash = this.requestHash({ eventType: dto.eventType }, dto.data)
    const audit: ExternalEventAudit = {
      user,
      source,
      externalEventId,
      eventType: dto.eventType,
      businessAction:
        template.config.flow?.action === 'upsertCustomer'
          ? 'paymentSync'
          : (template.config.flow?.action ?? 'legacy'),
      request: auditExternalEventRequest({
        source,
        eventType: dto.eventType,
        externalEventId,
        data: dto.data,
      }),
      requestMeta,
    }
    const claim = await perf.measure('inbox_claim', () =>
      this.claimInbox(
        user,
        source,
        externalEventId,
        requestHash,
        dto.eventType,
        template.config.flow?.action === 'create' || template.config.flow?.action === 'convert',
      ),
    )
    if (claim.replayed) {
      await this.recordReplayed(audit, claim.row)
      return this.successResponse(claim.row, true)
    }

    try {
      if (template.config.flow) {
        const action = template.config.flow.action
        let ok = false
        try {
          const execute = () =>
            this.executeFlow(
              user,
              template,
              dto.data,
              claim.row.id,
              claim.row.attempts,
              requestHash,
              audit,
              perf,
            )
          const result = await (action === 'create' || action === 'convert'
            ? withFormConfigReadMemo(execute)
            : execute())
          ok = true
          return result
        } finally {
          if (action === 'create' || action === 'convert') {
            perf.finish(action, ok, (line) => this.logger.log(line))
          }
        }
      }
      const { resolved, set, ownerId } = await this.templates.prepare(user, template, dto.data)
      if (resolved.kind === 'CUSTOMER') {
        const prepared =
          template.config.actions.updateCustomer && Object.keys(set).length
            ? await this.customers.prepareDynamicFieldUpdate(
                user,
                resolved.customerId,
                set,
                'template',
              )
            : null
        const inbox = await this.prisma.client.transaction(async (tx) => {
          if (prepared)
            await this.customers.applyPreparedDynamicFieldUpdateInTransaction(user, prepared, tx)
          return this.markSuccessInTransaction(tx, {
            inboxId: claim.row.id,
            attempts: claim.row.attempts,
            requestHash,
            resolvedType: resolved.sourceLeadId ? 'LEAD' : 'CUSTOMER',
            resolvedId: resolved.sourceLeadId ?? resolved.customerId,
            customerId: resolved.customerId,
            audit: { ...audit, businessAction: prepared ? 'updateCustomer' : 'skip' },
          })
        })
        if (prepared?.hasChanges) {
          await this.customers
            .notifyExternalEventCustomerUpdated(
              user,
              prepared.existing.id,
              prepared.existing.name,
              prepared.existing.owner,
            )
            .catch((error: unknown) =>
              this.logger.warn(`外部事件更新客户通知失败 inbox=${claim.row.id}: ${String(error)}`),
            )
        }
        return this.successResponse(inbox, false)
      }

      if (!template.config.actions.convertLead) {
        const inbox = await this.prisma.client.transaction((tx) =>
          this.markSuccessInTransaction(tx, {
            inboxId: claim.row.id,
            attempts: claim.row.attempts,
            requestHash,
            resolvedType: 'LEAD',
            resolvedId: resolved.leadId,
            customerId: null,
            audit: { ...audit, businessAction: 'skip' },
          }),
        )
        return this.successResponse(inbox, false)
      }

      if (!hasPermission(user.permissions, 'lead:convert')) {
        throw new ForbiddenException('外部事件调用账号缺少线索转化权限')
      }
      const customerSet = Object.keys(set).length
        ? await this.customers.normalizeWritableDynamicFields(user, set, 'template')
        : {}
      const prepared = await this.leads.prepareResolvedLeadConversion(
        user,
        resolved.leadId,
        customerSet,
        ownerId ?? undefined,
      )
      const result = await this.prisma.client.transaction(async (tx) => {
        const converted = await this.leads.convertResolvedLeadInTransaction(user, prepared, tx)
        const inbox = await this.markSuccessInTransaction(tx, {
          inboxId: claim.row.id,
          attempts: claim.row.attempts,
          requestHash,
          resolvedType: 'LEAD',
          resolvedId: resolved.leadId,
          customerId: converted.customerId,
          audit: { ...audit, businessAction: 'convert' },
        })
        return { converted, inbox }
      })
      await this.leads
        .notifyResolvedLeadConversion(user, prepared, result.converted)
        .catch((error: unknown) =>
          this.logger.warn(`外部事件成功，但通知失败 inbox=${claim.row.id}: ${String(error)}`),
        )
      return this.successResponse(result.inbox, false)
    } catch (error) {
      await this.markFailed(audit, claim.row.id, claim.row.attempts, requestHash, error).catch(
        (markError: unknown) =>
          this.logger.error(`外部事件失败状态记录失败 inbox=${claim.row.id}: ${String(markError)}`),
      )
      throw error
    }
  }

  /** v2 flow dispatcher. Every write and SUCCESS transition must share a transaction. */
  private async executeFlow(
    user: AuthUser,
    template: ExternalEventTemplateVO,
    data: Record<string, unknown>,
    inboxId: string,
    attempts: number,
    requestHash: string,
    audit: ExternalEventAudit,
    perf: ExternalEventPerformance,
  ) {
    const templates = this.templates
    if (!templates) throw new BadRequestException('配置服务不可用')
    if (template.config.flow?.action === 'upsertCustomer') {
      return this.executePaymentSync(user, template, data, inboxId, attempts, requestHash, audit)
    }
    const prepReads = createBusinessPreparationReads()
    const prepare = <T>(task: () => Promise<T>): Promise<T> =>
      template.config.flow?.action === 'create' || template.config.flow?.action === 'convert'
        ? prepReads.run(task)
        : task()
    const plan = await perf.measure('flow_prepare', () =>
      prepare(() => templates.prepareFlow(user, template, data, perf)),
    )
    const { flow, resolved, set, systemFieldUpdates, ownerId, poolId } = plan
    const notificationContext = { inboxId, tenantId: user.tenantId, operatorId: user.id }
    const commit = (
      tx: PrismaTransaction,
      type: 'LEAD' | 'CUSTOMER',
      id: string,
      customerId: string | null,
    ) =>
      this.markSuccessInTransaction(tx, {
        inboxId,
        attempts,
        requestHash,
        resolvedType: type,
        resolvedId: id,
        customerId,
        audit: { ...audit, businessAction: flow.action },
      })

    if (flow.action === 'update') {
      if (!resolved) throw new BadRequestException('未找到需要更新的资源')
      if (resolved.kind === 'CUSTOMER') {
        const prepared = await this.customers.prepareDynamicFieldUpdate(
          user,
          resolved.customerId,
          set,
          'template',
        )
        const inbox = await this.prisma.client.transaction(async (tx) => {
          await this.customers.applyPreparedDynamicFieldUpdateInTransaction(user, prepared, tx)
          return commit(tx, 'CUSTOMER', resolved.customerId, resolved.customerId)
        })
        if (prepared.hasChanges) {
          await this.customers
            .notifyExternalEventCustomerUpdated(
              user,
              prepared.existing.id,
              prepared.existing.name,
              prepared.existing.owner,
            )
            .catch((error: unknown) =>
              this.logger.warn(`外部事件更新客户通知失败 inbox=${inboxId}: ${String(error)}`),
            )
        }
        return this.successResponse(inbox, false)
      }
      const prepared = await this.leads.prepareExternalDynamicFieldUpdate(
        user,
        resolved.leadId,
        set,
      )
      const inbox = await this.prisma.client.transaction(async (tx) => {
        await this.leads.applyPreparedExternalDynamicFieldUpdateInTransaction(user, prepared, tx)
        return commit(tx, 'LEAD', resolved.leadId, null)
      })
      if (prepared.hasChanges) {
        await this.leads
          .notifyExternalEventLeadUpdated(
            user,
            prepared.existing.id,
            prepared.existing.name,
            prepared.existing.owner,
          )
          .catch((error: unknown) =>
            this.logger.warn(`外部事件更新线索通知失败 inbox=${inboxId}: ${String(error)}`),
          )
      }
      return this.successResponse(inbox, false)
    }

    if (flow.action === 'convert') {
      if (!resolved || resolved.kind !== 'LEAD') throw new BadRequestException('转换目标必须是线索')
      if (!hasPermission(user.permissions, 'lead:convert'))
        throw new ForbiddenException('外部事件调用账号缺少线索转化权限')
      const prepared = await perf.measure('business_prepare', () =>
        prepare(async () => {
          const values = Object.keys(set).length
            ? await perf.measure('prepare_normalize_fields', () =>
                this.customers.normalizeWritableDynamicFields(user, set, 'template'),
              )
            : {}
          return this.leads.prepareResolvedLeadConversion(
            user,
            resolved.leadId,
            values,
            ownerId ?? undefined,
            false,
            perf,
          )
        }),
      )
      const entered = perf.begin('transaction_enter')
      const result = await perf.measure('transaction', () =>
        this.prisma.client.transaction(async (tx) => {
          entered()
          const converted = await perf.measure('business_write', () =>
            this.leads.convertResolvedLeadInTransaction(user, prepared, tx, perf),
          )
          await perf.measure('notification_enqueue', () =>
            this.notificationOutbox.enqueue(tx, [
              ...externalEventNotificationIntent(
                notificationContext,
                'CUSTOMER_ADD',
                prepared.customerPrepared.owner?.id,
                converted.createdCustomer.name,
                converted.customerId,
              ),
              ...externalEventNotificationIntent(
                notificationContext,
                'CLUE_CONVERT_CUSTOMER',
                prepared.lead.owner,
                prepared.lead.name,
                converted.customerId,
              ),
            ]),
          )
          const inbox = await perf.measure('inbox_commit', () =>
            commit(tx, 'LEAD', resolved.leadId, converted.customerId),
          )
          return { inbox }
        }),
      )
      return this.successResponse(result.inbox, false)
    }

    if (flow.action === 'create') {
      if (!hasPermission(user.permissions, `${flow.target}:create`))
        throw new ForbiddenException('缺少创建目标模块的权限')
      if (flow.target === 'customer') {
        const dto = { name: plan.name!, ownerId: ownerId ?? undefined, customData: set }
        const prepared = await prepare(() => this.customers.prepareCreateForTransaction(user, dto))
        const result = await this.prisma.client.transaction(async (tx) => {
          const customer = await this.customers.createPreparedInTransaction(
            user,
            dto,
            prepared,
            tx,
            perf,
          )
          await perf.measure('notification_enqueue', () =>
            this.notificationOutbox.enqueue(
              tx,
              externalEventNotificationIntent(
                notificationContext,
                'CUSTOMER_ADD',
                prepared.owner?.id,
                customer.name,
                String(customer.id),
              ),
            ),
          )
          const inbox = await commit(tx, 'CUSTOMER', String(customer.id), String(customer.id))
          return { inbox }
        })
        return this.successResponse(result.inbox, false)
      }
      const prepared = await perf.measure('business_prepare', () =>
        prepare(() =>
          this.leads.prepareExternalLeadCreation(
            user,
            {
              name: plan.name!,
              contactName: systemFieldUpdates.contact,
              phone: systemFieldUpdates.phone,
              ownerId: ownerId ?? undefined,
              customData: set,
              ...(poolId ? { toPool: true, poolId } : {}),
            },
            perf,
          ),
        ),
      )
      const entered = perf.begin('transaction_enter')
      const result = await perf.measure('transaction', () =>
        this.prisma.client.transaction(async (tx) => {
          entered()
          const lead = await perf.measure('business_write', () =>
            this.leads.createPreparedExternalLeadInTransaction(user, prepared, tx, perf),
          )
          await perf.measure('notification_enqueue', () =>
            this.notificationOutbox.enqueue(
              tx,
              externalEventNotificationIntent(
                notificationContext,
                'CLUE_ADD',
                prepared.owner?.id,
                lead.name,
                String(lead.id),
              ),
            ),
          )
          const inbox = await perf.measure('inbox_commit', () =>
            commit(tx, 'LEAD', String(lead.id), null),
          )
          return { inbox }
        }),
      )
      return this.successResponse(result.inbox, false)
    }

    throw new BadRequestException('不支持的外部事件业务动作')
  }

  private async executePaymentSync(
    user: AuthUser,
    template: ExternalEventTemplateVO,
    data: Record<string, unknown>,
    inboxId: string,
    attempts: number,
    requestHash: string,
    audit: ExternalEventAudit,
  ) {
    if (!this.templates) throw new BadRequestException('配置服务不可用')
    const configuredFlow = template.config.flow
    if (configuredFlow?.action !== 'upsertCustomer' || !configuredFlow.identity) {
      throw new BadRequestException('当前事件不是有效的缴费成功同步流程')
    }
    const rawName = data[configuredFlow.nameExternalKey ?? '']
    const rawPhone = data[configuredFlow.identity.phoneExternalKey]
    if (typeof rawName !== 'string' || !rawName.trim())
      throw new BadRequestException(`缺少外部事件参数：${configuredFlow.nameExternalKey}`)
    if (typeof rawPhone !== 'string' || !rawPhone.trim())
      throw new BadRequestException(`缺少外部事件参数：${configuredFlow.identity.phoneExternalKey}`)

    // Different payment orders for the same student can arrive concurrently. Serialize by
    // tenant + normalized name + phone, then resolve again while holding the transaction lock.
    const identityLock = `external-event:customer-upsert:${user.tenantId}:${JSON.stringify([
      rawName.trim(),
      rawPhone.trim(),
    ])}`
    const outcome = await this.prisma.client.transaction(async (tx) => {
      await acquirePoolTransactionLocksPrisma(this.prisma.client, tx, [identityLock])
      const plan = await this.templates!.prepareFlow(user, template, data)
      if (plan.flow.action !== 'upsertCustomer')
        throw new BadRequestException('当前事件不是缴费成功同步流程')

      if (plan.resolved?.kind === 'CUSTOMER') {
        const customerId = plan.resolved.customerId
        const sourceLeadId = plan.resolved.sourceLeadId
        const prepared = await this.customers.prepareExternalEventDynamicFieldUpdate(
          user,
          customerId,
          plan.set,
        )
        const updated =
          await this.customers.applyPreparedExternalEventDynamicFieldUpdateInTransaction(
            user,
            prepared,
            tx,
          )
        const inbox = await this.markSuccessInTransaction(tx, {
          inboxId,
          attempts,
          requestHash,
          resolvedType: sourceLeadId ? 'LEAD' : 'CUSTOMER',
          resolvedId: sourceLeadId ?? customerId,
          customerId,
          audit: { ...audit, businessAction: 'paymentSync:updateCustomer' },
          resultDetails: {
            branch: 'customer-found',
            action: 'update-customer',
            releasedFromCustomerPool: updated.releasedFromPool,
          },
        })
        return { kind: 'update' as const, inbox, prepared }
      }

      if (plan.resolved?.kind === 'LEAD') {
        if (!hasPermission(user.permissions, 'lead:convert'))
          throw new ForbiddenException('外部事件调用账号缺少线索转化权限')
        const leadId = plan.resolved.leadId
        const prepared = await this.leads.prepareResolvedLeadConversion(
          user,
          leadId,
          plan.set,
          undefined,
          true,
        )
        const converted = await this.leads.convertResolvedLeadInTransaction(user, prepared, tx)
        const inbox = await this.markSuccessInTransaction(tx, {
          inboxId,
          attempts,
          requestHash,
          resolvedType: 'LEAD',
          resolvedId: leadId,
          customerId: converted.customerId,
          audit: { ...audit, businessAction: 'paymentSync:convertLead' },
          resultDetails: {
            branch: 'lead-found',
            action: 'convert-lead-to-customer',
            ownerId: prepared.customerPrepared.owner?.id ?? null,
          },
        })
        return { kind: 'convert' as const, inbox, prepared, converted }
      }

      throw new NotFoundException({
        code: 'PAYMENT_TARGET_NOT_FOUND',
        message: '未匹配到现有客户或线索；缴费事件未执行，也不会新建客户',
      })
    })

    if (outcome.kind === 'convert') {
      await this.leads
        .notifyResolvedLeadConversion(user, outcome.prepared, outcome.converted)
        .catch((error: unknown) =>
          this.logger.warn(`外部事件线索转客户通知失败 inbox=${inboxId}: ${String(error)}`),
        )
    } else if (outcome.kind === 'update' && outcome.prepared.hasChanges) {
      await this.customers
        .notifyExternalEventCustomerUpdated(
          user,
          outcome.prepared.existing.id,
          outcome.prepared.existing.name,
          outcome.prepared.existing.owner,
        )
        .catch((error: unknown) =>
          this.logger.warn(`外部缴费事件更新客户通知失败 inbox=${inboxId}: ${String(error)}`),
        )
    }
    return this.successResponse(outcome.inbox, false)
  }

  private async claimInbox(
    user: AuthUser,
    source: string,
    externalEventId: string,
    requestHash: string,
    eventType?: string,
    insertFirst = false,
  ) {
    const scope = {
      organizationId: user.tenantId,
      source,
      externalEventId,
    }
    // Fresh create/convert events need only the unique INSERT. On conflict, read
    // the existing row and keep the same hash, replay, stale and CAS checks.
    if (!insertFirst) {
      const existing = await this.prisma.client.orm.public.ExternalEventInbox.where(scope).first()
      if (existing) return this.claimExisting(existing, user.id, requestHash)
    }

    const now = nowInstant()
    try {
      const row = await this.prisma.client.orm.public.ExternalEventInbox.create({
        ...scope,
        requestHash,
        eventType: eventType ?? null,
        apiKeyUserId: user.id,
        status: 'PROCESSING',
        startedAt: now,
        updatedAt: now,
      })
      return { row, replayed: false }
    } catch (error) {
      if ((error as { sqlState?: string } | null)?.sqlState !== '23505') throw error
      const raced = await this.prisma.client.orm.public.ExternalEventInbox.where(scope).first()
      if (!raced) throw error
      return this.claimExisting(raced, user.id, requestHash)
    }
  }

  private async claimExisting(existing: InboxClaimRow, userId: string, requestHash: string) {
    if (existing.requestHash !== requestHash) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: '同一 externalEventId 已用于不同请求内容',
      })
    }
    if (existing.status === 'SUCCESS') return { row: existing, replayed: true }

    const now = nowInstant()
    const stale =
      existing.status === 'PROCESSING' &&
      now.epochMilliseconds - existing.updatedAt.epochMilliseconds >= PROCESSING_STALE_MS
    if (existing.status === 'PROCESSING' && !stale) {
      throw new ConflictException({
        code: 'EVENT_PROCESSING',
        message: '该外部事件正在处理，请稍后重试',
      })
    }

    const claimed = await this.prisma.client.orm.public.ExternalEventInbox.where({
      id: existing.id,
      status: existing.status,
      updatedAt: existing.updatedAt,
      attempts: existing.attempts,
    }).updateAndCount({
      status: 'PROCESSING',
      apiKeyUserId: userId,
      attempts: existing.attempts + 1,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      errorCode: null,
      errorMessage: null,
    })
    if (claimed !== 1) {
      throw new ConflictException({
        code: 'EVENT_PROCESSING',
        message: '该外部事件已被其它请求抢占处理',
      })
    }
    // Return this claim's generation, not a subsequent read that could observe
    // another attempt. Only the affected row count establishes ownership.
    return {
      row: { ...existing, status: 'PROCESSING', attempts: existing.attempts + 1, updatedAt: now },
      replayed: false,
    }
  }

  private async markSuccessInTransaction(
    tx: PrismaTransaction,
    input: {
      inboxId: string
      attempts: number
      requestHash: string
      resolvedType: 'CUSTOMER' | 'LEAD'
      resolvedId: string
      customerId: string | null
      audit: ExternalEventAudit
      resultDetails?: Record<string, unknown>
    },
  ) {
    const now = nowInstant()
    const updated = await tx.orm.public.ExternalEventInbox.where({
      id: input.inboxId,
      status: 'PROCESSING',
      requestHash: input.requestHash,
      attempts: input.attempts,
    }).updateAndCount({
      status: 'SUCCESS',
      resolvedType: input.resolvedType,
      resolvedId: input.resolvedId,
      customerId: input.customerId,
      completedAt: now,
      updatedAt: now,
      errorCode: null,
      errorMessage: null,
    })
    if (updated !== 1) {
      throw new ConflictException({
        code: 'EVENT_STATE_CHANGED',
        message: '外部事件处理状态已变化，请重新请求',
      })
    }
    // CRM write, inbox SUCCESS and operation audit are committed as one transaction.
    await this.writeAudit(tx, input.audit, {
      status: 'SUCCESS',
      inboxId: input.inboxId,
      resolvedType: input.resolvedType,
      resolvedId: input.resolvedId,
      customerId: input.customerId,
      resultDetails: input.resultDetails,
    })
    return {
      id: input.inboxId,
      source: input.audit.source,
      externalEventId: input.audit.externalEventId,
      resolvedType: input.resolvedType,
      resolvedId: input.resolvedId,
      customerId: input.customerId,
      attempts: input.attempts,
    }
  }

  private async markFailed(
    audit: ExternalEventAudit,
    inboxId: string,
    attempts: number,
    requestHash: string,
    error: unknown,
  ) {
    const now = nowInstant()
    const detail = this.errorDetail(error)
    await this.prisma.client.transaction(async (tx) => {
      const updated = await tx.orm.public.ExternalEventInbox.where({
        id: inboxId,
        status: 'PROCESSING',
        requestHash,
        attempts,
      }).updateAndCount({
        status: 'FAILED',
        completedAt: now,
        updatedAt: now,
        errorCode: detail.code.slice(0, 100),
        errorMessage: detail.message.slice(0, 2_000),
      })
      if (updated !== 1) return
      await this.writeAudit(tx, audit, {
        status: 'FAILED',
        inboxId,
        errorCode: detail.code,
      })
    })
  }

  private async recordReplayed(audit: ExternalEventAudit, inbox: InboxClaimRow) {
    await this.prisma.client.transaction(async (tx) => {
      await this.writeAudit(tx, audit, {
        status: 'REPLAYED',
        inboxId: inbox.id,
        resolvedType: inbox.resolvedType,
        resolvedId: inbox.resolvedId,
        customerId: inbox.customerId,
      })
    })
  }

  private async writeAudit(
    tx: PrismaTransaction,
    audit: ExternalEventAudit,
    result: {
      status: 'SUCCESS' | 'FAILED' | 'REPLAYED'
      inboxId: string
      resolvedType?: string | null
      resolvedId?: string | null
      customerId?: string | null
      errorCode?: string
      resultDetails?: Record<string, unknown>
    },
  ) {
    const { user, source, externalEventId, eventType, businessAction, request, requestMeta } = audit
    const log = await tx.orm.public.OperationLogs.create({
      tenantId: user.tenantId,
      userId: user.id,
      userName: user.name,
      module: 'externalEvent',
      action:
        result.status === 'SUCCESS'
          ? 'execute'
          : result.status === 'FAILED'
            ? 'executeFailed'
            : 'executeReplay',
      targetId: result.resolvedId ?? result.inboxId,
      targetName: `${eventType} · ${source}`,
      ip: requestMeta?.ip ?? null,
    })
    // Record sanitized request parameters; never persist API credentials or authorization headers.
    await tx.orm.public.OperationLogBlobs.create({
      operationLogId: log.id,
      detail: jsonValue({
        status: result.status,
        source,
        eventType,
        externalEventId,
        businessAction,
        request,
        apiKeyUserId: user.id,
        accessKeySuffix: requestMeta?.accessKey?.slice(-6) ?? null,
        inboxId: result.inboxId,
        resolvedType: result.resolvedType ?? null,
        resolvedId: result.resolvedId ?? null,
        customerId: result.customerId ?? null,
        errorCode: result.errorCode ?? null,
        resultDetails: result.resultDetails ?? null,
      }),
    })
  }

  private errorDetail(error: unknown): { code: string; message: string } {
    if (error instanceof HttpException) {
      const response = error.getResponse()
      if (response && typeof response === 'object' && !Array.isArray(response)) {
        const body = response as { code?: unknown; message?: unknown }
        return {
          code:
            typeof body.code === 'string' && body.code ? body.code : `HTTP_${error.getStatus()}`,
          message: typeof body.message === 'string' && body.message ? body.message : error.message,
        }
      }
      return { code: `HTTP_${error.getStatus()}`, message: error.message }
    }
    return {
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  private successResponse(
    row: {
      source: string
      externalEventId: string
      resolvedType: string | null
      resolvedId: string | null
      customerId: string | null
      attempts: number
    },
    replayed: boolean,
  ) {
    return {
      status: 'SUCCESS' as const,
      source: row.source,
      externalEventId: row.externalEventId,
      resolvedType: row.resolvedType,
      resolvedId: row.resolvedId,
      customerId: row.customerId,
      attempts: row.attempts,
      replayed,
    }
  }

  /** Omitted event IDs are per-request; callers requiring reliable retries should supply a stable key. */
  private resolveExternalEventId(value?: string): string {
    if (value === undefined || value === null) return `auto-${randomUUID()}`
    if (!value.trim())
      throw new BadRequestException('externalEventId 不能为空字符串；不需要时请省略')
    return value.trim()
  }

  private requestHash(where: Record<string, unknown>, set: Record<string, unknown>): string {
    const canonical = JSON.stringify(this.canonicalize({ where, set }))
    return createHash('sha256').update(canonical).digest('hex')
  }

  private canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => this.canonicalize(item))
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, this.canonicalize(item)]),
      )
    }
    return value
  }
}
