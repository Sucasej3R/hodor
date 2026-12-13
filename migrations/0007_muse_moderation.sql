-- Muse 审核队列与用户信任/简介缓存（路线 A2：新用户先暂扣待审、Muse 放行后再转发）
-- 字段与语义唯一事实源：docs/guide/database.md
-- 全局约定：所有表带 bot_id 维度；时间戳为 ISO-8601 UTC 文本；布尔用 0/1 整数；不建外键
-- 幂等由 wrangler migrations 台账保证：不写 IF NOT EXISTS，不写任何 DROP / 破坏性语句

-- users 表增量扩展：信任标记 + getChat 简介/关联频道缓存
ALTER TABLE users ADD COLUMN is_trusted INTEGER NOT NULL DEFAULT 0 CHECK (is_trusted IN (0,1));
ALTER TABLE users ADD COLUMN bio TEXT;
ALTER TABLE users ADD COLUMN bio_fetched_at TEXT;

-- 待审消息隔离队列：未信任用户的入站消息暂存于此，经 Muse 或管理员 approve 后再转发至客服群
CREATE TABLE moderation_queue (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id         INTEGER NOT NULL,
  user_id        INTEGER NOT NULL,
  private_msg_id INTEGER NOT NULL,
  content_type   TEXT NOT NULL DEFAULT 'text',
  payload_json   TEXT NOT NULL,
  meta_json      TEXT NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','spam','rejected')),
  reason         TEXT,
  reviewer       TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reviewed_at    TEXT
);

CREATE INDEX idx_moderation_queue_bot_status ON moderation_queue(bot_id, status, id);
CREATE INDEX idx_moderation_queue_bot_user ON moderation_queue(bot_id, user_id, id);
CREATE UNIQUE INDEX idx_moderation_queue_bot_user_msg ON moderation_queue(bot_id, user_id, private_msg_id);
