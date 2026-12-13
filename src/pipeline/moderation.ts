/**
 * Muse A2 审核业务管线（供 routes/muse.ts 的 MCP/REST 端点与 commands.ts 的 /mod* 逃生命令共用）：
 *
 * 1. listReviewsEnriched：拉取待审/历史条目，并附带发送者完整资料（昵称、Bio、关联频道）、
 *    提取出的隐藏链接/转发来源、以及该用户最近 5 条审核上下文。
 * 2. approveReviewAction：原子 CAS 放行 → 调用共享 deliverInboundPayload 真正建话题转发 →
 *    可选设置信任（trust_user）、标高危（mark_risk）或写备注（note）。
 * 3. banSpammerAction：将该用户全部待审标为 spam → 永久封禁 → 删除既有客服群话题与绑定 →
 *    可选在 General 发一行拦截简报。
 * 4. rejectReviewAction：仅丢弃单条待审消息不封号。
 * 5. getReviewMediaAction：通过 Telegram getFile + downloadFile 代理拉取图片字节（上限 4 MiB），
 *    供 Muse 直接视觉识图（二维码 / 广告海报），绝不暴露 TELEGRAM_BOT_TOKEN。
 */
import { parseSupportChatId } from "../env";
import {
  claimReviewForApproval,
  getReviewById,
  listPendingReviewsByUser,
  listRecentReviewsByUser,
  listReviews,
  markReviewRejected,
  markUserPendingReviewsSpam,
  revertReviewToPending,
  type ModerationQueueRow,
  type ModerationStatus,
} from "../store/moderation";
import { getVerificationSettings } from "../store/settings";
import { deleteTopicBinding, findTopicByUser, setTopicNote } from "../store/topics";
import { getGovernanceSnapshot, setBanned, setRisk, setUserTrusted } from "../store/users";
import { createTelegramClient } from "../telegram/client";
import { parseCachedBio, type SenderBioInfo } from "./antispam";
import { parseContentPayload, type ContentPayload, type MessageMeta } from "./content";
import { deliverInboundPayload } from "./inbound";
import { editPinnedBestEffort } from "./pinned";

const NOTE_MAX_CODEPOINTS = 500;
const IMAGE_CAPABLE_TYPES: ReadonlySet<string> = new Set(["photo", "sticker", "document", "animation"]);

interface ParsedMetaJson extends Partial<MessageMeta> {
  bioInfo?: SenderBioInfo;
}

function parseMetaJson(raw: string): ParsedMetaJson {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as ParsedMetaJson;
    }
  } catch {
    // 忽略损坏 JSON
  }
  return {};
}

function summarizePayload(payload: ContentPayload | null, contentType: string): string {
  if (!payload) return `[${contentType}]`;
  if (payload.type === "text") return payload.text ?? "";
  return payload.caption ? `[${payload.type}] ${payload.caption}` : `[${payload.type}]`;
}

/** 分块将 Uint8Array 转为标准 Base64（避免大图展开参数触发栈溢出） */
export function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, i + CHUNK_SIZE);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}

export interface EnrichedReviewItem {
  review_id: number;
  status: ModerationStatus;
  created_at: string;
  reviewed_at: string | null;
  reviewer: string | null;
  reason: string | null;
  content_type: string;
  text: string | null;
  caption: string | null;
  has_media: boolean;
  can_inspect_image: boolean;
  extracted_links: string[];
  mentions: string[];
  forward_source: string | null;
  sender: {
    user_id: number;
    display_name: string;
    first_name: string;
    last_name: string;
    username: string;
    bio: string | null;
    personal_chat: { title: string | null; username: string | null } | null;
    is_trusted: boolean;
    is_risk: boolean;
    is_banned: boolean;
    has_topic: boolean;
    first_seen_at: string | null;
  };
  recent_messages: Array<{
    review_id: number;
    status: ModerationStatus;
    content_type: string;
    preview: string;
    created_at: string;
  }>;
}

