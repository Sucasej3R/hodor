/**
 * Meta Muse 接入路由（Streamable HTTP MCP `/mcp` + 对称 REST API `/api/muse/*`）：
 *
 * 鉴权：统一使用常量时间比较校验 `MUSE_API_SECRET`（`Authorization: Bearer <secret>`
 * 或 `X-Muse-Token: <secret>`）。未配置 `MUSE_API_SECRET` 时 fail-closed 返回 503。
 *
 * MCP 工具集（7 个）：
 * 1. list_pending_reviews   — 拉取待审/历史消息（含昵称、Bio、关联频道、隐藏链接、转发来源、最近 5 条上下文）
 * 2. get_review_media       — 代理下载图片/贴纸并返回 MCP 原生 image 块（base64），供 Muse 视觉识图
 * 3. approve_review         — 放行暂扣消息并转发至客服群（支持 trust_user / mark_risk / note / approve_all_for_user）
 * 4. ban_spammer            — 标记 spam + 封禁 + 删除既有话题 + 可选 General 简报
 * 5. reject_review          — 丢弃单条待审消息但不封禁
 * 6. manage_spam_keywords   — 读取或动态增删 D1 敏感词库（沉淀新黑产话术）
 * 7. get_moderation_stats   — 查看当前待审数、24h 拦截/放行统计、审核开关状态
 */
import { parseMuseApiSecret, timingSafeEqualStrings } from "../env";
import { VERSION } from "../generated/version";
import {
  BUILTIN_SPAM_KEYWORDS,
  getDbSpamKeywords,
  updateDbSpamKeywords,
} from "../pipeline/antispam";
import {
  approveReviewAction,
  banSpammerAction,
  getReviewMediaAction,
  listReviewsEnriched,
  rejectReviewAction,
} from "../pipeline/moderation";
import { getSingleBotId } from "../store/bots";
import { getModerationStats, type ModerationStatus } from "../store/moderation";
import { getModerationEnabled } from "../store/settings";

const SUPPORTED_MCP_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_MCP_VERSION = "2025-03-26";
const VALID_STATUSES = new Set<ModerationStatus>(["pending", "approved", "spam", "rejected"]);

const SERVER_INSTRUCTIONS = `你是 Hodor Telegram 客服私聊机器人的反垃圾广告审核官（模式 A2：新陌生用户消息先暂扣在审核队列，放行后才会转发给客服）。
审核流程建议：
1. 先调 list_pending_reviews 拉取待审消息，重点核查 sender.bio、sender.personal_chat、extracted_links、forward_source 和 recent_messages。
2. 如果 can_inspect_image=true（图片海报/二维码/贴纸），必须调 get_review_media 视觉看图后再裁决。
3. 明确为黑灰产、引流、色情、博彩、诈骗、代发、换U跑分或简介/主页挂广告的：调 ban_spammer 封禁；若发现新的高频广告关键词，调 manage_spam_keywords(action="add") 沉淀到本地 0ms 词库。
4. 仅发“你好/在吗”且无明显广告特征的试探消息：可调 approve_review(trust_user=false) 先放行但不信任，以便第二句真发广告时继续拦截。
5. 确认为正常咨询/售后用户：调 approve_review(trust_user=true, approve_all_for_user=true) 放行并设为信任。
6. 疑似但拿不准的灰产：调 approve_review(trust_user=false, mark_risk=true, note="...") 放行并标红提醒人工留意。`;

