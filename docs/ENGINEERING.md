# 嫁衣接力 · 工程规格 v1.0

> 配套 [PRD](PRD.md)。本文定义第一版开发基线；不是已实现的接口说明。
> 任何支付渠道和法律规则的真实接入条件，以 PRD 的上线门禁为准。

## 1. 技术方案与仓库组织

### 1.1 默认实现方案

沿用已有 React + Vite 前端，不重写成另一套展示项目。新增 TypeScript 服务端、PostgreSQL 数据库与对象存储。业务状态和权限在服务端实现；前端通过 API 读写。数据库承担并发占用和资金分配的最终约束。

| 层 | 默认选择 | 约束 |
|---|---|---|
| 用户前端 | 现有 React/Vite，逐步转 TypeScript；React Router | 保留已选视觉和现有素材；现有 hash 链接跳转到对应新路由 |
| 后台前端 | 同一应用 `/admin`，独立布局和权限加载 | 普通用户不能下载私密业务数据后靠前端隐藏 |
| 服务端 | Node.js LTS + TypeScript + Express | 实施时锁定受支持版本与 lockfile；统一校验、鉴权、错误处理 |
| 数据库 | PostgreSQL，迁移由 SQL 文件管理；使用 `pg` | 不用 SQLite 代替生产并发验收；原始 SQL 均参数化 |
| 请求校验 | Zod，共享枚举和 DTO schema | 不把数据库原始对象直接当 API 返回 |
| 任务 | PostgreSQL outbox + 可重试 worker | 第一版不引入 Redis 作为订单/库存的唯一事实来源 |
| 文件 | 本地开发文件适配器；生产 S3 兼容对象存储 | 公开成品图与私密证据分桶或分权限；不依赖服务容器临时磁盘 |
| 登录 | SMS 适配器 + 数据库会话 | 生产验证码仅供应商下发；不硬编码通用验证码 |
| 支付 | 统一 provider 接口，第一生产渠道按商户资质确定 | mock 与 live 明确隔离；禁止未经核实的代收代付 |
| 端到端测试 | 浏览器自动化 + HTTP 集成测试 | 并发和账本测试使用真实 PostgreSQL 事务 |
| 部署 | 同源反向代理：静态前端、`/api` 服务、worker | 数据库和对象存储独立持久化；Sites 静态部署本身不提供这些能力 |

允许开发 Agent 提出技术替换，但需说明原因、对现有设计与事务约束的影响，并更新本文。不能以换框架代替业务实现。当前模板的 `.openai/hosting.json`、`worker/index.js`、打包脚本和 Sites 测试保留；若实际部署不用 Sites，不应误称模板 worker 已具备后台能力。

建议结构：

```text
website/                   现有应用，保留
  src/pages/ components/ api/ features/
server/
  src/http/                路由、鉴权、DTO 与错误映射
  src/domain/              订单/档期/资金规则，纯规则尽量与渠道解耦
  src/services/            事务用例
  src/repositories/        参数化数据库操作
  src/providers/           sms/payment/storage/delivery 适配器
  src/workers/             定时任务、outbox、对账
  migrations/              按序可追踪迁移
  tests/                   单元及数据库集成测试
shared/                    枚举、API schema、日期与金额格式协议
infra/                     本地数据库、部署示例、备份恢复脚本
scripts/                   受控种子、首次管理员创建
.env.example               字段说明，不含真实密钥
```

### 1.2 环境隔离

- `APP_ENV=development|test|staging|production` 与 `PAYMENT_MODE=mock|live` 分离，但 production 强制 live，且所有上线开关均已签核才开放申请。
- staging 的模拟交易带明显标识，订单号带测试环境前缀，使用独立数据库、对象桶和渠道配置。
- `SMS_PROVIDER=mock` 仅可用于本机/受控测试环境；测试验证码通过开发专用受控通道获取，禁止在公共 API 响应、生产日志中输出。
- mock 支付“成功/失败/迟付/退款失败”控制接口仅在测试环境注册，不是一个隐藏但生产可访问的路由。
- 缺少支付配置时页面显示服务暂未开放，不能静默 fallback 到 mock。
- production 启动时验证密钥、HTTPS、公私有桶、管理员第二因素、数据库迁移版本、支付/短信模式；失败则拒绝启动或关闭收款能力并报警。

## 2. 跨层统一约定

### 2.1 类型和时间

- ID：UUID；外部订单号另生成不可枚举的业务号，如 `JY202612A7K9X2`，不能把数据库序号暴露为授权依据。
- 金额：`*_fen`，非负安全整数；API 与数据库均以分为单位，前端显示元。字段 `currency` 固定 `CNY`。
- 日期：`YYYY-MM-DD`，业务日期采用 Asia/Shanghai；时间戳采用 UTC `timestamptz`，API ISO 8601 带 `Z`。
- 区间：`[start_date, end_date_exclusive)`；相邻区间不冲突，半开区间规则适用于查询、索引、UI和测试。
- 并发版本：需编辑的聚合根都有 `version bigint`，成功修改后 +1；用户动作带 `expectedVersion`，冲突返回 `409 VERSION_CONFLICT` 和当前版本。
- 可空与省略：PATCH 中省略代表不修改，`null` 只允许清除 schema 明确可空的字段；不能把空字符串转换成金额 0。
- 文字：服务端 trim，长度按 Unicode 字符计，拒绝控制字符；允许正常标点和换行；不接受 HTML 富文本。

### 2.2 响应协议

成功：

```json
{
  "data": { "id": "uuid", "version": 3 },
  "meta": { "requestId": "req_uuid", "serverTime": "2026-10-24T08:00:00Z" }
}
```

错误：

```json
{
  "error": {
    "code": "AVAILABILITY_CONFLICT",
    "message": "所选档期已被占用，请重新选择。",
    "fieldErrors": { "useStart": "包含运输和清洗缓冲后发生冲突" },
    "retryable": false
  },
  "meta": { "requestId": "req_uuid", "serverTime": "2026-10-24T08:00:00Z" }
}
```

列表使用游标分页：`?cursor=opaque&limit=20`；响应 `data.items`、`data.nextCursor`，无下一页为 null；限制 `1..50`。目录默认 12，其余默认 20。排序稳定并带唯一 ID 作为第二排序键。

HTTP：创建 201；读取/动作成功 200；无返回内容删除 204；参数错误 422；未登录 401；角色不符 403；资源不存在或用户无权知道其存在 404；冲突 409；频控 429；外部能力暂不可用 503。错误不返回 SQL、堆栈、密钥或第三方原始错误全文。

### 2.3 幂等与并发

- 创建订单、批准/拒绝、取消、确认、发货、交接、验收、争议方案确认、退款/结算动作必须有 `Idempotency-Key`（客户端 UUID）。
- 幂等范围为 `actor + method + route + key`；保存请求摘要和结果。相同键不同 body 返回 `409 IDEMPOTENCY_KEY_REUSED`。
- 一般动作键至少保留 7 天，资金业务单号唯一性永久跟随财务记录，不能因幂等缓存过期重复退款。
- 通知回调以渠道事件唯一标识和业务单号去重；如果渠道没有事件 ID，以渠道+交易+事件类型+状态版本/内容摘要构造去重键。
- 危险事务锁定顺序统一：`dress → order → payment → fund allocation/refund`；涉及多条同类记录按 ID 排序，避免死锁。收到死锁/序列化失败按限次策略重试整个事务。
- 更新状态、建立资金分配、写审计和 outbox 必须在同一事务提交；外部 HTTP 调用不占用长数据库事务。

## 3. 数据模型

所有主要表包含 `id uuid PK`、`created_at`、`updated_at`；业务历史、账本和审计以追加记录为主。以下列出核心列、约束和访问规则。生产迁移需显式外键/索引/检查约束，不能仅有 ORM 类型。

### 3.1 账号和隐私

