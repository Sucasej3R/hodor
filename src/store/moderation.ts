/**
 * moderation_queue 表 store（Muse A2 暂扣审核队列）：
 *
 * 未信任的新用户入站消息先暂存于此（status = 'pending'），绝不在客服群建话题；
 * 经 Muse（MCP / REST）或管理员（/modapprove）审批后，原子 CAS 转为 approved 并转发至客服群；
 * 判广告则标为 spam 并封禁用户。
 *
 * 幂等锚点：UNIQUE (bot_id, user_id, private_msg_id)，确保 webhook 重推不会产生重复待审行。
 */
import { isoBefore, nowIso } from "./util";

export type ModerationStatus = "pending" | "approved" | "spam" | "rejected";

export interface ModerationQueueRow {
  id: number;
  bot_id: number;
  user_id: number;
  private_msg_id: number;
  content_type: string;
  payload_json: string;
  meta_json: string;
  status: ModerationStatus;
  reason: string | null;
  reviewer: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface EnqueueReviewParams {
  botId: number;
  userId: number;
  privateMsgId: number;
  contentType: string;
  payloadJson: string;
  metaJson: string;
}

/**
 * 幂等入队：同一 (bot_id, user_id, private_msg_id) 重复入队返回既有行且 created=false。
 */
export async function enqueueReview(
  db: D1Database,
  params: EnqueueReviewParams,
): Promise<{ id: number; created: boolean }> {
  const inserted = await db
    .prepare(
      `INSERT OR IGNORE INTO moderation_queue
         (bot_id, user_id, private_msg_id, content_type, payload_json, meta_json, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .bind(
      params.botId,
      params.userId,
      params.privateMsgId,
      params.contentType,
      params.payloadJson,
      params.metaJson,
      nowIso(),
    )
    .run();

  const row = await db
    .prepare(
      `SELECT id FROM moderation_queue
       WHERE bot_id = ? AND user_id = ? AND private_msg_id = ?`,
    )
    .bind(params.botId, params.userId, params.privateMsgId)
    .first<{ id: number }>();

  if (!row) {
    throw new Error("moderation_queue: 入队后未检索到行");
  }
  return { id: row.id, created: inserted.meta.changes === 1 };
}

export async function getReviewById(
  db: D1Database,
  botId: number,
  id: number,
): Promise<ModerationQueueRow | null> {
  return db
    .prepare("SELECT * FROM moderation_queue WHERE bot_id = ? AND id = ?")
    .bind(botId, id)
    .first<ModerationQueueRow>();
}

export async function listReviews(
  db: D1Database,
  botId: number,
  options: { status?: ModerationStatus; userId?: number; limit?: number } = {},
): Promise<ModerationQueueRow[]> {
  const conditions: string[] = ["bot_id = ?"];
  const binds: unknown[] = [botId];

  if (options.status !== undefined) {
    conditions.push("status = ?");
    binds.push(options.status);
  }
  if (options.userId !== undefined) {
    conditions.push("user_id = ?");
    binds.push(options.userId);
  }
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 20), 1), 100);
  binds.push(limit);

  // pending 队列按 FIFO（最早到达先审），历史查询按倒序
  const order = options.status === "pending" ? "ASC" : "DESC";
  const result = await db
    .prepare(
      `SELECT * FROM moderation_queue
       WHERE ${conditions.join(" AND ")}
       ORDER BY id ${order}
       LIMIT ?`,
    )
    .bind(...binds)
    .all<ModerationQueueRow>();
  return result.results ?? [];
}

/** 按时间升序取某用户全部待审消息（批量放行时保持原始发送顺序） */
export async function listPendingReviewsByUser(
  db: D1Database,
  botId: number,
  userId: number,
): Promise<ModerationQueueRow[]> {
  const result = await db
    .prepare(
      `SELECT * FROM moderation_queue
       WHERE bot_id = ? AND user_id = ? AND status = 'pending'
       ORDER BY id ASC`,
    )
    .bind(botId, userId)
    .all<ModerationQueueRow>();
  return result.results ?? [];
}

/** 取某用户最近 N 条审核记录（供 Muse 结合前几轮上下文判断多轮试探广告） */
export async function listRecentReviewsByUser(
  db: D1Database,
  botId: number,
  userId: number,
  limit = 5,
): Promise<ModerationQueueRow[]> {
  const capped = Math.min(Math.max(Math.trunc(limit), 1), 20);
  const result = await db
    .prepare(
      `SELECT * FROM moderation_queue
       WHERE bot_id = ? AND user_id = ?
       ORDER BY id DESC
       LIMIT ?`,
    )
    .bind(botId, userId, capped)
    .all<ModerationQueueRow>();
  return (result.results ?? []).reverse();
}

/** 原子 CAS 认领放行（pending → approved），防并发重复转发 */
export async function claimReviewForApproval(
  db: D1Database,
  botId: number,
  id: number,
  reviewer: string,
  reason?: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE moderation_queue
       SET status = 'approved', reviewer = ?, reason = COALESCE(?, reason), reviewed_at = ?
       WHERE bot_id = ? AND id = ? AND status = 'pending'`,
    )
    .bind(reviewer, reason ?? null, nowIso(), botId, id)
    .run();
  return result.meta.changes === 1;
}

/** 投递发生可重试失败时回滚为 pending，确保消息不丢 */
export async function revertReviewToPending(
  db: D1Database,
  botId: number,
  id: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE moderation_queue
       SET status = 'pending', reviewer = NULL, reviewed_at = NULL
       WHERE bot_id = ? AND id = ? AND status = 'approved'`,
    )
    .bind(botId, id)
    .run();
}

/** 将某用户全部 pending 消息标记为 spam，返回变更条数 */
export async function markUserPendingReviewsSpam(
  db: D1Database,
  botId: number,
  userId: number,
  reason: string,
  reviewer: string,
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE moderation_queue
       SET status = 'spam', reason = ?, reviewer = ?, reviewed_at = ?
       WHERE bot_id = ? AND user_id = ? AND status = 'pending'`,
    )
    .bind(reason, reviewer, nowIso(), botId, userId)
    .run();
  return result.meta.changes ?? 0;
}