const MCP_TOOLS = [
  {
    name: "list_pending_reviews",
    description:
      "列出 Hodor 审核队列中的消息（默认仅 pending 待审），每条包含发送者昵称、个人简介(bio)、主页关联频道(personal_chat)、消息文本/caption、隐藏超链、转发来源、是否含可查图片以及该用户最近 5 条上下文。",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "approved", "spam", "rejected"],
          description: "筛选状态，默认 pending",
        },
        user_id: {
          type: "integer",
          description: "可选：仅查看指定 Telegram user_id 的审核记录",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "返回条数上限（1-100，默认 20）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_review_media",
    description:
      "下载指定待审消息的图片/贴纸媒体并以图像形式返回（上限 4MB），用于视觉识别二维码、广告海报、联系方式图片。",
    inputSchema: {
      type: "object",
      properties: {
        review_id: {
          type: "integer",
          description: "待审记录 ID（来自 list_pending_reviews）",
        },
      },
      required: ["review_id"],
      additionalProperties: false,
    },
  },
  {
    name: "approve_review",
    description:
      "放行暂扣的待审消息并立即转发到 Telegram 客服群对应话题。对模糊的“你好”问候建议传 trust_user=false；确认正常用户传 trust_user=true。",
    inputSchema: {
      type: "object",
      properties: {
        review_id: {
          type: "integer",
          description: "要放行的审核记录 ID（与 user_id 二选一）",
        },
        user_id: {
          type: "integer",
          description: "按用户 ID 批量放行该用户全部待审消息（与 review_id 二选一）",
        },
        trust_user: {
          type: "boolean",
          description: "是否将该用户设为信任（true 后该用户后续消息直通客服群不再暂扣；默认 false）",
        },
        approve_all_for_user: {
          type: "boolean",
          description: "传 review_id 时是否顺带按顺序放行该用户其余全部待审消息（默认 false）",
        },
        mark_risk: {
          type: "boolean",
          description: "是否将该用户标为高危用户（在客服群醒目提醒人工留意）",
        },
        note: {
          type: "string",
          description: "可选：写入该用户话题置顶卡的审核备注",
        },
        reason: {
          type: "string",
          description: "可选：记录放行理由",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ban_spammer",
    description:
      "判定用户为广告/黑灰产：将其全部待审消息标为 spam、永久封禁该用户，并清理其在客服群可能已存在的话题（确保客服群零垃圾）。",
    inputSchema: {
      type: "object",
      properties: {
        user_id: {
          type: "integer",
          description: "要封禁的 Telegram user_id",
        },
        reason: {
          type: "string",
          description: "封禁与拦截原因（简洁描述广告类型/证据）",
        },
        delete_topic: {
          type: "boolean",
          description: "若客服群已有该用户话题是否删除并解绑（默认 true）",
        },
        notify_general: {
          type: "boolean",
          description: "是否在客服群 General 发送一行拦截战报（默认 false，静默拦截）",
        },
      },
      required: ["user_id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "reject_review",
    description: "丢弃单条待审消息（不转发给客服），但不封禁用户。",
    inputSchema: {
      type: "object",
      properties: {
        review_id: {
          type: "integer",
          description: "审核记录 ID",
        },
        reason: {
          type: "string",
          description: "丢弃原因",
        },
      },
      required: ["review_id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "manage_spam_keywords",
    description:
      "查看或维护 Hodor 的 D1 动态敏感词库（支持普通词及 re:正则表达式）。发现新型黑产话术时添加进去，后续同类广告将在 0ms 本地秒杀。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "add", "remove"],
          description: "操作类型：list 查看、add 追加、remove 移除",
        },
        keywords: {
          type: "array",
          items: { type: "string" },
          description: "add / remove 时的关键词列表（可带 re: 前缀表示正则）",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "get_moderation_stats",
    description: "获取当前 Muse 审核开关状态、待审队列数量、近 24 小时放行/拦截统计及已信任用户数。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    if (Number.isSafeInteger(n) && n > 0) return n;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, X-Muse-Token, Mcp-Session-Id",
  };
}

function jsonWithCors(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { ...corsHeaders(), ...extraHeaders },
  });
}

function extractPresentedSecret(request: Request): string {
  const auth = request.headers.get("authorization");
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  const headerToken = request.headers.get("x-muse-token");
  if (headerToken) return headerToken.trim();
  return "";
}

async function authenticateMuse(request: Request, env: Cloudflare.Env): Promise<Response | null> {
  const expected = parseMuseApiSecret(env);
  if (expected === null) {
    return jsonWithCors(
      { error: "muse_not_configured", message: "未配置 MUSE_API_SECRET，Muse 审核端点未启用" },
      503,
    );
  }
  const presented = extractPresentedSecret(request);
  if (!presented || !(await timingSafeEqualStrings(presented, expected))) {
    return jsonWithCors(
      { error: "unauthorized", message: "无效或缺失 Bearer Token" },
      401,
      { "www-authenticate": 'Bearer realm="hodor-muse"' },
    );
  }
  return null;
}

async function resolveBotIdOrError(env: Cloudflare.Env): Promise<{ botId: number } | { error: Response }> {
  const botId = await getSingleBotId(env.HODOR_DB);
  if (botId === null) {
    return {
      error: jsonWithCors(
        { error: "bot_not_initialized", message: "bots 表为空，请先访问 /setwebhook/<ADMIN_SECRET> 完成绑定" },
        503,
      ),
    };
  }
  return { botId };
}

function buildOpenApiSpec(origin: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Hodor Muse Moderation API",
      version: VERSION,
      description: "Meta Muse 接管 Hodor Telegram 私聊反广告审核的 REST 接口（模式 A2）",
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      "/api/muse/stats": {
        get: {
          operationId: "getModerationStats",
          summary: "获取待审队列与近 24 小时统计",
          responses: { "200": { description: "统计对象" } },
        },
      },
      "/api/muse/reviews": {
        get: {
          operationId: "listPendingReviews",
          summary: "拉取待审消息（含 Bio、关联频道、链接、转发来源与历史上下文）",
          parameters: [
            { name: "status", in: "query", schema: { type: "string", enum: ["pending", "approved", "spam", "rejected"] } },
            { name: "user_id", in: "query", schema: { type: "integer" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
          ],
          responses: { "200": { description: "审核列表" } },
        },
      },
      "/api/muse/reviews/{id}/media": {
        get: {
          operationId: "getReviewMedia",
          summary: "获取待审消息的图片/媒体（支持 ?format=base64 或直接返回二进制）",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "integer" } },
            { name: "format", in: "query", schema: { type: "string", enum: ["raw", "base64"] } },
          ],
          responses: { "200": { description: "媒体内容" } },
        },
      },
      "/api/muse/reviews/{id}/approve": {
        post: {
          operationId: "approveReview",
          summary: "放行待审消息并转发至客服群",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    trust_user: { type: "boolean" },
                    approve_all_for_user: { type: "boolean" },
                    mark_risk: { type: "boolean" },
                    note: { type: "string" },
                    reason: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "放行结果" } },
        },
      },
      "/api/muse/reviews/{id}/reject": {
        post: {
          operationId: "rejectReview",
          summary: "丢弃单条待审消息不封号",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { reason: { type: "string" } },
                },
              },
            },
          },
          responses: { "200": { description: "拒绝结果" } },
        },
      },
      "/api/muse/users/{userId}/ban": {
        post: {
          operationId: "banSpammer",
          summary: "判定广告并封禁用户、清理已有话题",
          parameters: [{ name: "userId", in: "path", required: true, schema: { type: "integer" } }],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["reason"],
                  properties: {
                    reason: { type: "string" },
                    delete_topic: { type: "boolean", default: true },
                    notify_general: { type: "boolean", default: false },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "封禁结果" } },
        },
      },
      "/api/muse/keywords": {
        get: {
          operationId: "listSpamKeywords",
          summary: "查看当前敏感词库",
          responses: { "200": { description: "词库状态" } },
        },
        post: {
          operationId: "updateSpamKeywords",
          summary: "动态增删 D1 敏感词库",
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["action", "keywords"],
                  properties: {
                    action: { type: "string", enum: ["add", "remove"] },
                    keywords: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "更新结果" } },
        },
      },
    },
  };
}

