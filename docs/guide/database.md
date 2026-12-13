# 数据表

hodor 只依赖一个 D1 数据库，共九张表。

**全局约定**：

- 业务表使用 `bot_id` 记录当前实例的 bot 身份；每个实例使用独立 D1，多实例之间不共享或自动迁移数据
- 时间戳统一 ISO-8601 UTC 文本
- 布尔值用 `0` / `1` 整数

## bots — bot 身份

`setwebhook` 绑定时由 `getMe` 自动写入 / 更新。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `bot_id` | INTEGER PK | bot 的 Telegram 用户 ID |
| `username` | TEXT | @username |
| `display_name` | TEXT | bot 显示名称 |
| `created_at` | TEXT | 首次绑定时间 |

## users — 用户档案、验证与限频状态

UNIQUE `(bot_id, user_id)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `bot_id` / `user_id` | INTEGER | 联合唯一，用户 Telegram ID |
| `first_name` / `last_name` / `username` | TEXT | 展示缓存，置顶信息用 |
| `status` | TEXT | `active` / `deleted`（`/archive` 后置 deleted 表示软归档；重新通过验证并恢复会话后置 active；`/deluser` 物理删除时删行） |
| `is_banned` | 0/1 | `/ban` 禁言标记 |
| `is_risk` | 0/1 | `/risk` 高危标记 |
| `is_trusted` | 0/1 | Muse / 管理员信任标记（`1` 时跳过 A2 暂扣队列直通客服群；`/ban` 时自动清 `0`） |
| `bio` | TEXT | `getChat` 抓取的用户简介与主页关联频道摘要 JSON（供本地敏感词与 Muse 审核使用） |
| `bio_fetched_at` | TEXT | `bio` 缓存最近抓取时间（ISO-8601 UTC，10 分钟内复用不重复请求） |
| `is_verified` / `verified_at` | 0/1, TEXT | 验证状态与通过时间 |
| `verify_answer` / `verify_msg_id` | INTEGER | 待验证题目的正确答案与验证消息 ID（出题时写入，通过后清空）；Turnstile 模式的网页请求不使用这两列（保持 NULL） |
| `verify_request_hash` | TEXT | 当前挑战的请求身份摘要（原始随机标识的 SHA-256 十六进制，64 小写字符）。math / button / turnstile 三模式共用的统一栅栏：出题预留时写入，Telegram 送达后回填 `verify_msg_id`、网页通过 / 回调通过、撤销、封禁、全局清题与模式 / 开关真变化时清空。NULL = 当前无有效挑战 |
| `verify_request_expires_at` | TEXT | 当前请求的到期时间（ISO-8601 UTC 文本）。仅 Turnstile 模式写入（创建 + 600 秒）；math / button 题目不新增超时语义，保持 NULL。到期后请求不能完成，需回 Bot 重新发起 |
| `verify_request_generation` | INTEGER | 创建当前挑战时的实例验证配置版本（`settings.verify_generation` 快照）。模式 / 开关真变化推进版本并清空全部 pending，旧挑战（含在途网页请求）随之失效，切回原模式不复活 |
| `verify_submit_not_before` | TEXT | Turnstile 网页提交的下一许可时间（ISO-8601 UTC 文本）。单条条件 UPDATE 原子认领 15 秒提交节流窗口（跨实例防重复请求打上游）；新请求、通过、撤销、封禁与模式 / 开关变化时清空，旧失败不误清新请求、不提前结束冷却 |
| `rate_window_start` / `rate_count` | TEXT, INTEGER | 60 秒固定窗口限频计数 |
| `last_notice_at` | TEXT | 提示类回复（欢迎语 / 验证码 / 禁言 / 超限提示）的限频时间戳，每用户每分钟 1 次 |
| `risk_notice_at` | TEXT | 高危用户 topic 提醒的上次发出时间（24 小时窗口）；提醒发出时写入，`/risk` 重新标记时清空（窗口重置） |
| `first_seen_at` / `last_seen_at` | TEXT | 首次 / 最近活跃时间 |

## topics — 用户 ↔ topic 双向映射（核心表）

UNIQUE `(bot_id, user_id)` **和** UNIQUE `(bot_id, thread_id)` 双向唯一：

- 入站：按 `(bot_id, user_id)` 查转发目标 topic
- 出站：管理员在 topic 发言，按 `(bot_id, thread_id)` 反查目标用户

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `bot_id` / `user_id` | INTEGER | 联合唯一，所属用户 |
| `thread_id` | INTEGER | topic 的 `message_thread_id`，与 bot_id 联合唯一 |
| `title` | TEXT | 话题名，取用户昵称（`first_name`，回退 `@username` / 用户 ID） |
| `status` | TEXT | `open` / `closed`（原生 forum_topic_closed/reopened service message 同步；`/archive` 也关闭，用户回访时 reopen；`/deluser` 硬删时删行） |
| `pinned_msg_id` | INTEGER | 置顶的用户信息消息 ID（建档置顶时写入；昵称变更自动刷新，risk / unrisk / archive 后 best-effort 更新；`/purgemsg` 重置） |
| `note` | TEXT | 管理员备注（`/note` 写入、`/unnote` 清空，展示于置顶信息）；随 topic 终身保留，`/archive` 后仍在；`/deluser` 物理删除时清除 |
| `created_at` / `closed_at` | TEXT | |

::: tip 设计意图
`topics.status` 表示 Telegram topic 开关状态：由原生 close/reopen service message 同步，也由 `/archive` 关闭、用户回访恢复。

`users.status='deleted'` 表示 `/archive` 的软归档状态；users/topics/messages 行仍在。

`/deluser` 是硬删除，会移除对应 users/topics/messages 行及 Telegram topic；不删除用户与 bot 的私聊窗口历史。
:::

## messages — 消息账本

`/purgemsg` 与运维查询的数据来源：逐条 `deleteMessage`（按 `group_msg_id`，双向含管理员发言）。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK | 自增 |
| `bot_id` / `user_id` / `thread_id` | INTEGER | 归属 |
| `direction` | TEXT | `in`（用户 → 群）/ `out`（群 → 用户） |
| `group_msg_id` | INTEGER | 群内消息 ID（`/purgemsg` 用） |
| `private_msg_id` | INTEGER | 私聊侧消息 ID |
| `content_type` | TEXT | text / photo / video / voice / audio / document / sticker / animation |
| `created_at` | TEXT | |

索引：`(thread_id, created_at)`、`(user_id, created_at)`。

`/purgemsg` 完成后（含部分失败）会删除该 topic 的全部账本行——账本与群内实况对齐；删除失败的消息不再被追踪，可手动删除。

原生删除 topic 后自愈只清旧 topics 绑定行，历史账本行保留（`thread_id` 悬空无害）。

`/deluser` 物理删除则会删除该用户对应账本行；Telegram 私聊消息不在删除范围内。

`/wipealldata` 确认后先按本表删除全部群内话题（General 除外），成功后清空全表。

## settings — 运行时开关

| key（PK） | value | 说明 |
| --- | --- | --- |
| `verify_enabled` | `1` / `0` | `/verifyon` / `/verifyoff` |
| `verify_mode` | `math` / `button` / `turnstile` | `/verifymode_math|button|turnstile`（General 执行）或别名 `/verifymode <模式>`；`/verifymode` 无参数只查看 |
| `verify_generation` | 非负整数（缺失按 `0` 解释） | 实例验证配置版本。模式 / 开关**真变化**时在同一事务内 +1 并清空全部 pending（含 `verify_request_hash` 等四列）；同模式 / 同值重复设置、无参查看与非法参数不推进版本、不清 pending。保留 `is_verified` / `verified_at`（不强制已验证用户重验） |
| `spam_keywords` | JSON 字符串数组 | 动态敏感词库（`/kwadd`、`/kwdel`、`/kwclear` 与 Muse `manage_spam_keywords` 读写） |
| `muse_moderation_enabled` | `1` / `0` | `/modon` / `/modoff` 控制 Muse A2 暂扣审核开关（缺失默认 `1`，前提为已配置 `MUSE_API_SECRET`） |

存库而非环境变量的原因：命令切换需要即时生效，不改 env、不重新部署。
模式 / 开关变化与版本推进、pending 清空在一个 D1 batch（事务）内完成，幂等性以事务内的实际状态判定。

## processed_updates — 幂等与重试

UNIQUE `(bot_id, update_id)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `status` | TEXT | `processing`（认领占位，处理成功后置 `processed`）/ `processed` / `failed` |
| `attempts` | INTEGER | 失败重推计数，每次认领接管 +1，≥ `MAX_ATTEMPTS` 置 `failed` 跳过（防毒丸） |
| `created_at` | TEXT | 最近认领时间（每次重试 / 接管刷新）；超过 60 秒的 `processing` 行视为崩溃残留，可被下一次重推接管 |

