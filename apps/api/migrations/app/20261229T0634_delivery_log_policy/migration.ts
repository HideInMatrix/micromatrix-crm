#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/520d73aeec891bd62b17db59a4c6f704029dea1c662671f45cd67f6ba258d9cb/contract';
import endContract from '../../snapshots/520d73aeec891bd62b17db59a4c6f704029dea1c662671f45cd67f6ba258d9cb/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/d42f976229912985a97851f800785770ca8d00dab8243e56e5466526e1030df5/contract';
import startContract from '../../snapshots/d42f976229912985a97851f800785770ca8d00dab8243e56e5466526e1030df5/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col, lit } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'operation_log_settings',
        column: col('deliveryLastCleanupAt', 'timestamptz(3)', {
          codecRef: { codecId: 'pg/timestamptz-temporal@1', typeParams: { precision: 3 } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'operation_log_settings',
        column: col('deliveryLastCleanupDeleted', 'int4', {
          notNull: true,
          default: lit(0),
          codecRef: { codecId: 'pg/int4@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'operation_log_settings',
        column: col('deliveryLastCleanupSource', '"OperationLogCleanupSource"', {
          codecRef: { codecId: 'pg/enum@1', typeParams: { typeName: 'OperationLogCleanupSource' } },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'operation_log_settings',
        column: col('deliveryRetentionDays', 'int4', {
          notNull: true,
          default: lit(0),
          codecRef: { codecId: 'pg/int4@1' },
        }),
      }),
      this.addCheckConstraint({
        schema: 'public',
        table: 'operation_log_settings',
        constraint: 'operation_log_settings_delivery_retention_rule_16e35ebd',
        expression: '"deliveryRetentionDays" = 0 OR "deliveryRetentionDays" BETWEEN 30 AND 3650',
      }),
      this.createIndex({
        schema: 'public',
        table: 'message_deliveries',
        index: 'message_deliveries_tenant_created_id_idx',
        columns: ['tenantId', 'createdAt', 'id'],
      }),
      this.createIndex({
        schema: 'public',
        table: 'notifications',
        index: 'notifications_tenant_created_id_idx',
        columns: ['tenantId', 'createdAt', 'id'],
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