type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

async function executeMcpTool(
  env: Cloudflare.Env,
  botId: number,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<{ content: McpContentBlock[]; isError?: boolean }> {
  try {
    if (toolName === "list_pending_reviews") {
      const statusRaw = asNonEmptyString(rawArgs.status) as ModerationStatus | undefined;
      const status: ModerationStatus =
        statusRaw && VALID_STATUSES.has(statusRaw) ? statusRaw : "pending";
      const userId = asPositiveInt(rawArgs.user_id);
      const limit = asPositiveInt(rawArgs.limit) ?? 20;
      const reviews = await listReviewsEnriched(env, botId, { status, userId, limit });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status, count: reviews.length, reviews }, null, 2),
          },
        ],
      };
    }

    if (toolName === "get_review_media") {
      const reviewId = asPositiveInt(rawArgs.review_id);
      if (reviewId === undefined) {
        return {
          isError: true,
          content: [{ type: "text", text: "参数错误：review_id 必须为正整数" }],
        };
      }
      const media = await getReviewMediaAction(env, botId, reviewId);
      if (!media.ok) {
        return { isError: true, content: [{ type: "text", text: media.error }] };
      }
      if (media.mime_type.startsWith("image/")) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                review_id: media.review_id,
                content_type: media.content_type,
                mime_type: media.mime_type,
                byte_length: media.byte_length,
              }),
            },
            {
              type: "image",
              data: media.base64,
              mimeType: media.mime_type,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              review_id: media.review_id,
              content_type: media.content_type,
              mime_type: media.mime_type,
              byte_length: media.byte_length,
              note: "非图片媒体，未内联为 image 块",
            }),
          },
        ],
      };
    }

    if (toolName === "approve_review") {
      const result = await approveReviewAction(env, botId, {
        reviewId: asPositiveInt(rawArgs.review_id),
        userId: asPositiveInt(rawArgs.user_id),
        trustUser: asBoolean(rawArgs.trust_user),
        approveAllForUser: asBoolean(rawArgs.approve_all_for_user),
        markRisk: asBoolean(rawArgs.mark_risk),
        note: asNonEmptyString(rawArgs.note),
        reason: asNonEmptyString(rawArgs.reason),
        reviewer: "muse",
      });
      if (!result.ok) {
        return { isError: true, content: [{ type: "text", text: result.error }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }

    if (toolName === "ban_spammer") {
      const userId = asPositiveInt(rawArgs.user_id);
      const reason = asNonEmptyString(rawArgs.reason);
      if (userId === undefined || !reason) {
        return {
          isError: true,
          content: [{ type: "text", text: "参数错误：必须提供正整数 user_id 与非空 reason" }],
        };
      }
      const result = await banSpammerAction(env, botId, {
        userId,
        reason,
        deleteTopic: asBoolean(rawArgs.delete_topic),
        notifyGeneral: asBoolean(rawArgs.notify_general),
        reviewer: "muse",
      });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }

    if (toolName === "reject_review") {
      const reviewId = asPositiveInt(rawArgs.review_id);
      const reason = asNonEmptyString(rawArgs.reason) ?? "Muse 拒绝";
      if (reviewId === undefined) {
        return {
          isError: true,
          content: [{ type: "text", text: "参数错误：review_id 必须为正整数" }],
        };
      }
      const result = await rejectReviewAction(env, botId, {
        reviewId,
        reason,
        reviewer: "muse",
      });
      if (!result.ok) {
        return { isError: true, content: [{ type: "text", text: result.error }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }

    if (toolName === "manage_spam_keywords") {
      const action = asNonEmptyString(rawArgs.action);
      if (action === "list") {
        const dbKeywords = await getDbSpamKeywords(env.HODOR_DB);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  builtin_enabled: env.SPAM_PRESET_ENABLED !== "false",
                  builtin_count: BUILTIN_SPAM_KEYWORDS.length,
                  db_keywords: dbKeywords,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      const words = Array.isArray(rawArgs.keywords)
        ? rawArgs.keywords.filter((w): w is string => typeof w === "string" && w.trim() !== "")
        : [];
      if (action === "add") {
        if (words.length === 0) {
          return { isError: true, content: [{ type: "text", text: "请提供非空 keywords 数组" }] };
        }
        const updated = await updateDbSpamKeywords(env.HODOR_DB, (curr) => [...curr, ...words]);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ action: "add", added: words, total_db_keywords: updated.length, db_keywords: updated }, null, 2),
            },
          ],
        };
      }
      if (action === "remove") {
        if (words.length === 0) {
          return { isError: true, content: [{ type: "text", text: "请提供非空 keywords 数组" }] };
        }
        const removeSet = new Set(words.map((w) => w.trim()));
        const updated = await updateDbSpamKeywords(env.HODOR_DB, (curr) =>
          curr.filter((w) => !removeSet.has(w)),
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ action: "remove", removed: words, total_db_keywords: updated.length, db_keywords: updated }, null, 2),
            },
          ],
        };
      }
      return {
        isError: true,
        content: [{ type: "text", text: "不支持的 action，仅支持 list / add / remove" }],
      };
    }

    if (toolName === "get_moderation_stats") {
      const [stats, enabled] = await Promise.all([
        getModerationStats(env.HODOR_DB, botId),
        getModerationEnabled(env.HODOR_DB),
      ]);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ moderation_enabled: enabled, ...stats }, null, 2),
          },
        ],
      };
    }

    return { isError: true, content: [{ type: "text", text: `未知工具：${toolName}` }] };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: `执行失败：${detail}` }] };
  }
}

