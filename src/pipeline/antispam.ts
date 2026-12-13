/**
 * 入站反垃圾本地防线（0ms 关键词 / 正则过滤）：
 *
 * 语义审核已交由 Meta Muse（路线 A2，见 pipeline/moderation.ts 与 routes/muse.ts）；
 * 本模块保留为第 0 层本地零延迟秒杀防线：
 * 1. 全字段扫描：发送者昵称（first_name / last_name / username）、个人简介（Bio）、
 *    主页关联频道（personal_chat）、消息正文/caption、隐藏超链（text_link）及转发来源。
 * 2. 防混淆归一化：全角转半角（NFKC）、去零宽字符、去拆字间隔符（如「跑_分」「兼 职」）。
 * 3. 三源词库：内置 Telegram 黑灰产高频词库 + 环境变量 SPAM_KEYWORDS + D1 settings 动态词库
 *    （管理员可通过 /kwadd 或 Muse 通过 manage_spam_keywords 工具动态追加）。
 */
import type { ContentPayload, MessageMeta } from "./content";

export interface SpamCheckResult {
  blocked: boolean;
  reason?: string;
}

/** 通过 getChat 获取的用户资料扩展信息（缓存于 users.bio JSON 列） */
export interface SenderBioInfo {
  bio?: string;
  personalChatTitle?: string;
  personalChatUsername?: string;
}

const SETTINGS_KEYWORDS_KEY = "spam_keywords";

/**
 * 内置 Telegram 中文黑灰产 / 推广高频敏感词库（可通过 SPAM_PRESET_ENABLED=false 关闭）
 */
export const BUILTIN_SPAM_KEYWORDS: readonly string[] = [
  // 跑分 / 洗钱 / 资金盘 / 换汇黑产
  "跑分",
  "车队",
  "白资",
  "黑资",
  "洗钱",
  "承兑",
  "u商",
  "收u",
  "出u",
  "万u",
  "代付",
  "代收代付",
  "码商",
  "卡商",
  "四件套",
  "银行卡收购",
  "公户",
  "对公账户",
  "trx能量",
  "能量闪兑",
  // TG 灰产营销 / 协议号 / 拉人 / 群发
  "代发",
  "群发",
  "强拉",
  "拉人",
  "炒群",
  "协议号",
  "直登号",
  "tdata",
  "飞机号",
  "批发号",
  "接码",
  "轰炸机",
  "短信轰炸",
  "呼死你",
  "克隆群",
  "监听机器人",
  // 社工 / 查档 / 盗U / 木马
  "社工库",
  "查档",
  "开盒",
  "查开房",
  "查流水",
  "查定位",
  "盗u",
  "授权秒u",
  "远控",
  // 色情 / 招嫖 / 裸聊诈骗
  "外围",
  "修车",
  "楼凤",
  "全国空降",
  "同城约",
  "同城上门",
  "包夜",
  "嫩模",
  "学生妹",
  "资源群",
  "看片群",
  // 兼职刷单 / 博彩 / 灰产招聘
  "刷单",
  "兼职日结",
  "日入过千",
  "足不出户",
  "狗推",
  "盘口",
  "百家乐",
  "六合彩",
  "时时彩",
  "博彩",
  "体育投注",
  // 典型个人简介引流话术
  "看简介",
  "看主页",
  "点击头像看",
  "业务看简介",
  "需要看简介",
];

/**
 * 文本防混淆归一化：
 * - NFKC 全角转半角（如 ＵＳＤＴ → USDT）
 * - 移除零宽字符
 * - 移除常见拆字干扰符（空格、下划线、点、横杠、星号、斜杠等）
 * - 统一转小写
 */