| 表 | 核心字段 | 约束/用途 |
|---|---|---|
| `users` | phone_ciphertext, phone_lookup_hmac, nickname, avatar_asset_id, city_code, adult_declared_at, status, version | phone_lookup_hmac 唯一；status ACTIVE/RESTRICTED/DELETION_PENDING/ANONYMIZED |
| `otp_challenges` | phone_lookup_hmac, code_hash, purpose, expires_at, attempts, consumed_at, delivery_status | 不存明文码；一次使用；原子增加次数 |
| `sessions` | user_id, token_hash, expires_at, absolute_expires_at, revoked_at, last_seen_at, device_label | 仅存令牌摘要；生产 Cookie secure/httpOnly |
| `staff_roles` | user_id, role, granted_by, granted_at, revoked_at | REVIEWER/SUPPORT/FINANCE/SUPER_ADMIN；权限可组合，资金/本人回避独立校验 |
| `staff_mfa` | user_id, encrypted_secret, verified_at, recovery_code_hashes | 登录后台必须验证第二因素 |
| `addresses` | user_id, recipient_ciphertext, phone_ciphertext, province/city/district_code, detail_ciphertext, is_default, version | 每用户最多 10 条；部分唯一索引保证一个默认地址 |
| `consents` | user_id, document_type, document_version, accepted_at, context, order_id nullable | 不可覆盖旧同意记录；订单规则单独绑定 |
| `account_requests` | user_id, type, state, reason, reviewed_by, resolution | 换号恢复/注销；有存量义务时阻止完成注销但保留申请 |

手机号查找使用专用密钥 HMAC，不用可枚举普通 SHA(phone)。加密主密钥放密钥管理/环境机密，不与数据库备份同处。令牌使用足够随机性，禁止手机号作为会话 ID。

### 3.2 礼服与文件

| 表 | 核心字段 | 约束/用途 |
|---|---|---|
| `dresses` | owner_id, approved_revision_id, draft_revision_id, accepting_requests, physical_state, archived_at, version | physical_state READY/IN_CIRCULATION/CLEANING/QUARANTINED/RETIRED；同一实物一个 ID |
| `dress_revisions` | dress_id, revision_no, review_state, title, category, city_code, story, size_labels, measurements_json, condition_json, accessories_json, cleaning_cap_fen, deposit_fen, agreed_value_fen, cleaning_instructions, delivery_methods, photo_asset_ids, owner_declarations, submitted_at, review_reason, reviewer_id, reviewed_at, version | `(dress_id,revision_no)` 唯一；DRAFT/PENDING/APPROVED/REJECTED；已提交版本不可原地改，编辑生成新草稿 |
| `dress_blocks` | dress_id, start_date, end_date_exclusive, reason, created_by | end > start；和有效占用冲突时禁止保存；封锁公开只返回“不可借” |
| `featured_dresses` | dress_id, sort_order, enabled, starts_at, ends_at | 只能引用已审公开可展示礼服；隐藏后自动回退通用展示 |
| `assets` | owner_id, purpose, object_key, mime_detected, bytes, width, height, sha256, state, visibility, processed_key, linked_resource_type/id | state PENDING/PROCESSING/READY/REJECTED；visibility PRIVATE/PUBLIC_DERIVATIVE；purpose DRESS/AVATAR/HANDOVER/CLEANING/DISPUTE |
| `favorites` | user_id, dress_id | 复合唯一；幂等添加/删除 |
| `content_reports` | reporter_id, dress_id nullable, order_id nullable, reason_code, text, state, assigned_to | 不向被举报人公开举报者私密信息 |

尺寸 `measurements_json` schema：`bustCm` 50–160，`waistCm` 40–150，`lengthCm` 50–250，`heightMinCm` 120–210，`heightMaxCm` 120–210 且 ≥min；`hipCm` 可选 50–180；均允许 1 位小数；`adjustable` 布尔和 `adjustmentNote` ≤200 字。数值范围用于纠错，特殊尺寸可转人工评估，不能暗中截断。

`condition_json`：`purchaseYear` 1990..当前年、`priorUseCount` 0..999、`conditionLevel` EXCELLENT/GOOD/FAIR、`hasDefects`、`defectDescription` ≤1,000 字、`defectAssetIds`。配件数组每项 `key,name,quantity,condition,photoAssetId?`，最多 20 项，quantity 1..20，key 在版本内稳定唯一。

### 3.3 订单与库存

| 表 | 核心字段 | 约束/用途 |
|---|---|---|
| `orders` | order_no, borrower_id, owner_id, dress_id, dress_revision_id, state, version, requested_at, review_expires_at, hold_expires_at, use_start, use_end, occupied_start, occupied_end_exclusive, dispatch_by, receive_by, return_ship_by, expected_return_at, quote_snapshot_json, dress_snapshot_json, policy_snapshot_json, delivery_snapshot_ciphertext, application_text_ciphertext, optional_measurements_ciphertext, cancellation_reason, fulfilled_at, financially_closed_at | owner != borrower；日期/金额快照创建后不可变；每人同礼服一笔活动订单的部分唯一约束；活动状态为REQUESTED/AWAITING_PAYMENT/CONFIRMED/OUTBOUND/IN_USE/RETURNING/INSPECTING/CLEANING |
| `reservations` | dress_id, order_id, start_date, end_date_exclusive, state, expires_at, released_at | order_id 唯一；HOLD/CONFIRMED/ACTIVE/RELEASE_PENDING/RELEASED；有效状态区间排他 |
| `handover_events` | order_id, direction, mode, actor_id, carrier_code, tracking_no, claimed_at, verified_at, verified_by, counterpart_confirmed_at, asset_ids, note, event_type | direction OUTBOUND/RETURN；照片属本单且已完成处理；核验不覆盖历史 |
| `return_plans` | order_id, mode, carrier_code, prepaid_tracking_no, pickup_start_at, pickup_end_at, meeting_instructions_ciphertext, status, owner_confirmed_at, borrower_acknowledged_at, version | 每单当前一份，改动留order_events；DRAFT/PROVIDED/ACKNOWLEDGED；不得由借用者自行改成出借者已支付运费 |
| `order_events` | order_id, from_state, to_state, event_type, actor_type/id, reason, data_redacted, occurred_at | 追加，唯一 event key；用户可见时间线从安全投影生成 |
| `inspections` | order_id, return_received_at, deadline_at, state, inspected_by, inspected_at, asset_ids, note | 每单一条主记录；PENDING/PASSED/CLAIMED/TIMED_OUT；超时必须确认有可信收回时间 |
| `cleaning_records` | order_id, submitted_by, merchant_name, service_date, actual_fen, approved_fen, invoice_asset_ids, submission_no, state, reviewer_id, reviewed_at, correction_due_at, note, version | PENDING/APPROVED/REJECTED/EXPIRED；同一版本不得重复批准；approved_fen≤cap |

订单快照至少包含：名称、公开图衍生文件稳定引用、尺寸、配件、瑕疵、价值、清洗上限、押金、交付方法、所有者城市、日期算法配置、各期限参数、取消/争议规则版本、同意文本版本、费用计算版本。不把不断变化的礼服详情当成历史凭据。

地址快照可以在付款前通过专用接口修改，保留版本和审计；支付确认后冻结。出借者归还地址在订单确认时复制；之后如必须更改由人工协调并保留双方同意，P0 不提供自动编辑已冻结快照接口。

库存排他建议 SQL：

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE reservations
  ADD CONSTRAINT no_overlapping_reservations
  EXCLUDE USING gist (
    dress_id WITH =,
    daterange(start_date, end_date_exclusive, '[)') WITH &&
  ) WHERE (state IN ('HOLD','CONFIRMED','ACTIVE','RELEASE_PENDING'));