/** Streamable HTTP MCP 入口（POST /mcp & OPTIONS /mcp） */
export async function handleMuseMcp(request: Request, env: Cloudflare.Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  const authError = await authenticateMuse(request, env);
  if (authError) return authError;

  if (request.method !== "POST") {
    return jsonWithCors(
      { error: "method_not_allowed", message: "MCP 端点仅接受 POST JSON-RPC 2.0 请求" },
      405,
      { allow: "POST, OPTIONS" },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonWithCors(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400,
    );
  }

  if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonWithCors(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } },
      400,
    );
  }

  const hasId = Object.prototype.hasOwnProperty.call(body, "id") && body.id !== undefined;
  const id = hasId ? (body.id as string | number | null) : undefined;
  const method = body.method;
  const params = isRecord(body.params) ? body.params : {};

  // JSON-RPC Notification（无 id）：按 MCP 规范返回 202 Accepted
  if (!hasId || method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: corsHeaders() });
  }

  if (method === "initialize") {
    const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requested) ? requested : DEFAULT_MCP_VERSION;
    return jsonWithCors({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "hodor-muse-moderation", version: VERSION },
        instructions: SERVER_INSTRUCTIONS,
      },
    });
  }

  if (method === "ping") {
    return jsonWithCors({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return jsonWithCors({
      jsonrpc: "2.0",
      id,
      result: { tools: MCP_TOOLS },
    });
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs = isRecord(params.arguments) ? params.arguments : {};
    if (!toolName) {
      return jsonWithCors({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Missing tool name" },
      });
    }
    const botRes = await resolveBotIdOrError(env);
    if ("error" in botRes) {
      return jsonWithCors({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "bots 表为空，请先访问 /setwebhook/<ADMIN_SECRET> 完成绑定",
            },
          ],
        },
      });
    }
    const result = await executeMcpTool(env, botRes.botId, toolName, toolArgs);
    return jsonWithCors({ jsonrpc: "2.0", id, result });
  }

  return jsonWithCors({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

/** 对称 REST API 入口（/api/muse/*） */
export async function handleMuseRest(request: Request, env: Cloudflare.Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  const authError = await authenticateMuse(request, env);
  if (authError) return authError;

  const url = new URL(request.url);
  const subpath = url.pathname.slice("/api/muse".length) || "/";

  if (request.method === "GET" && subpath === "/openapi.json") {
    return jsonWithCors(buildOpenApiSpec(url.origin));
  }

  const botRes = await resolveBotIdOrError(env);
  if ("error" in botRes) return botRes.error;
  const { botId } = botRes;

  if (request.method === "GET" && subpath === "/stats") {
    const [stats, enabled] = await Promise.all([
      getModerationStats(env.HODOR_DB, botId),
      getModerationEnabled(env.HODOR_DB),
    ]);
    return jsonWithCors({ moderation_enabled: enabled, ...stats });
  }

  if (request.method === "GET" && subpath === "/reviews") {
    const statusParam = url.searchParams.get("status") as ModerationStatus | null;
    const status: ModerationStatus =
      statusParam && VALID_STATUSES.has(statusParam) ? statusParam : "pending";
    const userId = asPositiveInt(url.searchParams.get("user_id"));
    const limit = asPositiveInt(url.searchParams.get("limit")) ?? 20;
    const reviews = await listReviewsEnriched(env, botId, { status, userId, limit });
    return jsonWithCors({ status, count: reviews.length, reviews });
  }

  const mediaMatch = subpath.match(/^\/reviews\/(\d+)\/media$/);
  if (request.method === "GET" && mediaMatch) {
    const reviewId = asPositiveInt(mediaMatch[1]);
    if (reviewId === undefined) return jsonWithCors({ error: "invalid_review_id" }, 400);
    const media = await getReviewMediaAction(env, botId, reviewId);
    if (!media.ok) return jsonWithCors({ error: media.error }, media.status);
    if (url.searchParams.get("format") === "base64") {
      return jsonWithCors({
        review_id: media.review_id,
        content_type: media.content_type,
        mime_type: media.mime_type,
        byte_length: media.byte_length,
        base64: media.base64,
      });
    }
    return new Response(media.bytes, {
      status: 200,
      headers: {
        ...corsHeaders(),
        "content-type": media.mime_type,
        "cache-control": "private, max-age=300",
      },
    });
  }

  const approveMatch = subpath.match(/^\/reviews\/(\d+)\/approve$/);
  if (request.method === "POST" && approveMatch) {
    const reviewId = asPositiveInt(approveMatch[1]);
    if (reviewId === undefined) return jsonWithCors({ error: "invalid_review_id" }, 400);
    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json();
      if (isRecord(parsed)) body = parsed;
    } catch {
      // 允许空 body
    }
    const result = await approveReviewAction(env, botId, {
      reviewId,
      trustUser: asBoolean(body.trust_user),
      approveAllForUser: asBoolean(body.approve_all_for_user),
      markRisk: asBoolean(body.mark_risk),
      note: asNonEmptyString(body.note),
      reason: asNonEmptyString(body.reason),
      reviewer: "muse",
    });
    if (!result.ok) return jsonWithCors({ error: result.error }, result.status);
    return jsonWithCors(result);
  }

  const rejectMatch = subpath.match(/^\/reviews\/(\d+)\/reject$/);
  if (request.method === "POST" && rejectMatch) {
    const reviewId = asPositiveInt(rejectMatch[1]);
    if (reviewId === undefined) return jsonWithCors({ error: "invalid_review_id" }, 400);
    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json();
      if (isRecord(parsed)) body = parsed;
    } catch {
      // 允许空 body
    }
    const result = await rejectReviewAction(env, botId, {
      reviewId,
      reason: asNonEmptyString(body.reason) ?? "Muse 拒绝",
      reviewer: "muse",
    });
    if (!result.ok) return jsonWithCors({ error: result.error }, result.status);
    return jsonWithCors(result);
  }

  const banMatch = subpath.match(/^\/users\/(\d+)\/ban$/);
  if (request.method === "POST" && banMatch) {
    const userId = asPositiveInt(banMatch[1]);
    if (userId === undefined) return jsonWithCors({ error: "invalid_user_id" }, 400);
    let body: Record<string, unknown> = {};
    try {
      const parsed = await request.json();
      if (isRecord(parsed)) body = parsed;
    } catch {
      // 允许空 body
    }
    const result = await banSpammerAction(env, botId, {
      userId,
      reason: asNonEmptyString(body.reason) ?? "Muse 判定黑灰产/垃圾广告",
      deleteTopic: asBoolean(body.delete_topic),
      notifyGeneral: asBoolean(body.notify_general),
      reviewer: "muse",
    });
    return jsonWithCors(result);
  }

  if (subpath === "/keywords") {
    if (request.method === "GET") {
      const dbKeywords = await getDbSpamKeywords(env.HODOR_DB);
      return jsonWithCors({
        builtin_enabled: env.SPAM_PRESET_ENABLED !== "false",
        builtin_count: BUILTIN_SPAM_KEYWORDS.length,
        db_keywords: dbKeywords,
      });
    }
    if (request.method === "POST") {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonWithCors({ error: "invalid_json" }, 400);
      }
      if (!isRecord(body)) return jsonWithCors({ error: "invalid_body" }, 400);
      const action = asNonEmptyString(body.action);
      const words = Array.isArray(body.keywords)
        ? body.keywords.filter((w): w is string => typeof w === "string" && w.trim() !== "")
        : [];
      if (words.length === 0) return jsonWithCors({ error: "keywords_required" }, 400);
      if (action === "add") {
        const updated = await updateDbSpamKeywords(env.HODOR_DB, (curr) => [...curr, ...words]);
        return jsonWithCors({ action: "add", added: words, db_keywords: updated });
      }
      if (action === "remove") {
        const removeSet = new Set(words.map((w) => w.trim()));
        const updated = await updateDbSpamKeywords(env.HODOR_DB, (curr) =>
          curr.filter((w) => !removeSet.has(w)),
        );
        return jsonWithCors({ action: "remove", removed: words, db_keywords: updated });
      }
      return jsonWithCors({ error: "invalid_action" }, 400);
    }
  }

  return jsonWithCors({ error: "not_found" }, 404);
}
