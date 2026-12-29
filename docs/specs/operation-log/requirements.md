# Operation Log 需求

## 1. 定位

Operation Log 是当前系统的审计基础能力，负责请求级操作摘要、字段变更详情、真实客户端 IP、租户级保留策略、自动/手工清理以及管理员日志查询。PostgreSQL 是审计真相源，不把操作日志外移到 Redis。

## 2. 写入

- `@LogOperation` 记录 tenant、操作者、module、action、target、IP、时间等摘要。
- 字段级 before/after、错误详情等大 JSON 写入一对一 Blob，不放回主表分页读取。
- `BusinessChangeLogService` 统一生成字段 diff；普通无详情操作不创建空 Blob。
- 操作日志、事件日志（均使用 OperationLogs）、登录日志（LoginLogs）和第三方投递日志（MessageDeliveries）分别设置保留策略和清理状态。清理其中一类不会影响其他分类。

## 3. 客户端 IP

- 业务代码只使用 Nest/Express 已解析的 `request.ip / @Ip()`，不自行解析原始 X-Forwarded-For。
- `TRUST_PROXY_HOPS` 明确配置受控代理层数；非法值启动失败。
- 根目录 Compose 的 Web 直连 API 默认 1 hop；若前面还有 1Panel/Nginx 等受控代理，由部署环境按真实可信代理层数调整。
- IPv4-mapped IPv6 统一规范化为 IPv4 文本。
- 密码登录、Provider 登录和 OperationLog 共用同一 IP 规范化逻辑。

## 4. 列表与详情

- `GET /logs/operations` 只读取轻量摘要，不 join Blob。
- `GET /logs/operations/:id` 按 tenant + id 读取摘要和扩展详情。
- 跨租户日志 ID 返回 404。
- Web 日志列表按需打开详情，不预加载大 JSON。
- 在「系统日志 → 投递日志」查看本组织所有接收人的系统消息、企业微信、钉钉、飞书记录。支持按渠道、状态、场景和关键词筛选，可查看保存的标题、正文、接收人、时间及结果。
- 站内消息展示已读状态。第三方渠道的发送成功表示渠道接口接受请求，无法据此判断成员已读。聚合消息按实际发出的摘要展示。

## 5. Retention

- 管理或运维人员在各分类的「日志策略」中直接设置永久保留或 30～3650 天。页面只展示当前策略和最近清理情况。
- 第三方投递默认永久保留，三个渠道共用策略。其余分类未设置时沿用原有的 `OPERATION_LOG_RETENTION_DAYS`，缺省 180 天。
- batchSize/maxBatches/Cron 时间仍属于运维安全参数，不开放给租户 UI。

## 6. 自动清理

- 每日自动清理由 `DistributedCoordinatorService.runScheduledOnce(...,'DAILY')` 去重。
- 每个租户按 operation、event、login、delivery 分别计算保留期限。永久保留只跳过该类别。
- 未解析出租户的登录失败记录按部署默认保留期在每日任务中清理，不适用任何单个租户的手动清理。
- 按各类 createdAt 分别执行有界批量删除，操作和事件按 module 隔离。每类各有批次限制。
- 第三方投递仅清理创建和最后更新均已过期的 SUCCEEDED、DEAD 记录。保留未归档聚合批次的投递记录、所有未完成任务和员工站内消息。
- Blob 依赖 FK cascade 随主日志删除。
- 一个租户清理失败只记录错误并继续其它租户。

## 7. 手工管理

- “清理过期日志”只清理当前租户当前分类下超过有效保留期的记录。
- 操作日志与事件日志分别支持单独清空。登录日志和投递日志仅支持过期清理。
- 两个动作使用不同 API、按钮和确认文案。
- 全量清空要求 `system:log:update`，前端必须危险级二次确认并要求输入 `清空`。
- 全量清空接口本身不写新的 OperationLog，否则会破坏“清空全部”语义。
- 清理接口只返回当前分类删除数量，并更新该分类专属清理状态。

## 8. Docker 运行日志

- 长期容器统一使用 json-file rotation，默认 `20m × 5`。
- migrate 是一次性 job，不要求长期轮转策略。
- Docker stdout/stderr 轮转与数据库 OperationLog 是不同层次，不能互相替代。

## 9. 权限与验收

- `system:log` 允许读取日志列表、消息正文、详情及策略。重试第三方投递还需 `system:message:update`。
- `system:log:update`：策略修改、过期清理和全量清空。
- 策略修改与手工过期清理进入操作日志；全量清空除外。
- 验收覆盖 tenant 隔离、Blob 分离、retention、permanent、批次上限、DAILY coordination、clear-all 和真实 proxy IP。