/** 原子 CAS 拒绝单条（pending → rejected），不封号 */
export async function markReviewRejected(
  db: D1Database,
  botId: number,
  id: number,
  reason: string,
  reviewer: string,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE moderation_queue
       SET status = 'rejected', reason = ?, reviewer = ?, reviewed_at = ?
       WHERE bot_id = ? AND id = ? AND status = 'pending'`,
    )
    .bind(reason, reviewer, nowIso(), botId, id)
    .run();
  return result.meta.changes === 1;
}

export interface ModerationStats {
  pending: number;
  approved24h: number;
  spam24h: number;
  rejected24h: number;
  trustedUsers: number;
}

export async function getModerationStats(
  db: D1Database,
  botId: number,
): Promise<ModerationStats> {
  const since = isoBefore(24 * 3600_000);
  const row = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM moderation_queue WHERE bot_id = ? AND status = 'pending') AS pending,
         (SELECT COUNT(*) FROM moderation_queue WHERE bot_id = ? AND status = 'approved' AND reviewed_at >= ?) AS approved24h,
         (SELECT COUNT(*) FROM moderation_queue WHERE bot_id = ? AND status = 'spam' AND reviewed_at >= ?) AS spam24h,
         (SELECT COUNT(*) FROM moderation_queue WHERE bot_id = ? AND status = 'rejected' AND reviewed_at >= ?) AS rejected24h,
         (SELECT COUNT(*) FROM users WHERE bot_id = ? AND is_trusted = 1) AS trustedUsers`,
    )
    .bind(botId, botId, since, botId, since, botId, since, botId)
    .first<ModerationStats>();

  return {
    pending: row?.pending ?? 0,
    approved24h: row?.approved24h ?? 0,
    spam24h: row?.spam24h ?? 0,
    rejected24h: row?.rejected24h ?? 0,
    trustedUsers: row?.trustedUsers ?? 0,
  };
}