```

不能在部分索引中使用 `now()` 把过期保留自动视为无效；必须完成支付关闭/查询并更新保留状态。封锁日期在锁定同一 `dresses` 行的事务中检查，封锁编辑也先锁该行，避免跨表竞争。

### 3.4 支付、退款、结算和账本

| 表 | 核心字段 | 约束/用途 |
|---|---|---|
| `payments` | order_id, provider, merchant_reference, provider_transaction_id, amount_fen, currency, state, paid_at, expires_at, close_requested_at, provider_checked_at, metadata_redacted | merchant_reference 唯一；渠道交易 ID 非空时唯一；CREATED/PENDING/CLOSING/PAID/CLOSED/FAILED；同单只一笔未结束有效支付意图 |
| `payment_events` | provider, external_event_key, signature_verified, payload_digest, encrypted_payload_ref, received_at, processed_at, processing_error | 唯一渠道事件；保留最小核验材料、限制原文访问 |
| `fund_components` | payment_id, component_type, received_fen, version | CLEANING/DEPOSIT；成功支付时创建，金额之和=实收；退款不改 received_fen |
| `fund_allocations` | component_id, kind, amount_fen, state, business_ref, created_by, reason | kind REFUND/CLEANING_SETTLEMENT/COMPENSATION；state RESERVED/IN_FLIGHT/SUCCEEDED/RELEASED；同 business_ref 唯一 |
| `refunds` | order_id, payment_id, merchant_refund_no, provider_refund_id, total_fen, state, reason_code, requested_at, succeeded_at, retry_after, last_error_code, version | REQUESTED/PROCESSING/SUCCEEDED/FAILED/UNKNOWN；merchant_refund_no 唯一；按组件引用 allocation |
| `refund_items` | refund_id, allocation_id, component_type, amount_fen | 退款合计与明细相等；一 allocation 不归属两笔退款 |
| `settlements` | order_id, beneficiary_user_id, provider_reference, amount_fen, type, state, eligibility_snapshot, succeeded_at, last_error_code | CLEANING/COMPENSATION；同业务分配一笔结算；PENDING/PROCESSING/SUCCEEDED/FAILED/BLOCKED |
| `ledger_entries` | transaction_group_id, account_code, debit_fen, credit_fen, payment_id, allocation_id nullable, external_reference, event_type, created_at | 每组借贷平衡；只追加，纠错用冲正；不允许直接 UPDATE/DELETE |
| `reconciliations` | provider, business_date, state, totals_json, report_object_key, checked_by | 唯一 provider+date+run_version；差异不静默忽略 |
| `reconciliation_items` | reconciliation_id, entity_type/id, discrepancy_code, expected_fen, actual_fen, state, resolution | 差异队列和处理审计 |

资金账本为平台内部可审计记录，不等于支付账户托管资质。支付服务商允许的实际资金路径须由上线门禁确定。清洗费/赔付不能在资质不具备时偷偷改成“提现钱包”。

### 3.5 争议、任务和运营

| 表 | 核心字段 | 约束/用途 |
|---|---|---|
| `disputes` | order_id, opened_by, type, requested_fen, reserved_deposit_fen, state, opened_at, resolution_due_at, resolution, legal_hold_ref, review_due_at, version | 每单一笔未关闭资金争议；type DAMAGE/LOSS/QUALITY/DELIVERY；OPEN/NEGOTIATING/AGREED/REFUNDING/RESOLVED/EXTERNAL_HOLD |
| `dispute_evidence` | dispute_id, submitted_by, asset_ids, statement, created_at | 追加，受双方可见范围控制 |
| `dispute_proposals` | dispute_id, version_no, compensation_fen, refund_fen, rationale, borrower_accepted_at, owner_accepted_at, superseded_at | 双方确认同一版本才生效；新版本清空新版本的接受状态 |
| `notifications` | user_id, event_key, type, title, safe_body, target_path, read_at | user_id+event_key 唯一；目标仅站内 |
| `outbox` | event_key, event_type, payload, state, attempts, available_at, locked_until, last_error | 事务内写入；唯一 event_key；lease 过期可接管 |
| `scheduled_jobs` | job_key, job_type, resource_id, due_at, state, attempts, lease_until | job_key 唯一；不能只依赖内存 setTimeout |
| `audit_logs` | actor_id, action, resource_type/id, reason, before_digest, after_digest, request_id, sensitive_access, created_at | 追加，敏感读取也记录；默认无完整 PII |
| `policy_versions` | type, version, config_json, document_text, effective_at, published_by | 发布后不可修改；新订单引用当前版本 |
| `idempotency_records` | actor_scope, method, route, key, request_hash, status, response_safe_json, expires_at | 范围复合唯一；并发首次请求互斥 |
| `operational_cases` | type, resource_id, priority, state, assigned_to, due_at, resolution, resolved_at, version | 人工核验、风控、物流和账户恢复统一待办 |

索引至少覆盖：订单的 borrower/state、owner/state、dress/date、review_expires_at/state、hold_expires_at/state；通知 user/unread；任务 state/due_at；退款 state/retry_after；待审版本 state/submitted_at；审计 resource/time。敏感日志按访问权限单独查询。

## 4. 状态机与迁移要求

### 4.1 订单履约主状态

```text
REQUESTED
 ├─ 所有者拒绝 → REJECTED
 ├─ 撤回 → CANCELLED
 ├─ 申请到期 → EXPIRED
 └─ 批准并锁档 → AWAITING_PAYMENT
      ├─ 取消/到期 + 关闭确认 → CANCELLED / EXPIRED
      └─ 有效支付成功 / 零元确认 → CONFIRMED
           ├─ 未发出取消 → CANCELLED
           └─ 发出 → OUTBOUND
                └─ 可信收到 → IN_USE
                     └─ 发起归还 → RETURNING
                          └─ 可信收回 → INSPECTING
                               └─ 验收通过 / 超时 / 完整主张 → CLEANING
                                    └─ 清洗及安全检查完成 → COMPLETED
