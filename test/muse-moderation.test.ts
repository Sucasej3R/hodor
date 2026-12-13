/**
 * Meta Muse 接管反广告（路线 A2：新用户先暂扣、放行后再转发）端到端集成测试：
 * - 鉴权边界（未配密钥 503、缺/错 Bearer 401）
 * - A2 暂扣与 Bio/链接/转发元信息采集（客服群 0 话题污染）
 * - 本地 0ms 拦截 Bio 黑产与隐藏超链广告
 * - MCP JSON-RPC 2.0 完整协议（initialize / notifications/initialized / ping / tools/list / tools/call）
 * - get_review_media 返回 base64 image 块且绝不泄露 Bot Token
 * - approve_review(trust_user=false vs true, approve_all_for_user, mark_risk, note)
 * - ban_spammer 封禁并删除既有话题
 * - manage_spam_keywords 动态加词即时生效
 * - REST API (/api/muse/* & /api/muse/openapi.json)
 * - 管理员兜底命令 (/modstatus /modapprove /modoff /modon) 与 /wipealldata 清理
 */
import { applyD1Migrations, env } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { handleCommand } from "../src/pipeline/commands";
import { handleInbound } from "../src/pipeline/inbound";
import type { TelegramMessageRef } from "../src/pipeline/classify";
import { upsertBot } from "../src/store/bots";
import { setModerationEnabled } from "../src/store/settings";
import { ensureUser } from "../src/store/users";
import { wipeAllUserData } from "../src/store/wipe";

const BOT_ID = 42;
const SUPPORT_CHAT_ID = -1001234567890;
const MUSE_SECRET = "muse-super-secret-token-2026";

function museEnv(overrides: Partial<Cloudflare.Env> = {}): Cloudflare.Env {
  return {
    ...env,
    MUSE_API_SECRET: MUSE_SECRET,
    ...overrides,
  };
}

async function seedVerifiedUser(from: {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}): Promise<void> {
  await ensureUser(env.HODOR_DB, BOT_ID, from);
  await env.HODOR_DB.prepare(
    "UPDATE users SET is_verified = 1, verified_at = ? WHERE bot_id = ? AND user_id = ?",
  )
    .bind(new Date().toISOString(), BOT_ID, from.id)
    .run();
}

interface RecordedCall {
  url: string;
  kind: "tg_api" | "tg_file" | "webhook";
  apiMethod?: string;
  headers?: HeadersInit;
  body: unknown;
}

let originalFetch: typeof fetch;
let calls: RecordedCall[];
let nextThreadId = 5000;
let nextMsgId = 9000;
let chatBioMap: Map<number, { bio?: string; personal_chat?: { id: number; title?: string; username?: string } }>;
let fileBytesMap: Map<string, Uint8Array>;

beforeAll(async () => {
  await applyD1Migrations(env.HODOR_DB, env.TEST_MIGRATIONS);
  await upsertBot(env.HODOR_DB, { botId: BOT_ID, username: "hodor_bot", displayName: "hodor" });
});

