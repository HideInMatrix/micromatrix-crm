# Operation Log 设计

## 1. 数据模型

```text
OperationLog
  id / tenantId / userId / userName
  module / action / targetId / targetName
  ip / createdAt
  └── OperationLogBlob(detail JSON)

OperationLogSetting
  tenantId
  retentionDays / loginRetentionDays / eventRetentionDays / deliveryRetentionDays
  各分类独立的最近清理时间、条数和触发方式
```

OperationLog 主表只保留列表字段；Blob 通过 operationLogId 一对一并 ON DELETE CASCADE。

保留天数以 0 表示永久。API 返回当前有效的 retentionDays、permanent 和最近清理信息。投递分类初始值为 0。

## 2. IP 链路

```text
client
  -> controlled Nginx proxy/proxies
  -> Express trust proxy hops
  -> request.ip
  -> normalizeClientIp()
  -> LoginLog / OperationLog
```

客户端自己提交的 forwarding header 不能绕过受控 hop 数。

## 3. 写入

普通 interceptor 只 create OperationLog 摘要。字段差异使用 nested write 同时创建 Blob，确保摘要和详情原子落库。

## 4. 读取

列表使用显式 select，只取摘要字段。详情接口先以 tenant+id 查父日志，再读取 Blob。这样分页列表不会因为大量 before/after JSON 放大 I/O。

`GET /message-deliveries` 在两个来源分别限定当前组织，合并 notifications 和 message_deliveries，按创建时间、ID 和渠道稳定分页。接收人名称只关联本组织用户。站内消息直接读取现存通知，已撤回的消息不会单独存档。

## 5. Cleanup

每日定时清理任务通过 DistributedCoordinator 执行：

```text
runScheduledOnce('operation-log-cleanup','DAILY')
  -> tenants
  -> effective retention
  -> four category-specific retention policies
  -> bounded operation, event, login and delivery log cleanup
  -> update cleanup metadata separately for each category
  -> null-tenant login logs cleanup (deployment default)
```

Redis unavailable 时使用 PostgreSQL advisory fallback。`operation_logs(createdAt)` 独立索引用于跨租户时间扫描，tenant+createdAt 索引继续服务列表。

## 6. Manual actions

`POST /logs/cleanup` 执行 retention cleanup。

`POST /logs/clear-all` 仅清空当前组织所选的操作日志或事件日志。不挂 `@LogOperation`，避免清空后又生成一条新日志。

## 7. Web

`/system/logs` 下提供操作日志、登录日志、事件日志和投递日志。投递日志入口为 `/system/logs/deliveries`，其保留策略仅管理第三方渠道。清理时用 `FOR UPDATE SKIP LOCKED` 避开正在重试的记录，并保留未归档聚合批次引用的消息。

清理过期与清空全部必须有视觉和文案区分，永久保留模式必须显示容量增长风险。

## 8. 容器日志

Compose 使用 logging anchor 给 PostgreSQL、Redis、API、worker、web 配置 json-file max-size/max-file。该策略只限制宿主机 Docker 日志文件，不改变应用审计数据。

## 9. 维护规则

- OperationLogs 与 LoginLogs 不合并数据表；操作日志与事件日志通过 module 进行清理和清空隔离。四个保留期限独立配置，清空其中一类不会影响其他日志。
- 不做无 tenantId 的 clear-all。
- 不把详情重新塞回分页 VO。
- 如果未来接入 Loki/ELK/OTel，它们只能作为外部可观测补充，不替代 PostgreSQL 审计事实。