```

- 主状态描述实物流程；争议、退款、结算在独立状态轴显示。
- `COMPLETED` 表示该次履约结束，资金可能仍处理中。`financially_closed_at`需同时满足：没有未知/进行中的支付、所有实收均已合法退款或结算且available=0、没有未决争议/资金分配。零元确认订单没有实收、应付或资金争议，可在确认时设置资金结清时间；履约仍独立继续。取消/过期订单若存在迟付退款，资金结清必须等待退款成功；新发现迟付时清空原资金结清时间并追加重新打开事件。
- 已发出后的质量问题或提前归还沿 RETURNING/INSPECTING/CLEANING 处理，不把主状态改成 CANCELLED 抹掉履约事实。
- 若衣物遗失或报废无法清洗，客服在证据核验后执行“终止实物履约”：将实物 RETIRED，订单 COMPLETED，事件 `FULFILLMENT_TERMINATED`，释放未来计划区间但不自动给未来订单恢复发货；必须逐单取消/处理。赔付争议独立继续。
- 回退状态不是常规操作。错误人工确认必须追加纠正事件并由专用用例重算后续任务；不能暴露通用“设置状态”接口。

### 4.2 关键命令前置条件

| 命令 | 发起人 | 前置条件 | 同一事务内结果 |
|---|---|---|---|
| createRequest | 借用者 | 合法账号、非本人礼服、公开已审、日期/数量限制、支持交付 | REQUESTED + 三类快照 + 审核到期任务 + 通知 |
| approveRequest | 所有者 | REQUESTED 未过期、礼服允许新申请、可履约、无区间冲突 | HOLD + AWAITING_PAYMENT + 24h 截止 + outbox |
| rejectRequest | 所有者 | REQUESTED、原因存在 | REJECTED + 通知 |
| createPaymentIntent | 借用者 | AWAITING_PAYMENT、保留有效、金额>0 | 唯一支付业务号 + outbox/调用任务；返回处理中或渠道参数 |
| confirmZeroOrder | 借用者 | AWAITING_PAYMENT、总额=0、保留有效 | CONFIRMED + reservation CONFIRMED |
| applyPaidResult | 渠道处理器 | 验签、商户/交易/币种/金额核验、查询必要时补证 | payments PAID + 组件入账；未过期有效保留则确认，否则全额退款 |
| requestCancellation | 任一参与者 | 尚未发出、当前版本 | 未付款先标记取消意图并关单；付款已确认则 CANCELLED + 退款分配 + 释放保留 |
| dispatch | 所有者 | CONFIRMED、支付事实完备、照片≥3、归属正确、礼服当前实物 READY 且无另一 ACTIVE 履约 | OUTBOUND + 实物 IN_CIRCULATION + reservation ACTIVE + 交接记录 |
| acknowledgeOutbound | 借用者/核验客服 | OUTBOUND、有真实交付依据 | IN_USE + 可信时间 + 记录；问题另开运营 case/争议 |
| dispatchReturn | 借用者 | IN_USE、返程信息与照片有效 | RETURNING + 返程记录 |
| acknowledgeReturn | 所有者/核验客服 | RETURNING、可信收回证据 | INSPECTING + 48h 截止任务 |
| passInspection | 所有者/超时任务 | INSPECTING、无已生效主张，锁订单与资金 | CLEANING + 全押金退款分配 + 清洗任务 |
| openDamageClaim | 所有者 | 可信收回后48h内、证据完整、金额合法、未通过验收 | CLAIMED、CLEANING + 争议保留 + 不争议押金退款 |
| approveCleaning | 审核人员 | 凭证合法、本人回避、金额≤cap、非终结结算 | 清洗差额退款分配 + 实际清洗结算分配 + 审计 |
| markCleaningReady | 所有者，异常单需客服核验 | CLEANING、清洗完成有证据、安全检查通过、无阻止再次出借的故障 | COMPLETED + READY + 当前reservation RELEASED |
| agreeProposal | 对应双方 | 方案未过期且版本匹配、未重复分配 | 记录一方接受；双方接受后原子生成赔付/退款分配 |

`createRequest` 可对冲突日期直接返回不可用；在读取与实际批准之间仍可能冲突。批准必须重新检查数据库，不能信任申请时结果。

### 4.3 支付与关单竞争

1. 到期/取消时，订单仍保持 AWAITING_PAYMENT，记录 `close_reason` 和 `close_requested_at`，reservation 变 RELEASE_PENDING。前端显示“正在关闭并确认支付结果”。
2. 无任何已创建支付意图时可以直接终结并释放；有支付意图时先通过 provider 关单并查询。
3. 外部响应“关闭成功且未支付”后，事务中确认未被付款处理器推进，再终结订单、释放占用。
4. 若查询或回调证明付款成功：仍把真实收款入账。已请求取消、已过 hold_expires_at 或保留已释放时，终结订单并全额退款；不可恢复库存占用。
5. 若回调晚到但收到时还在保留期、订单未取消且保留有效，可以确认；付款时间不可代替当前占用有效性。若超过保留期后才确认，即使渠道 paid_at 较早也按迟付退款，避免与新订单冲突。
6. 支付事实始终能从 CLOSED/FAILED 更正为 PAID（渠道后续可靠证据），但不会因此把已取消订单复活；该纠正需事件和账本。
7. 渠道无法确认时继续保留占用并告警；不为了释放库存而猜测未支付。
8. 关单与“渠道创建支付意图”也可能竞争。开始关单后禁止新建支付意图，撤销尚未领取的创建任务；已经发出的创建请求必须先得到确定结果或按同一merchantReference查询确认，再完成关单。创建请求仍在途时，渠道暂时返回“交易不存在”不能作为安全释放依据；否则创建请求稍后成功会留下未关闭的可支付二维码。

### 4.4 实物占用超期

区间用于未来计划，实物状态用于当前发货安全。计划结束但未收回/清洗时不能把实物重置 READY。系统产生运营 case，标记所有未来已确认订单“履约有风险”，停止该实物下一次发出。若需要延长占用区间并与未来保留重叠，不应破坏数据库排他约束；保留原计划记录，以实际活动履约阻断发货并由客服处理受影响订单。不得自动删除别人的已付订单。

## 5. 资金计算、不变量与事务

### 5.1 每个组件的守恒

对每个成功付款的组件（清洗、押金）：

```text
available = received_fen
          − Σ allocation.amount_fen where state in {RESERVED, IN_FLIGHT, SUCCEEDED}