export async function listReviewsEnriched(
  env: Cloudflare.Env,
  botId: number,
  options: { status?: ModerationStatus; userId?: number; limit?: number } = {},
): Promise<EnrichedReviewItem[]> {
  const rows = await listReviews(env.HODOR_DB, botId, options);
  if (rows.length === 0) return [];

  // 按 user_id 缓存快照与历史，避免同用户多条待审重复查库
  const userCache = new Map<number, Awaited<ReturnType<typeof getGovernanceSnapshot>>>();
  const topicCache = new Map<number, boolean>();
  const historyCache = new Map<number, ModerationQueueRow[]>();

  const enriched: EnrichedReviewItem[] = [];
  for (const row of rows) {
    if (!userCache.has(row.user_id)) {
      const [snap, topic, recent] = await Promise.all([
        getGovernanceSnapshot(env.HODOR_DB, botId, row.user_id),
        findTopicByUser(env.HODOR_DB, botId, row.user_id),
        listRecentReviewsByUser(env.HODOR_DB, botId, row.user_id, 5),
      ]);
      userCache.set(row.user_id, snap);
      topicCache.set(row.user_id, topic !== null);
      historyCache.set(row.user_id, recent);
    }

    const snap = userCache.get(row.user_id) ?? null;
    const payload = parseContentPayload(row.payload_json);
    const meta = parseMetaJson(row.meta_json);
    const bioInfo: SenderBioInfo = {
      ...parseCachedBio(snap?.bio),
      ...(meta.bioInfo ?? {}),
    };
    const names = [snap?.firstName?.trim(), snap?.lastName?.trim()].filter(Boolean);
    const displayName =
      names.length > 0
        ? names.join(" ")
        : snap?.username
          ? `@${snap.username}`
          : `ID_${row.user_id}`;

    const hasPersonalChat = Boolean(bioInfo.personalChatTitle || bioInfo.personalChatUsername);
    const recent = (historyCache.get(row.user_id) ?? []).map((item) => ({
      review_id: item.id,
      status: item.status,
      content_type: item.content_type,
      preview: summarizePayload(parseContentPayload(item.payload_json), item.content_type).slice(0, 200),
      created_at: item.created_at,
    }));

    enriched.push({
      review_id: row.id,
      status: row.status,
      created_at: row.created_at,
      reviewed_at: row.reviewed_at,
      reviewer: row.reviewer,
      reason: row.reason,
      content_type: row.content_type,
      text: payload?.text ?? null,
      caption: payload?.caption ?? null,
      has_media: Boolean(payload?.fileId),
      can_inspect_image: Boolean(payload?.fileId) && IMAGE_CAPABLE_TYPES.has(row.content_type),
      extracted_links: Array.isArray(meta.urls) ? meta.urls : [],
      mentions: Array.isArray(meta.mentions) ? meta.mentions : [],
      forward_source: typeof meta.forwardSource === "string" ? meta.forwardSource : null,
      sender: {
        user_id: row.user_id,
        display_name: displayName,
        first_name: snap?.firstName ?? "",
        last_name: snap?.lastName ?? "",
        username: snap?.username ?? "",
        bio: bioInfo.bio ?? null,
        personal_chat: hasPersonalChat
          ? {
              title: bioInfo.personalChatTitle ?? null,
              username: bioInfo.personalChatUsername ?? null,
            }
          : null,
        is_trusted: snap?.isTrusted ?? false,
        is_risk: snap?.isRisk ?? false,
        is_banned: snap?.isBanned ?? false,
        has_topic: topicCache.get(row.user_id) ?? false,
        first_seen_at: snap?.firstSeenAt ?? null,
      },
      recent_messages: recent,
    });
  }

  return enriched;
}

export interface ApproveReviewParams {
  reviewId?: number;
  userId?: number;
  trustUser?: boolean;
  markRisk?: boolean;
  note?: string;
  reason?: string;
  approveAllForUser?: boolean;
  reviewer: string;
}

export interface ApproveReviewResult {
  ok: true;
  user_id: number;
  approved_ids: number[];
  delivered_count: number;
  trusted: boolean;
  marked_risk: boolean;
  thread_id: number | null;
}