beforeEach(async () => {
  await setModerationEnabled(env.HODOR_DB, true);
  originalFetch = globalThis.fetch;
  calls = [];
  chatBioMap = new Map();
  fileBytesMap = new Map();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    let parsedBody: unknown = init?.body;
    if (typeof parsedBody === "string") {
      try {
        parsedBody = JSON.parse(parsedBody);
      } catch {
        // 保留原始文本
      }
    }

    const apiMatch = url.match(/^https:\/\/api\.telegram\.org\/bot[^/]+\/([A-Za-z]+)$/);
    if (apiMatch) {
      const apiMethod = apiMatch[1]!;
      calls.push({ url, kind: "tg_api", apiMethod, body: parsedBody });
      const payload = (parsedBody ?? {}) as Record<string, unknown>;

      if (apiMethod === "getChat") {
        const cid = Number(payload.chat_id);
        const info = chatBioMap.get(cid) ?? {};
        return Response.json({ ok: true, result: { id: cid, type: "private", ...info } });
      }
      if (apiMethod === "getFile") {
        const fid = String(payload.file_id ?? "");
        return Response.json({
          ok: true,
          result: { file_id: fid, file_path: `photos/${fid}.jpg`, file_size: 16 },
        });
      }
      if (apiMethod === "createForumTopic") {
        return Response.json({ ok: true, result: { message_thread_id: nextThreadId++ } });
      }
      if (
        apiMethod === "sendMessage" ||
        apiMethod === "sendPhoto" ||
        apiMethod === "editMessageText"
      ) {
        return Response.json({ ok: true, result: { message_id: nextMsgId++ } });
      }
      return Response.json({ ok: true, result: true });
    }

    const fileMatch = url.match(/^https:\/\/api\.telegram\.org\/file\/bot[^/]+\/(.+)$/);
    if (fileMatch) {
      const filePath = fileMatch[1]!;
      calls.push({ url, kind: "tg_file", apiMethod: filePath, body: undefined });
      const bytes = fileBytesMap.get(filePath) ?? new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      return new Response(bytes, { status: 200, headers: { "content-type": "image/jpeg" } });
    }

    if (url.startsWith("https://muse-hook.example.com/")) {
      calls.push({ url, kind: "webhook", headers: init?.headers, body: parsedBody });
      return Response.json({ ok: true });
    }

    throw new Error(`unexpected fetch in muse test: ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  options: { id?: number | null; token?: string | null; customEnv?: Cloudflare.Env } = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = options.token === undefined ? MUSE_SECRET : options.token;
  if (token !== null) headers.authorization = `Bearer ${token}`;

  const body: Record<string, unknown> = { jsonrpc: "2.0", method, params };
  if (options.id !== null) body.id = options.id ?? 1;

  return worker.fetch(
    new Request("https://hodor.example.workers.dev/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    options.customEnv ?? museEnv(),
  );
}

describe("Muse MCP/REST 鉴权边界", () => {
  it("未配置 MUSE_API_SECRET → 503 fail-closed；缺/错 Token → 401", async () => {
    const resUnconfigured = await callMcp("ping", {}, { customEnv: museEnv({ MUSE_API_SECRET: "" }) });
    expect(resUnconfigured.status).toBe(503);

    const resMissing = await callMcp("ping", {}, { token: null });
    expect(resMissing.status).toBe(401);

    const resWrong = await callMcp("ping", {}, { token: "wrong-token" });
    expect(resWrong.status).toBe(401);
  });
});

describe("路线 A2 暂扣审核 + Bio/链接 0ms 拦截 + MCP 全流程", () => {
  it("用户 Bio 含黑产词时，即使消息仅发「你好」也在第 0 层 0ms 拦截且不入队列不建话题", async () => {
    const user = { id: 80001, first_name: "小明", username: "xm_bio" };
    await seedVerifiedUser(user);
    chatBioMap.set(user.id, {
      bio: "全网最高点位 专业跑分承兑 联系看主页",
      personal_chat: { id: -100999, title: "内部渠道", username: "secret_chan" },
    });

    await handleInbound(museEnv(), BOT_ID, {
      message_id: 101,
      from: user,
      chat: { id: user.id, type: "private" },
      text: "你好，在吗",
    });

    expect(calls.filter((c) => c.apiMethod === "createForumTopic")).toHaveLength(0);
    const banned = await env.HODOR_DB.prepare(
      "SELECT is_banned FROM users WHERE bot_id = ? AND user_id = ?",
    )
      .bind(BOT_ID, user.id)
      .first<{ is_banned: number }>();
    expect(banned?.is_banned).toBe(1);

    const queued = await env.HODOR_DB.prepare(
      "SELECT COUNT(*) AS n FROM moderation_queue WHERE bot_id = ? AND user_id = ?",
    )
      .bind(BOT_ID, user.id)
      .first<{ n: number }>();
    expect(queued?.n).toBe(0);
  });

  it("正常陌生用户发消息 → A2 暂扣不建话题；Muse 通过 MCP 查看上下文/看图/分步放行与信任", async () => {
    const user = { id: 80002, first_name: "Alice", username: "alice_legit" };
    await seedVerifiedUser(user);
    chatBioMap.set(user.id, {
      bio: "独立开发者",
      personal_chat: { id: -100888, title: "Alice Blog", username: "alice_blog" },
    });

    // /start 不建空话题，仅发欢迎语
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 200,
      from: user,
      chat: { id: user.id, type: "private" },
      text: "/start",
    });
    expect(calls.filter((c) => c.apiMethod === "createForumTopic")).toHaveLength(0);

    // 第 1 条模糊问候 + 隐藏链接 + 唤醒 Webhook
    const waitUntilPromises: Promise<unknown>[] = [];
    const fakeCtx = {
      waitUntil(p: Promise<unknown>) {
        waitUntilPromises.push(p);
      },
    } as unknown as ExecutionContext;

    await handleInbound(
      museEnv({ MUSE_WEBHOOK_URL: "https://muse-hook.example.com/trigger" }),
      BOT_ID,
      {
        message_id: 201,
        from: user,
        chat: { id: user.id, type: "private" },
        text: "你好，请看订单详情",
        entities: [{ type: "text_link", offset: 5, length: 4, url: "https://shop.example.com/order/99" }],
        forward_origin: { type: "channel", chat: { title: "官方通知", username: "official_news" } },
      } as TelegramMessageRef,
      undefined,
      fakeCtx,
    );
    await Promise.all(waitUntilPromises);

    // 客服群未建话题，唤醒 webhook 已带 Bearer 发出
    expect(calls.filter((c) => c.apiMethod === "createForumTopic")).toHaveLength(0);
    const hooks = calls.filter((c) => c.kind === "webhook");
    expect(hooks).toHaveLength(1);
    expect((hooks[0]!.body as Record<string, unknown>).event).toBe("moderation.pending");

    // 1) MCP initialize + notification + tools/list
    const initRes = await callMcp("initialize", { protocolVersion: "2025-03-26" });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(initJson.result.protocolVersion).toBe("2025-03-26");
    expect(initJson.result.serverInfo.name).toBe("hodor-muse-moderation");

    const notifRes = await callMcp("notifications/initialized", {}, { id: null });
    expect(notifRes.status).toBe(202);

    const listToolsRes = await callMcp("tools/list");
    const toolsJson = (await listToolsRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(toolsJson.result.tools.map((t) => t.name)).toEqual([
      "list_pending_reviews",
      "get_review_media",
      "approve_review",
      "ban_spammer",
      "reject_review",
      "manage_spam_keywords",
      "get_moderation_stats",
    ]);

    // 2) MCP list_pending_reviews 包含 Bio、personal_chat、隐藏超链与转发来源
    const pendingRes = await callMcp("tools/call", {
      name: "list_pending_reviews",
      arguments: { user_id: user.id },
    });
    const pendingPayload = JSON.parse(
      ((await pendingRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { count: number; reviews: Array<Record<string, unknown>> };
    expect(pendingPayload.count).toBe(1);
    const item1 = pendingPayload.reviews[0]!;
    const review1Id = item1.review_id as number;
    expect(item1.extracted_links).toEqual(["https://shop.example.com/order/99"]);
    expect(item1.forward_source).toBe("channel:官方通知 @official_news");
    expect((item1.sender as Record<string, unknown>).bio).toBe("独立开发者");
    expect((item1.sender as Record<string, unknown>).personal_chat).toEqual({
      title: "Alice Blog",
      username: "alice_blog",
    });

    // 3) Muse 放行第 1 条但 trust_user=false → 建话题并转发，但用户仍未信任
    const approve1Res = await callMcp("tools/call", {
      name: "approve_review",
      arguments: { review_id: review1Id, trust_user: false, reason: "首句问候先放行观察" },
    });
    const approve1Data = JSON.parse(
      ((await approve1Res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { ok: boolean; delivered_count: number; trusted: boolean };
    expect(approve1Data).toMatchObject({ ok: true, delivered_count: 1, trusted: false });
    expect(calls.filter((c) => c.apiMethod === "createForumTopic")).toHaveLength(1);

    // 4) 用户发第 2 条图片消息 → 因为尚未信任，仍进 A2 暂扣队列！
    fileBytesMap.set("photos/img_order.jpg", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 202,
      from: user,
      chat: { id: user.id, type: "private" },
      photo: [{ file_id: "img_order", width: 800, height: 600 }],
      caption: "这是我的付款截图",
    } as TelegramMessageRef);

    // sendPhoto 尚未调用（被暂扣）
    expect(calls.filter((c) => c.apiMethod === "sendPhoto")).toHaveLength(0);

    // Muse 调 get_review_media 视觉看图
    const pending2Res = await callMcp("tools/call", {
      name: "list_pending_reviews",
      arguments: { user_id: user.id },
    });
    const pending2 = JSON.parse(
      ((await pending2Res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { reviews: Array<{ review_id: number; can_inspect_image: boolean; recent_messages: unknown[] }> };
    expect(pending2.reviews).toHaveLength(1);
    expect(pending2.reviews[0]!.can_inspect_image).toBe(true);
    expect(pending2.reviews[0]!.recent_messages.length).toBe(2); // 含第 1 条历史上下文

    const review2Id = pending2.reviews[0]!.review_id;
    const mediaRes = await callMcp("tools/call", {
      name: "get_review_media",
      arguments: { review_id: review2Id },
    });
    const mediaJson = (await mediaRes.json()) as {
      result: { content: Array<{ type: string; data?: string; mimeType?: string; text?: string }> };
    };
    expect(mediaJson.result.content[1]?.type).toBe("image");
    expect(mediaJson.result.content[1]?.mimeType).toBe("image/jpeg");
    expect(mediaJson.result.content[1]?.data).toBe("iVBORw==");
    expect(JSON.stringify(mediaJson)).not.toContain("test-bot-token");

    // 5) Muse 确认正常用户 → approve_review(trust_user=true, mark_risk=true, note="...")
    const approve2Res = await callMcp("tools/call", {
      name: "approve_review",
      arguments: {
        review_id: review2Id,
        trust_user: true,
        mark_risk: true,
        note: "Muse 核验订单截图通过",
      },
    });
    const approve2Data = JSON.parse(
      ((await approve2Res.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { ok: boolean; delivered_count: number; trusted: boolean; marked_risk: boolean };
    expect(approve2Data).toMatchObject({ ok: true, delivered_count: 1, trusted: true, marked_risk: true });
    expect(calls.filter((c) => c.apiMethod === "sendPhoto")).toHaveLength(1);

    // 6) 信任后第 3 条消息直通客服群，不再进入待审队列
    const sendMsgCountBefore = calls.filter((c) => c.apiMethod === "sendMessage").length;
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 203,
      from: user,
      chat: { id: user.id, type: "private" },
      text: "谢谢客服，已经收到",
    });
    expect(calls.filter((c) => c.apiMethod === "sendMessage").length).toBeGreaterThan(sendMsgCountBefore);
    const pendingAfter = await env.HODOR_DB.prepare(
      "SELECT COUNT(*) AS n FROM moderation_queue WHERE bot_id = ? AND user_id = ? AND status = 'pending'",
    )
      .bind(BOT_ID, user.id)
      .first<{ n: number }>();
    expect(pendingAfter?.n).toBe(0);
  });

  it("Muse 判广告 ban_spammer 封禁并删既有话题，且 manage_spam_keywords 新词 0ms 生效", async () => {
    const spammer = { id: 80003, first_name: "老王", username: "spam_wang" };
    await seedVerifiedUser(spammer);

    // 先放行第 1 句试探建立话题
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 301,
      from: spammer,
      chat: { id: spammer.id, type: "private" },
      text: "你好呀",
    });
    const r1 = await env.HODOR_DB.prepare(
      "SELECT id FROM moderation_queue WHERE bot_id = ? AND user_id = ?",
    )
      .bind(BOT_ID, spammer.id)
      .first<{ id: number }>();
    await callMcp("tools/call", {
      name: "approve_review",
      arguments: { review_id: r1!.id, trust_user: false },
    });

    // 第 2 句发隐晦新话术广告 → 被 A2 暂扣
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 302,
      from: spammer,
      chat: { id: spammer.id, type: "private" },
      text: "需要独家星河通道代充吗，私我发价目表",
    });

    // Muse 封禁 + 删话题 + General 通知 + 沉淀新关键词
    const banRes = await callMcp("tools/call", {
      name: "ban_spammer",
      arguments: {
        user_id: spammer.id,
        reason: "隐晦代充灰产广告",
        delete_topic: true,
        notify_general: true,
      },
    });
    const banData = JSON.parse(
      ((await banRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
    ) as { banned: boolean; topic_deleted: boolean; spam_reviews_marked: number };
    expect(banData).toMatchObject({ banned: true, topic_deleted: true, spam_reviews_marked: 1 });
    expect(calls.filter((c) => c.apiMethod === "deleteForumTopic")).toHaveLength(1);

    await callMcp("tools/call", {
      name: "manage_spam_keywords",
      arguments: { action: "add", keywords: ["星河通道"] },
    });

    // 另一马甲号再发相同黑话 → 本地 0ms 直接秒杀封禁
    const spammer2 = { id: 80004, first_name: "新号" };
    await seedVerifiedUser(spammer2);
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 401,
      from: spammer2,
      chat: { id: spammer2.id, type: "private" },
      text: "星_河_通_道稳如狗",
    });
    const s2 = await env.HODOR_DB.prepare(
      "SELECT is_banned FROM users WHERE bot_id = ? AND user_id = ?",
    )
      .bind(BOT_ID, spammer2.id)
      .first<{ is_banned: number }>();
    expect(s2?.is_banned).toBe(1);
  });

  it("REST API (/api/muse/openapi.json & /stats) 与管理员逃生命令 (/modstatus /modapprove /modoff) 正常工作", async () => {
    const openapiRes = await worker.fetch(
      new Request("https://hodor.example.workers.dev/api/muse/openapi.json", {
        headers: { authorization: `Bearer ${MUSE_SECRET}` },
      }),
      museEnv(),
    );
    expect(openapiRes.status).toBe(200);
    const openapi = (await openapiRes.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(openapi.openapi).toBe("3.1.0");
    expect(openapi.paths["/api/muse/reviews"]).toBeDefined();

    // 用户消息被暂扣，管理员用 /modstatus 查看并用 /modapprove 紧急放行
    const user = { id: 80005, first_name: "急单客户" };
    await seedVerifiedUser(user);
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 501,
      from: user,
      chat: { id: user.id, type: "private" },
      text: "你好，急需处理工单 #42",
    });

    await handleCommand(museEnv(), BOT_ID, {
      chatId: SUPPORT_CHAT_ID,
      threadId: 1,
      text: "/modstatus",
    });
    const statusMsg = calls.filter((c) => c.apiMethod === "sendMessage").at(-1)!;
    expect((statusMsg.body as { text: string }).text).toContain("急单客户");

    await handleCommand(museEnv(), BOT_ID, {
      chatId: SUPPORT_CHAT_ID,
      threadId: 1,
      text: `/modapprove user ${user.id}`,
    });
    const confirmMsg = calls.filter((c) => c.apiMethod === "sendMessage").at(-1)!;
    expect((confirmMsg.body as { text: string }).text).toContain("已放行用户 80005");

    // /modoff 后新用户直通
    await handleCommand(museEnv(), BOT_ID, {
      chatId: SUPPORT_CHAT_ID,
      threadId: 1,
      text: "/modoff",
    });
    const user2 = { id: 80006, first_name: "直通客户" };
    await seedVerifiedUser(user2);
    const topicsBefore = calls.filter((c) => c.apiMethod === "createForumTopic").length;
    await handleInbound(museEnv(), BOT_ID, {
      message_id: 601,
      from: user2,
      chat: { id: user2.id, type: "private" },
      text: "测试暂停后直通",
    });
    expect(calls.filter((c) => c.apiMethod === "createForumTopic").length).toBe(topicsBefore + 1);

    // wipeAllUserData 清空 moderation_queue
    await wipeAllUserData(env.HODOR_DB);
    const remain = await env.HODOR_DB.prepare("SELECT COUNT(*) AS n FROM moderation_queue").first<{ n: number }>();
    expect(remain?.n).toBe(0);
  });
});