available ≥ 0
```

退款、清洗结算、赔付共享组件余额，不能各自以“实收总额”独立判断上限。`RELEASED` 是分配撤销并退回可分配余额；没有确定未执行的证据时，未知或失败不能直接 RELEASED。

- 退款成功金额 + 退款保留/处理中金额 + 结算成功/保留/处理中金额 ≤ 实收。
- 押金只能分配至退款或经授权赔付；清洗只能分配至清洗结算或退款。
- 争议的暂时保留不是转给所有者的赔付分配，可记录在 `disputes.reserved_deposit_fen`，可用退款上限还需扣除此争议保留。达成方案时在同一资金锁事务中先消费/减少争议保留，再创建赔付与退款分配。
- 确保 `有效 allocations + 未消费 dispute hold ≤ component.received_fen`。所有创建或更改争议保留、退款、赔付都必须锁同一 fund_component。
- 每单 `sum(paid payments)` 正常等于费用快照总额；意外多收必须记录并全退多收款，不能悄悄忽略。

### 5.2 账本示例

实收 328 元：借记渠道待核对资产 32,800 分；贷记待退押金负债 20,000 分、待处理清洗款负债 12,800 分。

退款/结算的 RESERVED/IN_FLIGHT 体现在 allocation，不提前当作已成功现金流。渠道确认押金退款后，借记待退押金负债 20,000 分、贷记渠道资产 20,000 分；清洗差额退款类似。清洗批准后将应结算金额从待处理款转为出借者应付款，实际结算成功后冲减应付款与渠道资产。代收模式最终账务科目需财务确认，开发的守恒和不可变事件仍然适用。

渠道手续费使用运营费用独立科目，不能从借用者应退款或所有者已批准清洗补偿中隐扣。禁止在前端按显示金额相加生成账本。

### 5.3 退款/结算故障处理

- `FAILED` 表示渠道明确失败，分配仍保留以供同一退款业务重试；只有通过明确取消该资金动作的审批用例才可释放并另行分配。
- `UNKNOWN` 表示结果不确定，必须查询；不能创建新业务号重试同一退款。
- 渠道证实 SUCCEEDED 后不可退回 PROCESSING。重复成功事件只能一组入账。
- provider 超时前可能已受理；使用相同 merchant_refund_no 查询/重试。
- 多笔退款可对应一笔付款，但每笔内部组件分配准确，累计不能超出实收；生产渠道是否允许部分、多次退款及期限需接入验收。
- 清洗/赔付结算如缺少渠道收款人认证设 BLOCKED，进入运营队列；生产前应保证试运行出借者已完成渠道要求。不能用后台“标为已打款”制造渠道事实。
- 允许外部执行凭据核验导入，但只作为经过财务核验的独立事件，不提供普通用户上传截图使账款成功的接口。

## 6. API 清单与字段契约

基础路径 `/api/v1`。下列路径均为相对路径。写操作默认需要 CSRF、防重与版本检查，匿名短信接口另有频控。所有的 `assetIds` 必须属于操作者、有权用于本资源且为 READY。

### 6.1 公共 DTO

`DressSummary`：`id,title,category,cityCode,cityName,sizeLabels,coverUrl,cleaningCapFen,depositFen,currency,acceptingRequests,availabilityLabel,owner:{nickname,completedCount},isFavorite?`。

`DressDetail`：Summary + `revisionId,photos:[{id,url,alt}],story,measurements,condition,accessories,cleaningInstructions,deliveryMethods,agreedValueFen,policyVersion,canApply,unavailableReason`。不含私密地址、电话号码和原图对象键。

`OrderSummary`：`id,orderNo,state,version,dress:{id,title,coverUrl},useStart,useEnd,role,amounts:{cleaningCapFen,depositFen,totalFen},paymentState,refundSummary,settlementSummary,nextAction,deadlineAt,riskFlags`。

`OrderDetail`：Summary + `dressSnapshot,policySnapshot,schedule,application,delivery（按权限过滤）,timeline,availableActions,returnPlan,inspection,cleaning,dispute,financialBreakdown,financiallyClosedAt`。前端可用 availableActions 渲染，但服务端命令仍重复鉴权。

### 6.2 账号、地址与通知

| 方法与路径 | 权限 | 请求 | 响应/副作用 |
|---|---|---|---|
| POST `/auth/otp` | 匿名 | phone, purpose=LOGIN/REAUTH/CHANGE_PHONE | challengeId, expiresAt, resendAt；不返回 code |
| POST `/auth/verify` | 匿名 | challengeId, code, adultDeclared, agreementVersions, nickname? | user, csrfToken；设置会话 Cookie；首次用户 nickname 必填 |
| POST `/auth/reauthenticate` | 已登录 | challengeId,code；挑战必须为REAUTH且属于当前手机号 | 更新15分钟敏感操作验证时间，不创建新账号 |
| POST `/auth/logout` | 登录 | 空 | 撤销会话、清 Cookie |
| POST `/auth/logout-all` | 登录且最近验证 | 空 | 撤销全部会话 |
| GET `/me` | 登录 | 无 | 当前用户、角色、待办数、协议补签要求 |
| PATCH `/me` | 本人 | expectedVersion, nickname?, avatarAssetId?, cityCode? | 脱敏 profile |
| GET `/me/sessions` | 本人 | 游标 | 脱敏会话列表 |
| POST `/me/phone-change` | 本人最近验证 | oldChallengeId, oldCode, newChallengeId, newCode | 原子换号，撤销旧会话，保留当前新会话 |
| POST `/me/account-requests` | 本人 | type=RECOVERY/DELETE, reason | caseId,state,blockingItems |
| GET/POST `/me/addresses` | 本人 | POST 地址字段 | 列表/新地址 |
| PATCH/DELETE `/me/addresses/:id` | 本人 | PATCH expectedVersion+变更字段 | 修改/删除；无权返回404 |
| GET `/me/notifications` | 本人 | unread?,cursor,limit | 通知分页 |
| POST `/me/notifications/:id/read` | 本人 | 空 | readAt，重复调用无副作用 |
| POST `/me/notifications/read-all` | 本人 | before=ISO时间 | 仅标记该时间前已有通知，避免吞掉并发新通知 |
| POST `/admin/auth/mfa/enroll` | 已授予员工角色且最近短信验证 | 空 | 返回一次性TOTP配置，服务端加密保存；验证前不能使用后台业务 |
| POST `/admin/auth/mfa/confirm` | 员工已登录 | code | 激活TOTP；恢复码只显示一次，服务端存摘要 |
| POST `/admin/auth/mfa/verify` | 员工已登录 | code | 建立短期 staff assurance，不替代用户会话 |

最近验证指 15 分钟内成功校验短信/第二因素，不能由前端传 `verified=true`。OTP校验必须匹配purpose、手机号和当前用户；换号挑战不能用于登录或注册。MFA重新绑定必须使用当前第二因素或双人核验的恢复流程，不能以重新调用enroll覆盖现有密钥。认证返回必须允许同一号码首次注册失败后重试，不出现半注册账号。

### 6.3 礼服、查询与文件

| 方法与路径 | 权限 | 请求 | 响应/副作用 |
|---|---|---|---|
| GET `/home` | 公开 | 无 | featuredDresses,publicConfig,howItWorks；无虚构统计 |
| GET `/dresses` | 公开 | q≤80字,category,cityCode,size,useStart/useEnd,maxCleaningFen,depositFen,deliveryMethod,sort,cursor,limit | DressSummary 分页 |
| GET `/dresses/:id` | 公开 | 无 | DressDetail 或曾经公开礼服的不可借摘要；从未公开的草稿/待审返回404 |
| GET `/dresses/:id/availability` | 公开 | from,to（最多180天）,useStart?,useEnd? | disabledRanges,serverTime,ruleVersion；选定区间时返回 computedSchedule,available |
| GET `/me/dresses` | 所有者 | reviewState?,cursor | 自己的公开和草稿版本摘要 |
| POST `/dresses` | 登录 | 空或最小草稿 title? | dressId,revisionId,version |
| GET `/dresses/:id/draft` | 所有者 | 无 | 当前草稿及版本；无草稿返回draft:null，不写入 |
| POST `/dresses/:id/draft` | 所有者 | expectedVersion | 从已审/被退回版本派生新草稿；已有草稿则返回已有草稿 |
| PATCH `/dresses/:id/draft` | 所有者 | expectedVersion,fields（BR-03） | 草稿，允许未填全，单字段仍校验类型和长度 |
| POST `/dresses/:id/submit` | 所有者 | expectedVersion,declarations,policyVersion | 校验必填全部、封存版本并进入待审 |
| POST `/dresses/:id/publication` | 所有者 | expectedVersion,acceptingRequests | 暂停/恢复；不影响已有订单 |
| POST `/dresses/:id/archive` | 所有者 | expectedVersion,reason | 无活动履约才归档，保留历史 |
| DELETE `/dresses/:id` | 所有者 | expectedVersion | 只删无历史订单草稿；其余409 |
| GET/POST `/dresses/:id/blocks` | 所有者 | POST startDate,endDateExclusive,reason | 私有封锁；冲突409 |
| DELETE `/dresses/:id/blocks/:blockId` | 所有者 | 空 | 解除个人封锁，不删除订单占用 |
| PUT/DELETE `/me/favorites/:dressId` | 登录 | 空 | 幂等收藏/取消 |
| GET `/me/favorites` | 登录 | 游标 | 收藏分页，含下架标识 |
| POST `/reports` | 登录 | dressId或orderId,reasonCode,text | 举报 caseId |
| POST `/uploads` | 登录 | purpose,originalFilename,declaredMime,bytes,resourceId? | uploadId,短时上传URL/本地上传目标,headers,expiresAt |
| POST `/uploads/:id/complete` | 拥有者 | checksum? | state=PROCESSING；服务端读取并验证真实文件 |
| GET `/uploads/:id` | 拥有者/关联有权用户 | 无 | state,variants/error；私密链接有效5分钟 |
| DELETE `/uploads/:id` | 拥有者 | 空 | 未被封存版本/订单引用才可逻辑删除 |

GET 不产生业务写入；新草稿只能通过显式 POST 创建。新礼服的首份草稿由 POST dresses 自动创建。草稿保存以 dresses.version 为并发版本，审核动作以 dress_revisions.version 为并发版本。

公开图只发布经处理、审核通过的衍生图；原始图与草稿保持私密。异步处理失败可重新上传，不允许客户端用 READY 状态替服务器决定。

### 6.4 申请、支付与订单

| 方法与路径 | 权限 | 请求 | 响应/副作用 |
|---|---|---|---|
| POST `/orders` | 借用者 | dressId,revisionId,useStart,useEnd,deliveryMethod,addressId（邮寄必填）,meetupArea?（同城必填）,applicationText,measurements?,acceptedPolicyVersion | OrderDetail；旧 revision或policy返回409并要求重看 |
| GET `/orders` | 登录 | role=borrower/owner,state?,cursor | 仅本人参与的 OrderSummary |
| GET `/orders/:id` | 参与者/有授权员工 | 无 | 按权限过滤 OrderDetail |
| PATCH `/orders/:id/delivery` | 借用者 | expectedVersion,addressId或meetupArea | 仅付款确认前；快照版本更新 |
| POST `/orders/:id/approve` | 所有者 | expectedVersion | 原子占用，失败不改变订单 |
| POST `/orders/:id/reject` | 所有者 | expectedVersion,reason（5–200字） | REJECTED |
| POST `/orders/:id/cancel` | 参与者 | expectedVersion,reasonCode,note? | 终结或 cancellationPending=true；详情带下一步 |
| POST `/orders/:id/payments` | 借用者 | expectedVersion,clientType=WEB/MOBILE_WEB/WECHAT,returnPath | paymentId,state,providerClientParams?；总额不在请求中 |
| GET `/orders/:id/payment-status` | 参与者 | 无 | 已核验状态、lastCheckedAt,retryAfterMs；必要时入队查询，不无限同步查渠道 |
| POST `/orders/:id/confirm-zero` | 借用者 | expectedVersion,acceptedPolicyVersion | CONFIRMED，不产生假交易 |
| POST `/orders/:id/dispatch` | 所有者 | expectedVersion,mode,carrierCode?,trackingNo?,assetIds,note? | OUTBOUND，快递/同城分别校验 |
| POST `/orders/:id/receive` | 借用者 | expectedVersion,assetIds,condition=OK/ISSUE,note?,issueType? | IN_USE；ISSUE同时生成case，可开质量争议 |
| PUT `/orders/:id/return-plan` | 所有者 | expectedVersion,mode,carrierCode?,prepaidTrackingNo?,pickupStartAt?,pickupEndAt?,meetingInstructions?；需IN_USE或已确认提前归还安排 | 提供返程计划并通知借用者；只记录所有者已安排信息，不自动调用承运商扣费 |
| POST `/orders/:id/return-plan/acknowledge` | 借用者 | expectedVersion,planVersion | 确认当前安排；拒绝/不便通过issues联系运营，不能默认为同意 |
| POST `/orders/:id/return` | 借用者 | expectedVersion,mode,carrierCode?,trackingNo?,assetIds,note? | RETURNING |
| POST `/orders/:id/receive-return` | 所有者 | expectedVersion,assetIds,receivedAt,evidenceId? | 收回声明；验证可信证据后 INSPECTING，否则 verificationPending=true |
| POST `/orders/:id/inspect` | 所有者 | expectedVersion,result=PASS/CLAIM,assetIds,note,claim? | PASS退押金；CLAIM必须包含完整证据与主张 |
| POST `/orders/:id/cleaning` | 所有者 | expectedVersion,merchantName,serviceDate,actualFen,invoiceAssetIds,note? | 新清洗凭证版本，PENDING |
| POST `/orders/:id/cleaning-ready` | 所有者 | expectedVersion,assetIds,safetyChecklist | 检查通过后 COMPLETED/READY；安全问题返回需客服核验 |
| GET `/orders/:id/financials` | 参与者/财务 | 无 | payments/refunds/component balances/settlements；敏感渠道信息脱敏 |
| POST `/orders/:id/issues` | 参与者 | type,statement,assetIds | 物流、质量、提前归还等运营 case，不直接扣款 |

快递 `carrierCode` 来自受支持枚举配置；`trackingNo` 6–40 位字母数字及允许连字符；格式正确不等于物流真实。发货日期允许回填至当前时间前24小时，超出需客服补录说明。未来时间拒绝。

### 6.5 争议与后台

| 方法与路径 | 权限 | 请求/结果 |
|---|---|---|
| GET `/orders/:id/dispute` | 参与者/客服 | 当前争议、证据、方案、截止时间 |
| POST `/orders/:id/disputes` | 参与者 | type,statement,assetIds,requestedFen?；损坏索赔仅所有者并满足48h限制，复用 inspect CLAIM 用例 |
| POST `/disputes/:id/evidence` | 参与者 | statement,assetIds；追加不可覆盖 |
| POST `/disputes/:id/proposals` | 参与者/客服 | expectedVersion,compensationFen,rationale；退款额后端计算 |
| POST `/disputes/:id/proposals/:version/accept` | 对应参与者 | expectedVersion；双向同意同版本才执行 |
| POST `/disputes/:id/proposals/:version/reject` | 对应参与者 | reason；记录拒绝，不自动修改金额 |
| GET `/admin/dashboard` | staff+MFA | 本人权限下的待办统计 |
| GET `/admin/reviews` | REVIEWER | 待审礼服列表、游标 |
| POST `/admin/revisions/:id/review` | REVIEWER | expectedVersion,decision=APPROVE/REJECT,reason?,fieldReasons?；本人回避 |
| GET `/admin/orders` | SUPPORT/FINANCE | 查询条件，脱敏列表 |
| POST `/admin/orders/:id/verify-handover` | SUPPORT | direction,evidenceIds,verifiedReceivedAt,reason；追加核验，推进相关状态 |
| POST `/admin/orders/:id/quality-decision` | SUPPORT，且本人回避 | expectedVersion,caseId,decision=OWNER_FAULT/NO_OWNER_FAULT/NEED_EVIDENCE,reason,evidenceIds；按6.8专用规则记录退款资格，不直接改支付事实 |
| POST `/admin/orders/:id/terminate-fulfillment` | SUPPORT | reason,evidenceIds,physicalDisposition=LOST/RETIRED；必须有有效case |
| POST `/admin/cleaning/:id/review` | REVIEWER/FINANCE | decision,approvedFen?,reason；批准金额≤真实凭证金额且≤cap |
| GET `/admin/cases` | 对应 staff | type,priority,state,assignee,cursor |
| POST `/admin/cases/:id/assign` | SUPPORT | assigneeId,expectedVersion |
| POST `/admin/cases/:id/resolve` | 对应 staff | resolutionCode,reason,evidenceIds；不得隐式改资金事实 |
| POST `/admin/disputes/:id/legal-hold` | 特别授权 SUPPORT + FINANCE 双人复核 | legalBasisRef,scopeFen,reviewDueAt,reason；不得超组件余额；无证据拒绝 |
| GET `/admin/refunds` | FINANCE | 按状态/时间查询 |
| POST `/admin/refunds/:id/retry` | FINANCE | reason；同一业务单号，不创建重复资金分配 |
| GET `/admin/settlements` | FINANCE | 清洗/赔付结算状态 |
| POST `/admin/settlements/:id/retry` | FINANCE | reason；阻断未解决时返回409 |
| GET `/admin/reconciliations` | FINANCE | 对账批次及差异 |
| POST `/admin/reconciliations/run` | FINANCE | provider,businessDate；幂等入队 |
| POST `/admin/reconciliation-items/:id/resolve` | FINANCE | reason,evidenceIds,resolutionCode；追加调整需对应资金命令 |
| GET `/admin/audit` | 受权员工 | resource,actor,timeRange；按访问范围过滤 |
| GET/POST `/admin/policies` | SUPER_ADMIN + 相应复核 | 新版本配置/文本、effectiveAt；不覆盖旧版本 |
| POST `/admin/users/:id/restrictions` | SUPPORT | scope,reason,expiresAt；不阻断存量退款/归还 |
| POST `/admin/users/:id/roles` | SUPER_ADMIN+最近MFA | grant/revoke,role,reason；高权限变更需第二人复核 |
| GET/PUT `/admin/featured` | REVIEWER | 已审dressId顺序；不能指定无权公开的草稿 |
| POST `/admin/operations/pause` | SUPER_ADMIN | pauseNewRequests,reason；存量履约继续 |
| GET `/legal/:type` | 公开 | version?；返回正式文本或测试标识草案 |
| POST `/webhooks/payments/:provider` | 渠道 | 原始body与签名头；验签、持久化事件、及时确认接收 |
| POST `/webhooks/refunds/:provider` | 渠道 | 同上；不能复用用户session授权 |

双人复核动作采用 `approval_requests` 子流程：首人提交提案，第二名具备相应权限且不相同的人通过 `/admin/approvals/:id/approve` 批准；创建提案不先应用结果。补充表字段为 `action_type,resource_id,payload_encrypted,requested_by,approved_by,state,expires_at,executed_at`，state PENDING/APPROVED/REJECTED/EXPIRED/EXECUTED。批准与执行同事务或幂等 outbox，拒绝用 `/admin/approvals/:id/reject` 并填写原因。

### 6.6 请求示例

```json
{
  "dressId": "dfe30713-e00f-44f7-a1f0-296aa3f6af31",
  "revisionId": "c3afbf44-5467-486c-b54a-2f3154dc30ca",
  "useStart": "2026-12-12",
  "useEnd": "2026-12-13",
  "deliveryMethod": "OWNER_PREPAID_SHIPPING",
  "addressId": "35d85781-3210-4a77-806e-1bc78895e054",
  "applicationText": "希望在十二月的婚礼上穿这件嫁衣，已核对尺寸和配件清单。",
  "acceptedPolicyVersion": "borrowing-v1"
}
```

```json
{
  "data": {
    "id": "6db950c4-8cbc-4820-81cd-c1d534247c19",
    "orderNo": "JY202612A7K9X2",
    "state": "REQUESTED",
    "version": 1,
    "amounts": { "cleaningCapFen": 12800, "depositFen": 20000, "totalFen": 32800, "currency": "CNY" },
    "schedule": {
      "dispatchBy": "2026-12-05",
      "receiveBy": "2026-12-09",
      "returnShipBy": "2026-12-15",
      "expectedReturnAt": "2026-12-18",
      "occupiedStart": "2026-12-05",
      "occupiedEndExclusive": "2026-12-22"
    },
    "availableActions": ["CANCEL"],
    "reviewExpiresAt": "2026-10-26T08:00:00Z"
  },
  "meta": { "requestId": "req_example", "serverTime": "2026-10-24T08:00:00Z" }
}
```

### 6.7 错误码

| 代码 | HTTP | 处理 |
|---|---|---|
| VALIDATION_FAILED | 422 | 定位字段，保留其他输入 |
| AUTH_REQUIRED / SESSION_EXPIRED | 401 | 保存非敏感草稿，登录后返回 |
| FORBIDDEN / STAFF_MFA_REQUIRED | 403 | 无权页或第二因素验证 |
| RESOURCE_NOT_FOUND | 404 | 不泄露是否属于其他人 |
| RATE_LIMITED | 429 | 返回 retryAfterSeconds |
| VERSION_CONFLICT | 409 | 刷新当前记录，不能自动重放资金动作 |
| AVAILABILITY_CONFLICT | 409 | 刷新档期，保留说明 |
| POLICY_CHANGED / REVISION_CHANGED | 409 | 展示差异并重新确认 |
| ORDER_STATE_CONFLICT | 409 | 展示最新状态与允许动作 |
| HOLD_EXPIRED | 409 | 进入关单确认，不继续支付 |
| IDEMPOTENCY_KEY_REUSED | 409 | 客户端修正键使用，不偷偷换键重试 |
| SELF_BORROW_NOT_ALLOWED / ACCOUNT_RESTRICTED | 403 | 解释限制及申诉入口 |
| ASSET_NOT_READY / ASSET_NOT_OWNED | 422/404 | 等待上传或重新上传 |
| FUNDS_INSUFFICIENT / DISPUTE_AMOUNT_INVALID | 409/422 | 重新读资金，禁止负余额 |
| PROVIDER_UNAVAILABLE | 503 | 可重试与结果查询说明；不视为未付款 |
| PAYMENT_UNVERIFIED | 409 | 等待服务端确认 |
| RECEIPT_VERIFICATION_REQUIRED | 409 | 提交核验，不能启动验收计时 |
| PRODUCTION_GATE_CLOSED | 503 | 公告说明开放尚未就绪，存量操作不受影响 |

### 6.8 质量责任与交付核验的补充契约

质量问题先建 `operational_cases`，type=QUALITY。借用者发出质量异议后，清洗组件进入临时处理限制，不能在问题未决时结算给出借者；押金按正常归还及独立损坏争议处理。订单增加 `cleaning_charge_decision`=NORMAL/PENDING_REVIEW/WAIVED，记录decision_case_id。

- SUPPORT根据尺寸/瑕疵快照、双方证据作规则内处理；`OWNER_FAULT`设WAIVED，确认无需借用者承担清洗费用。该决定仅处理本单预收清洗费，不创造额外罚金。
- 已可信收回后立即分配全额清洗退款；尚未收回时记录资格，待收回后执行，避免只凭线上声明跳过实物归还。如果确定从未发出，按取消规则即时全退。
- NO_OWNER_FAULT设NORMAL，恢复普通清洗凭证流程；NEED_EVIDENCE保留PENDING_REVIEW。收回后7天仍未作出结论，先按有利于借用者的默认规则设WAIVED并退清洗款；运营不能无限冻结。
- WAIVED生效后不接受清洗结算分配，凭证仍可用于证明实物已洗护；退款请求失败按同一退款单跟踪，不撤销免收资格。
- 已实际结算后才收到质量投诉，不能自动从他人账户追回；转客服case与必要协商。首期收货质量报告建议24h内，但投诉入口不能因此隐藏，迟报证据由客服处理。

返程计划最迟提供时间为return_ship_by前1个自然日18:00（上海时区），任务按此发提醒。缺少所有者安排或安排不可执行时，创建归还协助case，标记return_delay_responsibility=PENDING_OWNER；不自动认定借用者违约，不改变既有未来库存事实。所有者补齐后双方通过新计划确认合理寄回时间，客服记录新的履约预计和未来订单风险；不能静默重写原始日期快照。

同城归还时，所有者的receive-return声明生成 `handover_events` 待确认；借用者通过 `POST /orders/:id/confirm-return-handover`，body为 `expectedVersion,handoverEventId`，确认同一条交接，建立可信收回时间并进入INSPECTING。邮寄可由借用者对实际收回记录同样确认，或由SUPPORT的verify-handover基于核验的签收记录推进。没有双方确认或独立核验，不启动验收自动退款时钟；超过预计收回日1天仍待核验生成高优待办。

### 6.9 业务配置的统一schema

配置发布生成不可变版本，订单使用所引用版本；调整不能直接改变已有任务截止。默认配置示例：

```json
{
  "timezone": "Asia/Shanghai",
  "currency": "CNY",
  "depositTiersFen": [0,20000,50000],
  "maxCleaningCapFen": 30000,
  "maxAgreedValueFen": 200000,
  "minBookingLeadDays": 14,
  "maxBookingLeadDays": 180,
  "maxUseDays": 7,
  "outboundDispatchLeadDays": 7,
  "arrivalLeadDays": 3,
  "returnDispatchAfterUseDays": 2,
  "returnTransitDays": 3,
  "cleaningFullDays": 3,
  "requestReviewHours": 48,
  "paymentHoldHours": 24,
  "inspectionHours": 48,
  "cleaningEvidenceDays": 7,
  "cleaningCorrectionDays": 3,
  "disputeResolutionDays": 14,
  "maxPendingRequestsPerUser": 3,
  "maxAddressesPerUser": 10,
  "standardShippingPayer": "OWNER",
  "platformCommissionFen": 0
}
```

`occupiedEndExclusive = useEnd + returnDispatchAfterUseDays + returnTransitDays + cleaningFullDays + 1`。首次清洗凭证截止=可信收回时间+7×24h；被退回后补正截止=min(退回时间+3×24h, 首次截止+3×24h)。如首次及时提交却被运营延迟审核，使用实际退回时间+3×24h，记录运营超时原因。只能进行一次补正周期；再次提交无效则退清洗款。所有天数、金额在管理端校验合理上限，不能设置负数或把押金改成无限额。

受支持城市、承运商、联系方式、协议文本和生产门禁不是伪造默认值：开发环境用明确测试配置；生产配置缺失时相关礼服/服务不可开放。双人复核法律保全的reviewDueAt最长不超过提交时7天，复核不得自动续期，必须有新核验记录。

## 7. Provider 接口与外部边界

### 7.1 支付接口

```ts
type PaymentProvider = {
  createPayment(input: { merchantReference: string; amountFen: number; currency: 'CNY'; expiresAt: string; clientType: string; description: string }): Promise<ProviderPayment>;
  queryPayment(merchantReference: string): Promise<VerifiedPaymentResult>;
  closePayment(merchantReference: string): Promise<CloseResult>;
  verifyPaymentWebhook(rawBody: Uint8Array, headers: Record<string,string>): Promise<VerifiedPaymentEvent>;
  createRefund(input: { merchantRefundNo: string; originalReference: string; amountFen: number; originalAmountFen: number; reason: string }): Promise<ProviderRefund>;
  queryRefund(merchantRefundNo: string): Promise<VerifiedRefundResult>;
  verifyRefundWebhook(rawBody: Uint8Array, headers: Record<string,string>): Promise<VerifiedRefundEvent>;
  fetchReconciliation(businessDate: string): Promise<ProviderReconciliation>;
};
```

清洗/赔付结算为单独 `SettlementProvider`，具备 `checkBeneficiaryEligibility/createSettlement/querySettlement/fetchReconciliation`。它是否与收款渠道同一家，不在未签约时假定。若实际采用服务商分账、直接收单或其他合规结构，应维护同一业务分配与退款语义，另做渠道适配设计评审。

回调先校验签名/证书或平台公钥、解密（若要求），核对环境、商户、交易号、订单金额、币种及事件状态，持久化后及时应答；业务异步处理。伪签、金额不符和未知交易进入安全/对账队列，不推进订单。验签必须使用原始字节，不能先 JSON stringify 重新序列化。渠道证书轮换、时间戳容差、重放防护依其官方接入规范实现。

### 7.2 文件与物流

文件服务 `createUpload/inspectAndProcess/getAuthorizedDownload/deleteOrphan`；先检查声明大小，再检查真实字节、文件魔数、像素上限（≤40MP）、解码结果，去 EXIF、生成 WebP/JPEG 衍生图并重新编码，防止伪 MIME 和压缩炸弹。完成处理前不允许正式引用。

物流 P0 允许人工核验。`DeliveryEvidenceProvider` 返回 VERIFIED/UNVERIFIED/CONFLICT，不允许把格式正确的运单号自动判成已签收。存储核验来源、证据和操作者。后续真实渠道订阅必须验签与幂等，不能覆盖人工核验历史。

## 8. 后台任务与失败恢复

| 任务 | 扫描/触发频率 | 幂等依据 | 行为 |
|---|---|---|---|
| 申请过期 | 每分钟 | order+review_deadline | 仍REQUESTED且到期则EXPIRED |
| 支付保留到期 | 每分钟 | order+hold_deadline | 请求关单与查询，明确后释放 |
| 未知支付查询 | 按退避1/2/5/15分钟，之后每小时 | payment_id | 不重复收款；超过24h升级人工 |
| 退款处理/查询 | outbox实时+退避 | merchant_refund_no | 失败/未知保留资金分配；24h报警 |
| 验收到期 | 每分钟 | inspection_id+deadline | 可信收回且无完整索赔则退押金 |
| 清洗凭证到期 | 每小时 | order+evidence_deadline | 无有效待审/通过凭证则全退清洗；待审超时升级审核 |
| 争议到期 | 每小时 | dispute_id+due | 无协议无法律例外则退争议保留 |
| 交付/归还风险提醒 | 每小时 | order+event+deadline | 通知双方与运营，不自动扣款 |
| 通知投递 | outbox | user+event_key | 单条站内记录，失败渠道独立重试 |
| 日对账 | 渠道账单可用后每日 | provider+business_date | 核实支付退款结算与手续费差异 |
| 隐私/孤儿文件清理 | 每日 | asset/request ID | 清理过期临时文件，受订单引用/保留策略保护 |
| 备份与恢复检查 | 每日备份/定期恢复 | backup_id | 加密备份，恢复演练不触碰生产 |

所有任务领取有租约、进程崩溃可接管，执行前重新校验当前状态/版本。没有任务恰好执行在截止时刻的假设；请求入口也校验到期，最坏一分钟扫描延迟不延长用户支付资格。worker 延迟超过 5 分钟报警；关键资金任务失败不能只写 console 后丢弃。

## 9. 安全、审计与可观测性

- Cookie 同源：`HttpOnly; Secure; SameSite=Lax`，限制 Path，生产不把会话 token 返回给 JS。写请求做 CSRF token 与 Origin 检查；回调路由独立验证，不能误套用户 CSRF。
- CORS 只列明确域名；禁用任意来源带凭据。设置 CSP、输出转义，拒绝任意 HTML。不要把用户图片原文作 iframe。
- 所有 SQL 参数化；动态排序仅白名单；上传对象 key 由服务端生成；避免目录穿越；服务器不按用户任意 URL 抓图。
- 敏感读取与资金动作记录 requestId/actor/resource/action/reason，支持查责；日志字段脱敏，不用完整请求体作为默认日志。
- 运营角色通过受控一次性初始化命令建立，禁止“首个注册用户自动管理员”。初始密码/恢复码不提交 Git，默认账号不对外开放。
- 普通管理员不能看支付私钥、短信凭据或密码/验证码。生产密钥轮换与撤销有流程。
- 指标：API延迟/错误率、DB连接、outbox延迟、支付未知数、退款最长等待、争议临期、对账差异、上传拒绝、短信失败率、异常授权。
- 提供 `/health/live`（进程存活）、`/health/ready`（数据库/迁移/必要依赖），公开只返回健康状态，不返回机密配置。
- 业务限制和安全限制分离：暂停新申请不能导致无法查看退款、归还或申诉。

## 10. 隐私保留策略与数据删除实现

开发/测试默认策略（均可配置，不宣称法定期限）：未绑定上传24小时后清理；过期验证码哈希24小时内清理；已撤销/过期会话30天后清理；一般应用脱敏日志30天；安全审计180天。生产需按经审查的策略覆盖，涉及订单、证据、账本和法定义务的保留期限必须显式配置并通过G-02/G-06，不能偷偷使用永久保留或开发短周期清理。

- 历史地址/尺寸/自述对出借者的普通查看权，在资金结清且履约结束后30天撤销，按需只显示城市级摘要；存在未决争议时仅保留必要授权。这是访问限制，不等于立即物理删除所有合规存档。
- 已公开礼服图片被引用进订单后，发布者不能直接删除对应证据；可以撤下公开展示，订单私密快照仍按批准的保留规则管理。
- 清理任务需要dry-run清单、引用检查、保全检查和审计。法律保全优先于自动清理，但必须有范围和复核日期。
- 用户注销完成后删除/匿名化非必要资料，财务记录以内部不可公开主体引用继续保存；不能把手机号继续用于营销或普通登录。
- 备份恢复后重新执行已批准的删除/限制记录，防止删除过的信息因恢复而再次公开。
- 开发生成`retention-policy.example.json`并提供字段说明；生产若缺必需保留策略，禁用危险自动删除且阻止正式开放新业务，同时提示运营完成审查，不能静默丢弃证据。

## 11. 开发时必须提供的具体产物

1. 已应用数据库迁移和可恢复种子脚本，种子带 OWNER/BORROWER/REVIEWER/FINANCE 角色，不在生产自动执行。
2. 机器可读 `openapi.json`：从实际 Zod/路由生成或逐项维护，覆盖本文所有 P0 接口；文档中不存在而新增的业务接口需说明。
3. 单一状态机/命令服务；前端不能自行 setStatus 假装推进。
4. 可注入时间源的后台任务，测试能验证超时而不用真实等待 14 天；生产时间不可由请求参数任意控制。
5. 短信、支付、退款、结算、文件的生产与测试适配器；故障模拟必须覆盖重复、迟到、未知和签名错误。
6. API、迁移、账本与UI的端到端验证记录，引用 [验收用例](ACCEPTANCE.md)。
7. 准确的 `.env.example`、启动/构建/测试命令、部署/回滚/备份说明，以及未完成的真实渠道条件清单。