## delete_confirmations — /deluser 二次确认

PK `(bot_id, prompt_msg_id)`：一条确认按钮消息一行，`prompt_msg_id` 为该警告消息在客服群的 message_id。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user_id` / `thread_id` | INTEGER | 按钮目标用户与话题；回调必须与行完全一致 |
| `started_at` | INTEGER | 按钮发起时间戳（秒）；60 秒有效期判定 |
| `status` | TEXT | `pending` / `cancelled` / `confirmed`；取消与确认各用单条原子 `UPDATE ... WHERE status='pending'` 裁决，先到先得 |
| `confirm_callback_id` | TEXT | 确认获胜的 callback id；仅该 id 的后续 webhook 重推可继续执行（TG 已删而 D1 清理失败的收敛），其他回调一律拒绝 |

确认 `UPDATE` 的 `WHERE` 同时要求 topics 当前仍存在该 `(bot_id, user_id, thread_id)` 双向绑定。

`/deluser` 删除用户时随 users 一并清理该表行；`/wipealldata` 确认后全表清空（清库前先按 topics 表删除全部群内话题）。

## broadcasts — 全用户广播任务

`/broadcast`（客服群 General 发起）的任务表：**一份广播一行**，行只存活于任务期间——终态（completed / cancelled / expired / failed）行在控制消息收尾后删除，客服群 General 中的公告与状态消息是唯一历史。

UNIQUE `(bot_id, source_update_id)`：同一发起 update 重推不新建第二份广播（幂等复用）。

部分唯一索引（每 Bot 维度）：

- `status = 'sending'` 恰一份——并发确认由「pending → sending」原子 UPDATE + 该索引裁决
- `status IN ('preparing','pending')` 恰一份——同一时间只留一份草稿/待确认；草稿可与发送中任务并存

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK | 自增；callback 载荷只携带短 ID（`b:y:<id>` / `b:n:<id>`） |
| `bot_id` | INTEGER | 数据归属 |
| `source_update_id` | INTEGER | 发起命令的 update ID；UNIQUE `(bot_id, source_update_id)` 幂等锚点 |
| `initiator_user_id` | INTEGER | 发起管理员；仅此管理员可确认 / 取消 |
| `support_chat_id` | INTEGER | 客服群 General 消息归属与 callback 核对 |
| `preview_msg_id` / `control_msg_id` | INTEGER | General 公告预览与关联控制消息 ID；准备阶段可为空，控制消息落库并进入 pending 后按钮才可确认 |
| `message_html` | TEXT | 已转义、冻结的最终公告（HTML parse_mode；预览与逐位发送共用同一份） |
| `recipient_ids_json` | TEXT | 确认时冻结的收件人 user ID JSON 数组（升序、去重、≤500）；pending 时为 `[]` |
| `status` | TEXT | `preparing`（建行中）/ `pending`（待确认）/ `sending`（发送中）/ `completed` / `cancelled` / `expired` / `failed`（终态，收尾后删行） |
| `expected_count` | INTEGER | 冻结名单长度 |
| `success_count` / `failure_count` | INTEGER | 聚合统计；发送循环内存累计，结束一次写入 |
| `expires_at` | TEXT | 预览确认截止时间（创建 + 5 分钟）；超时的 preparing/pending 由惰性清理置 expired |
| `confirmed_at` | TEXT | 确认时刻 |
| `created_at` / `updated_at` | TEXT | 生命周期时间；sending 超 10 分钟未更新视为崩溃残留，惰性清理置 failed |

状态机：`preparing → pending → sending → completed`（终态删行）；pending 可 cancelled / expired；滞留 sending 陈旧判定后置 failed（结果未知，不自动补发）。

收件人资格语义（预计人数与冻结名单同语义）：topics 映射存在 + users 行存在 + 未封禁；**不**按 topic status、users status（软归档）、验证状态或 TTL 过滤。发送前对冻结名单做一次性资格复核，资格已变化者计失败不发送。

`/wipealldata` 确认后先取消 preparing/pending 行，并把 sending 行标为 failed（结果未知，发送循环会在下一位收件人前停止），再随清库删除整表；已进入 Telegram 的单条请求无法撤回。`/deluser` 不改广播行（冻结名单中的被删用户由发送前复核剔除并计失败）。

## moderation_queue — Meta Muse A2 暂扣审核队列

启用 `MUSE_API_SECRET` 后，未信任（`users.is_trusted = 0`）且未曾获管理员回复的陌生用户入站消息先暂存于本表，绝不在客服群创建话题；经 Muse（`/mcp` 或 `/api/muse/*`）或管理员（`/modapprove`）放行后再走共享入站投递链转发。

UNIQUE `(bot_id, user_id, private_msg_id)`：同一私聊消息重推幂等去重，绝不产生重复待审行。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | INTEGER PK | 自增审核 ID |
| `bot_id` / `user_id` | INTEGER | 归属 bot 与发信用户 |
| `private_msg_id` | INTEGER | 私聊原消息 ID（幂等锚点，放行写入 `messages` 账本时透传） |
| `content_type` | TEXT | `text` / `photo` / `video` / `voice` / `audio` / `document` / `sticker` / `animation` |
| `payload_json` | TEXT | 序列化后的 `ContentPayload`，放行时原样交给 `deliverInboundPayload` 转发 |
| `meta_json` | TEXT | 提取出的隐藏链接、@提及、转发来源及当时快照的 Bio 信息 JSON |
| `status` | TEXT | `pending`（待审）/ `approved`（已放行转发）/ `spam`（判广告封禁）/ `rejected`（单条丢弃不封禁） |
| `reason` | TEXT | 放行 / 拦截 / 拒绝理由 |
| `reviewer` | TEXT | 裁决者标识（如 `muse` / `admin`） |
| `created_at` / `reviewed_at` | TEXT | 入队时间与裁决时间（ISO-8601 UTC） |

索引：`(bot_id, status, id)`、`(bot_id, user_id, id)`、UNIQUE `(bot_id, user_id, private_msg_id)`。

`/deluser` 物理删除用户时一并删除该用户的队列行；`/wipealldata` 全清时随用户数据清空整表。

## 表间关系

```
bots ──1:n── users ──1:1── topics
              │              │
              ├──1:n── messages ──┘   （messages 同时归属 user 与 topic）
              └──1:n── moderation_queue

settings、processed_updates、delete_confirmations、broadcasts 为独立表
```