export async function approveReviewAction(
  env: Cloudflare.Env,
  botId: number,
  params: ApproveReviewParams,
): Promise<ApproveReviewResult | { ok: false; error: string; status: number }> {
  const supportChatId = parseSupportChatId(env);
  if (supportChatId === null) {
    return { ok: false, error: "SUPPORT_CHAT_ID 未配置或非法", status: 500 };
  }

  let targetUserId: number;
  let targets: ModerationQueueRow[] = [];

  if (params.reviewId !== undefined) {
    const primary = await getReviewById(env.HODOR_DB, botId, params.reviewId);
    if (!primary) {
      return { ok: false, error: `审核记录 #${params.reviewId} 不存在`, status: 404 };
    }
    targetUserId = primary.user_id;
    if (params.approveAllForUser) {
      targets = await listPendingReviewsByUser(env.HODOR_DB, botId, targetUserId);
    } else if (primary.status === "pending") {
      targets = [primary];
    } else {
      return {
        ok: false,
        error: `审核记录 #${params.reviewId} 当前状态为 ${primary.status}，无法重复放行`,
        status: 409,
      };
    }
  } else if (params.userId !== undefined) {
    targetUserId = params.userId;
    targets = await listPendingReviewsByUser(env.HODOR_DB, botId, targetUserId);
    if (targets.length === 0) {
      return { ok: false, error: `用户 ${targetUserId} 当前没有待审消息`, status: 404 };
    }
  } else {
    return { ok: false, error: "必须提供 review_id 或 user_id", status: 400 };
  }

  const snapshot = await getGovernanceSnapshot(env.HODOR_DB, botId, targetUserId);
  if (!snapshot) {
    return { ok: false, error: `用户 ${targetUserId} 档案不存在`, status: 404 };
  }
  if (snapshot.isBanned) {
    return { ok: false, error: `用户 ${targetUserId} 已被封禁，请先解封后再放行`, status: 409 };
  }

  if (params.trustUser === true) {
    await setUserTrusted(env.HODOR_DB, botId, targetUserId, true);
  }
  const effectiveRisk = params.markRisk === true ? true : snapshot.isRisk;
  if (params.markRisk === true) {
    await setRisk(env.HODOR_DB, botId, targetUserId, true);
  }

  const client = createTelegramClient(env.TELEGRAM_BOT_TOKEN);
  const settings = await getVerificationSettings(env.HODOR_DB);

  const approvedIds: number[] = [];
  let deliveredCount = 0;
  let lastThreadId: number | null = null;

  for (const row of targets) {
    const claimed = await claimReviewForApproval(
      env.HODOR_DB,
      botId,
      row.id,
      params.reviewer,
      params.reason,
    );
    if (!claimed) continue;

    const payload = parseContentPayload(row.payload_json);
    if (!payload) {
      approvedIds.push(row.id);
      continue;
    }

    try {
      const delivered = await deliverInboundPayload(env, client, {
        botId,
        supportChatId,
        user: {
          id: targetUserId,
          first_name: snapshot.firstName,
          last_name: snapshot.lastName,
          username: snapshot.username,
          firstSeenAt: snapshot.firstSeenAt,
          isRisk: effectiveRisk,
          displayChanged: false,
        },
        privateMsgId: row.private_msg_id,
        payload,
        settings,
      });
      approvedIds.push(row.id);
      if (delivered.delivered) deliveredCount++;
      if (delivered.threadId !== undefined) lastThreadId = delivered.threadId;
    } catch (error) {
      // Telegram 可重试错误：回滚该条状态，防丢消息
      await revertReviewToPending(env.HODOR_DB, botId, row.id);
      throw error;
    }
  }

  const trimmedNote = params.note?.trim();
  if (trimmedNote) {
    const safeNote = [...trimmedNote].slice(0, NOTE_MAX_CODEPOINTS).join("");
    await setTopicNote(env.HODOR_DB, botId, targetUserId, safeNote);
    await editPinnedBestEffort(env, client, botId, targetUserId);
  } else if (params.markRisk === true) {
    await editPinnedBestEffort(env, client, botId, targetUserId);
  }

  return {
    ok: true,
    user_id: targetUserId,
    approved_ids: approvedIds,
    delivered_count: deliveredCount,
    trusted: params.trustUser === true || snapshot.isTrusted,
    marked_risk: effectiveRisk,
    thread_id: lastThreadId,
  };
}

export interface BanSpammerParams {
  userId: number;
  reason: string;
  deleteTopic?: boolean;
  notifyGeneral?: boolean;
  reviewer: string;
}