export function normalizeForMatch(input: string): string {
  return input
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\s_*~`|\-./\\,，。、！!？?：:;；"'“”‘’()（）[\]【】<>《》+]+/g, "")
    .toLowerCase();
}

/** 序列化 SenderBioInfo 存入 users.bio */
export function serializeBioInfo(info: SenderBioInfo): string {
  return JSON.stringify({
    ...(info.bio ? { bio: info.bio } : {}),
    ...(info.personalChatTitle ? { personalChatTitle: info.personalChatTitle } : {}),
    ...(info.personalChatUsername ? { personalChatUsername: info.personalChatUsername } : {}),
  });
}

/** 安全反序列化 users.bio（兼容纯文本与 JSON） */
export function parseCachedBio(raw: string | null | undefined): SenderBioInfo {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null) {
      const rec = parsed as Record<string, unknown>;
      return {
        ...(typeof rec.bio === "string" && rec.bio.trim() ? { bio: rec.bio.trim() } : {}),
        ...(typeof rec.personalChatTitle === "string" && rec.personalChatTitle.trim()
          ? { personalChatTitle: rec.personalChatTitle.trim() }
          : {}),
        ...(typeof rec.personalChatUsername === "string" && rec.personalChatUsername.trim()
          ? { personalChatUsername: rec.personalChatUsername.trim() }
          : {}),
      };
    }
  } catch {
    return { bio: raw.trim() };
  }
  return {};
}

/**
 * 读取 D1 数据库 settings 表中动态配置的敏感词
 */
export async function getDbSpamKeywords(db: D1Database): Promise<string[]> {
  try {
    const row = await db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .bind(SETTINGS_KEYWORDS_KEY)
      .first<{ value: string }>();
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string" && item.trim() !== "");
    }
  } catch (err) {
    console.warn("[antispam] 读取 D1 spam_keywords 失败：", err);
  }
  return [];
}

/**
 * 更新 D1 数据库 settings 表中的动态敏感词（供管理命令 /kwadd /kwdel /kwclear 与 Muse 工具共用）
 */
export async function updateDbSpamKeywords(
  db: D1Database,
  updater: (current: string[]) => string[],
): Promise<string[]> {
  const current = await getDbSpamKeywords(db);
  const next = Array.from(
    new Set(
      updater(current)
        .map((w) => w.trim())
        .filter(Boolean),
    ),
  );
  await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(SETTINGS_KEYWORDS_KEY, JSON.stringify(next))
    .run();
  return next;
}

/**
 * 汇总当前生效的全部敏感词：内置预设（可选） + 环境变量 SPAM_KEYWORDS + D1 动态词库
 */
export async function getAllActiveKeywords(env: Cloudflare.Env): Promise<string[]> {
  const presetEnabled = env.SPAM_PRESET_ENABLED !== "false";
  const envWords = (env.SPAM_KEYWORDS ?? "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);
  const dbWords = await getDbSpamKeywords(env.HODOR_DB);

  return Array.from(
    new Set([
      ...(presetEnabled ? BUILTIN_SPAM_KEYWORDS : []),
      ...envWords,
      ...dbWords,
    ]),
  );
}

/**
 * 匹配敏感词：支持 `re:<正则表达式>` 与普通词（自动防拆字归一化匹配）
 */
export function matchSpamKeyword(rawText: string, keywords: readonly string[]): string | null {
  if (!rawText.trim() || keywords.length === 0) return null;
  const normalizedText = normalizeForMatch(rawText);

  for (const kw of keywords) {
    const trimmed = kw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("re:")) {
      try {
        const regex = new RegExp(trimmed.slice(3), "i");
        if (regex.test(rawText) || regex.test(normalizedText)) {
          return trimmed;
        }
      } catch {
        // 忽略非法正则
      }
    } else {
      const normKw = normalizeForMatch(trimmed);
      if (normKw && normalizedText.includes(normKw)) {
        return trimmed;
      }
    }
  }
  return null;
}

/**
 * 第 0 层本地反垃圾检测：100% 在 Worker 内存内零外部调用完成，覆盖昵称、Bio、关联频道、
 * 正文/caption、隐藏超链与转发来源。未命中则交由后续 Muse A2 暂扣队列深度审阅。
 */
export async function evaluateInboundSpam(
  env: Cloudflare.Env,
  from: { id: number; first_name?: string; last_name?: string; username?: string },
  payload: ContentPayload,
  extra: { bioInfo?: SenderBioInfo; meta?: MessageMeta } = {},
): Promise<SpamCheckResult> {
  const senderProfile = [from.first_name?.trim(), from.last_name?.trim()]
    .filter(Boolean)
    .join(" ");

  const messageText = (payload.text ?? payload.caption ?? "").trim();
  const segments = [
    senderProfile,
    from.username ?? "",
    extra.bioInfo?.bio ?? "",
    extra.bioInfo?.personalChatTitle ?? "",
    extra.bioInfo?.personalChatUsername ?? "",
    messageText,
    ...(extra.meta?.urls ?? []),
    ...(extra.meta?.mentions ?? []),
    extra.meta?.forwardSource ?? "",
  ].filter((part) => part.trim() !== "");

  const fullScanText = segments.join("\n");
  if (!fullScanText) return { blocked: false };

  const keywords = await getAllActiveKeywords(env);
  const hit = matchSpamKeyword(fullScanText, keywords);
  if (hit !== null) {
    return {
      blocked: true,
      reason: `命中敏感词「${hit}」`,
    };
  }

  return { blocked: false };
}