export async function banSpammerAction(
  env: Cloudflare.Env,
  botId: number,
  params: BanSpammerParams,
): Promise<{
  ok: true;
  user_id: number;
  banned: boolean;
  spam_reviews_marked: number;
  topic_deleted: boolean;
  reason: string;
}> {
  const reason = params.reason.trim() || "Muse 判定黑灰产/垃圾广告";
  const marked = await markUserPendingReviewsSpam(
    env.HODOR_DB,
    botId,
    params.userId,
    reason,
    params.reviewer,
  );

  const shouldBan = env.SPAM_AUTO_BAN !== "false";
  if (shouldBan) {
    await setBanned(env.HODOR_DB, botId, params.userId, true);
  }

  let topicDeleted = false;
  const supportChatId = parseSupportChatId(env);
  if (params.deleteTopic !== false && supportChatId !== null) {
    const priorTopic = await findTopicByUser(env.HODOR_DB, botId, params.userId);
    if (priorTopic !== null) {
      const client = createTelegramClient(env.TELEGRAM_BOT_TOKEN);
      const del = await client.deleteForumTopic({
        chat_id: supportChatId,
        message_thread_id: priorTopic.thread_id,
      });
      await deleteTopicBinding(env.HODOR_DB, botId, params.userId);
      topicDeleted = del.ok;
    }
  }

  if (params.notifyGeneral === true && supportChatId !== null) {
    const client = createTelegramClient(env.TELEGRAM_BOT_TOKEN);
    const notice = await client.sendMessage({
      chat_id: supportChatId,
      text: `🛡 Muse 已拦截广告用户 ${params.userId}：${reason}`,
    });
    if (!notice.ok) {
      console.warn(`[moderation] General 拦截通知发送失败（跳过）：${notice.errorMessage ?? "no detail"}`);
    }
  }

  return {
    ok: true,
    user_id: params.userId,
    banned: shouldBan,
    spam_reviews_marked: marked,
    topic_deleted: topicDeleted,
    reason,
  };
}

export async function rejectReviewAction(
  env: Cloudflare.Env,
  botId: number,
  params: { reviewId: number; reason: string; reviewer: string },
): Promise<{ ok: true; review_id: number } | { ok: false; error: string; status: number }> {
  const existing = await getReviewById(env.HODOR_DB, botId, params.reviewId);
  if (!existing) {
    return { ok: false, error: `审核记录 #${params.reviewId} 不存在`, status: 404 };
  }
  const changed = await markReviewRejected(
    env.HODOR_DB,
    botId,
    params.reviewId,
    params.reason.trim() || "已拒绝",
    params.reviewer,
  );
  if (!changed) {
    return {
      ok: false,
      error: `审核记录 #${params.reviewId} 当前状态为 ${existing.status}，无法拒绝`,
      status: 409,
    };
  }
  return { ok: true, review_id: params.reviewId };
}

export async function getReviewMediaAction(
  env: Cloudflare.Env,
  botId: number,
  reviewId: number,
): Promise<
  | {
      ok: true;
      review_id: number;
      content_type: string;
      mime_type: string;
      byte_length: number;
      bytes: Uint8Array;
      base64: string;
    }
  | { ok: false; error: string; status: number }
> {
  const row = await getReviewById(env.HODOR_DB, botId, reviewId);
  if (!row) {
    return { ok: false, error: `审核记录 #${reviewId} 不存在`, status: 404 };
  }
  const payload = parseContentPayload(row.payload_json);
  if (!payload?.fileId) {
    return { ok: false, error: `审核记录 #${reviewId} 不包含媒体文件`, status: 400 };
  }

  const client = createTelegramClient(env.TELEGRAM_BOT_TOKEN);
  const fileInfo = await client.getFile({ file_id: payload.fileId });
  if (!fileInfo.ok) {
    return {
      ok: false,
      error: `获取 Telegram 文件信息失败：${fileInfo.errorMessage ?? "unknown"}`,
      status: fileInfo.kind === "retryable" ? 502 : 400,
    };
  }
  if (!fileInfo.result.file_path) {
    return { ok: false, error: "Telegram 未返回有效 file_path（文件可能超过 20MB 限制）", status: 400 };
  }

  const downloaded = await client.downloadFile(fileInfo.result.file_path);
  if (!downloaded.ok) {
    return {
      ok: false,
      error: `下载媒体失败：${downloaded.errorMessage ?? "unknown"}`,
      status: downloaded.errorCode === 413 ? 413 : downloaded.kind === "retryable" ? 502 : 400,
    };
  }

  return {
    ok: true,
    review_id: reviewId,
    content_type: row.content_type,
    mime_type: downloaded.result.contentType,
    byte_length: downloaded.result.bytes.byteLength,
    bytes: downloaded.result.bytes,
    base64: bytesToBase64(downloaded.result.bytes),
  };
}
