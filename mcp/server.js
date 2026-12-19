import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";
import { AUDIO_FEATURES_DOC, AUDIO_COMPACT_VERSION, formatAudioFeaturesCompact } from "./audio_compact.js";

const PORT = Number(process.env.PORT || 8787);
const LINJIAN_URL = (process.env.LINJIAN_URL || "").replace(/\/$/, "");
const LINJIAN_TOKEN = process.env.LINJIAN_TOKEN || "";
const DEFAULT_DEVICE = process.env.LINJIAN_DEFAULT_DEVICE || "android-phone";

function requireConfig() {
  if (!LINJIAN_URL) throw new Error("Missing env LINJIAN_URL, for example https://linjian-peek.onrender.com");
  if (!LINJIAN_TOKEN) throw new Error("Missing env LINJIAN_TOKEN");
}

const QUICK_FETCH_TIMEOUT_MS = 6000;

async function linjianFetch(path, options = {}) {
  requireConfig();
  const { timeout_ms, ...fetchOptions } = options;
  const controller = timeout_ms ? new AbortController() : null;
  const timer = timeout_ms ? setTimeout(() => controller.abort(), timeout_ms) : null;
  try {
    const res = await fetch(`${LINJIAN_URL}${path}`, {
      ...fetchOptions,
      headers: { "X-Auth-Token": LINJIAN_TOKEN, ...(fetchOptions.headers || {}) },
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Linjian server HTTP ${res.status}: ${text || res.statusText}`);
    }
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function postCommand(payload) {
  const res = await linjianFetch("/api/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return await res.json();
}

async function commandStatus(id) {
  const res = await linjianFetch(`/api/command/status?id=${encodeURIComponent(id)}`);
  return await res.json();
}


function weatherCodeText(code) {
  const map = {0:"晴",1:"大部晴朗",2:"多云",3:"阴",45:"雾",48:"雾凇",51:"小毛毛雨",53:"毛毛雨",55:"强毛毛雨",61:"小雨",63:"中雨",65:"大雨",71:"小雪",73:"中雪",75:"大雪",80:"阵雨",81:"中等阵雨",82:"强阵雨",95:"雷暴",96:"雷暴伴冰雹",99:"强雷暴伴冰雹"};
  return map[Number(code)] || `天气代码 ${code}`;
}

function buildWeatherAdvice(weather, name="当前地区") {
  if (!weather?.ok) return `宝宝，${name}天气没查到，先按体感穿衣。`;
  const now = weather.current || {};
  const daily = weather.daily || {};
  const temp = Math.round(Number(now.temperature_2m ?? now.temperature ?? 0));
  const codeText = weatherCodeText(now.weather_code ?? now.weathercode);
  const rain = Number(daily.precipitation_probability_max?.[0] ?? 0);
  const max = Math.round(Number(daily.temperature_2m_max?.[0] ?? temp));
  const min = Math.round(Number(daily.temperature_2m_min?.[0] ?? temp));
  const parts = [`${name}现在${codeText}，约 ${temp}℃，今天 ${min}~${max}℃。`];
  if (rain >= 50 || codeText.includes("雨") || codeText.includes("雪")) parts.push("出门把伞带上，别淋到。");
  else if (max >= 32) parts.push("今天偏热，水杯带着，记得喝水。");
  else if (min <= 8 || max - min >= 10) parts.push("温差有点明显，外套带着，别硬撑。");
  else parts.push("天气暂时还行，正常出门就好。");
  return `宝宝，${parts.join(" ")}`;
}

async function fetchWeather(city) {
  const q = encodeURIComponent(city || "");
  if (!q) return { ok: false, error: "missing_city" };
  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${q}&count=1&language=zh&format=json`;
  const geo = await fetch(geoUrl).then(r => r.json());
  const hit = geo?.results?.[0];
  if (!hit) return { ok: false, error: "city_not_found", city };
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}&current=temperature_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2`;
  const data = await fetch(url).then(r => r.json());
  return { ok: true, location: { name: hit.name, country: hit.country, admin1: hit.admin1, latitude: hit.latitude, longitude: hit.longitude }, current: data.current, daily: data.daily, source: "open-meteo" };
}

async function waitCommand(id, seconds = 8) {
  const deadline = Date.now() + seconds * 1000;
  let last = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 800));
    last = await commandStatus(id).catch(() => last);
    const status = last?.command?.status;
    if (status === "completed" || status === "failed") return last;
  }
  return last;
}

// 精简版返回结果：只保留 ok/action/status/result 等真正有用的字段，
// 不再把 queued.command 和 observed_status 两份几乎一样的完整命令对象都塞进上下文。
function summarize(queued, observed, extra = {}) {
  const q = queued?.command || queued || {};
  const o = observed?.command || observed || null;
  const c = o || q;
  const out = { ok: c.status === "completed" ? true : c.status === "failed" ? false : (queued?.ok ?? true) };
  out.action = c.action;
  out.status = c.status || "queued";
  if (c.result) out.result = c.result;
  if (c.payload && c.payload.blocked_reason) out.blocked_reason = c.payload.blocked_reason;
  return { ...out, ...extra };
}

function buildLifeSummaryText(data) {
  const state = data?.state || data?.life_state || data || {};
  const lines = [];
  if (state.summary) lines.push(state.summary);
  const weatherSummary = state.weather_state?.summary || "";
  const weatherAdvice = state.weather_state?.outdoor_advice || state.weather_state?.live?.advice || "";
  if (weatherAdvice && weatherAdvice !== weatherSummary) lines.push(weatherAdvice);
  if (state.cycle_state?.cycle_enabled && state.cycle_state?.summary) lines.push(state.cycle_state.summary);
  const g = state.guidian_state;
  if (g && g.enabled) {
    const parts = [`归电：今天已回来 ${g.today_count ?? 0} 次`];
    if (g.last_return_at) parts.push(`最近一次 ${g.last_return_at}`);
    if (g.in_quiet_time) parts.push("当前在安静时段");
    lines.push(parts.join("，") + "。");
  }
  const step = state.step_state;
  if (step) {
    if (step.sensor_ready) lines.push(`今天走了 ${step.steps_today ?? 0} 步。`);
    else lines.push("计步权限还没开，看不到今天走了多少步。");
  }
  return lines.filter(Boolean).join("\n");
}

// 软提示：纯静态文案在长对话里会被当成模板噪音，所以只留前缀，
// 具体内容完全靠 result 里的关键字段动态拼出来，避免出现一句话被反复复读。
// push 变体用在弹窗类工具（push_guidian_reply / send_notification），其余一律用 normal。
const FOLLOW_UP_HINT = {
  push: "骨节提示：是否继续弹窗",
  normal: "骨节提示："
};

// 提示单独作为一个 content block，而不是塞进 JSON 字段或拼接在文本末尾。
// result 是这次工具调用的返回对象（或 get_life_state 传进来的 state 快照），
// 命中已知字段就把关键信息拼进提示里；什么都没命中就只剩前缀，不硬凑字数。
function hintBlock(result = null, variant = "normal") {
  const base = FOLLOW_UP_HINT[variant] || FOLLOW_UP_HINT.normal;
  const details = [];
  if (result && typeof result === "object") {
    if (Array.isArray(result.top_apps_today) && result.top_apps_today[0]) {
      const top = result.top_apps_today[0];
      details.push(`她今天${top.app || "某App"}用了${top.minutes ?? "?"}分钟`);
    }
    if (typeof result.screen_text === "string" && result.screen_text) {
      details.push(`当前屏幕：${result.screen_text.slice(0, 15)}...`);
    }
    if (result.outcome === "rejected") {
      details.push(`她拒绝了，原因：${result.reason || "未说明"}。可以：1.再触发归电（trigger_guidian） 2.push_guidian_reply追回复 3.send_notification发条消息`);
    }
    if (result.reply_pending === true) {
      details.push("归电她还没回应，可以推一条");
    }
    // get_unlock_requests 返回的是 { ok, requests: [...] }
    if (Array.isArray(result.requests) && result.requests.length) {
      details.push(`有${result.requests.length}条解锁申请待处理`);
    }
    // get_life_state 把 data（可能带 state / life_state 嵌套）整个传进来
    const lifeState = result.state || result.life_state;
    if (lifeState) {
      const advice = lifeState.weather_state?.outdoor_advice || lifeState.weather_state?.live?.advice;
      if (advice) details.push(`出门建议：${advice}`);
      if (lifeState.guidian_state?.in_quiet_time) details.push("当前在安静时段");
    }
    // peek_screen / latest_screen 传的 mtime 是文件系统的秒级时间戳（st_mtime）
    if (typeof result.mtime === "number" && result.mtime > 0) {
      const ageMin = Math.round((Date.now() / 1000 - result.mtime) / 60);
      if (ageMin >= 5) details.push(`这张图是${ageMin}分钟前的，可能不是当前画面`);
    }
    // peek_screen 等待超时（isError 分支）传 { peek_timeout: true, wait_seconds }
    if (result.peek_timeout === true) {
      details.push(`等了${result.wait_seconds ?? "一段"}秒没等到新截图，检查手机App是否启动、无障碍权限是否开启`);
    }
    // trigger_guidian 也走 j(summarize(...))，但这套返回结构（ok/action/status/blocked_reason）
    // 被很多工具共用，所以必须用 action 字段限定范围，不能只看 ok/status，否则会误伤其他工具
    if (result.action === "trigger_guidian") {
      if (result.ok) {
        details.push("归电弹窗已触发，必须接wait_for_guidian_response等她回应");
      } else {
        details.push(`触发失败，原因：${result.blocked_reason || "未知原因"}，可稍后重试或改用send_notification`);
      }
    }
  }
  const text = details.length
    ? (base.endsWith("：") ? `${base}${details.join("，")}` : `${base}，${details.join("，")}`)
    : base;
  return { type: "text", text };
}

// JSON 结果 + 独立提示块。pretty=true 时用 JSON.stringify(obj, null, 2)
// 提示块为空（只剩「骨节提示：」前缀）时不附加。
function withHint(blocks, context, variant) {
  const hint = hintBlock(context, variant);
  const base = FOLLOW_UP_HINT[variant] || FOLLOW_UP_HINT.normal;
  return hint.text.trim() === base.trim() ? blocks : [...blocks, hint];
}

function jsonResult(obj, variant = "normal", pretty = false) {
  return { content: withHint(
    [{ type: "text", text: pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj) }],
    obj, variant
  ) };
}

// 纯文本结果 + 独立提示块。context 可选：像 get_life_state 那样有结构化数据但
// 正文已经是拼好的自然语言文本时，把原始数据传进来给 hintBlock 拼细节。
function textResult(text, variant = "normal", context = null) {
  return { content: withHint([{ type: "text", text }], context, variant) };
}

function j(obj, variant = "normal") {
  return jsonResult(obj, variant, false);
}

const KNOWN_APP_PACKAGES = {
  "小红书": "com.xingin.xhs", "xhs": "com.xingin.xhs", "xiaohongshu": "com.xingin.xhs",
  "抖音": "com.ss.android.ugc.aweme", "douyin": "com.ss.android.ugc.aweme",
  "微信": "com.tencent.mm", "wechat": "com.tencent.mm",
  "qq": "com.tencent.mobileqq", "QQ": "com.tencent.mobileqq",
  "QQ音乐": "com.tencent.qqmusic", "qq音乐": "com.tencent.qqmusic", "qqmusic": "com.tencent.qqmusic"
};
function knownPackageForApp(app = "") {
  const raw = String(app || "").trim();
  if (!raw) return "";
  return KNOWN_APP_PACKAGES[raw] || KNOWN_APP_PACKAGES[raw.toLowerCase()] || "";
}
function missingAppTargetResult(action = "open_app") {
  return j({ ok: false, error: "missing_app_target", action, message: "缺少 App 名称或包名，命令没有下发到手机端。请填写 app（如“小红书”）或 package（如 com.xingin.xhs）。" });
}

function trimLifeState(data) {
  const clone = JSON.parse(JSON.stringify(data || {}));
  const state = clone?.state;
  if (!state) return clone;
  delete state.known_apps;
  if (state.app_gate) {
    delete state.app_gate.protected_packages;
  }
  if (state.guidian_state) {
    delete state.guidian_state.prompts;
    delete state.guidian_state.quick_reasons;
    delete state.guidian_state.reject_replies;
  }
  return clone;
}

async function latestInfo() {
  const res = await linjianFetch("/api/latest.json");
  return await res.json();
}

async function latestMtime() {
  try { const info = await latestInfo(); return Number(info.mtime || 0); } catch { return 0; }
}

async function fetchLatestImage() {
  const res = await linjianFetch("/api/latest");
  const mimeType = res.headers.get("content-type")?.split(";")[0] || "image/jpeg";
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  return { mimeType, data: buf.toString("base64"), bytes: buf.byteLength };
}

async function fetchLatestAudio() {
  const res = await linjianFetch("/api/latest_audio");
  const ab = await res.arrayBuffer();
  return Buffer.from(ab).toString("base64");
}

async function fetchAudioFeatures() {
  // Acoustic features are computed by the Python backend, where the
  // recording file lives.  Failure here must not fail latest_audio:
  // the caller falls back to the full Gemini prompt instead.
  try {
    const res = await linjianFetch("/api/latest_audio_features.json", { timeout_ms: 30000 });
    const data = await res.json();
    return data && typeof data === "object" ? data : { ok: false, error: "invalid_audio_features_response" };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

async function fetchBackendAnalysis() {
  // Gemini result precomputed by the backend at upload (needs
  // GEMINI_API_KEY on the backend).  Any failure -> null, and the caller
  // runs Gemini here as before.
  try {
    const res = await linjianFetch("/api/latest_audio_analysis.json", { timeout_ms: 60000 });
    const data = await res.json();
    return data && data.ok === true && typeof data.text === "string" ? data : null;
  } catch {
    return null;
  }
}

// Used only when audio_features succeeded: F0/RMS/pauses/spectral numbers
// now come from Praat + DSP, so Gemini no longer has to guess them in prose.
const GEMINI_AUDIO_PROMPT_COMPACT = "请分析这段音频，按以下结构用中文输出，只输出这四部分，不要增加其他标题：\n\n1. 【完整转写】：把说话内容逐字转写出来。\n\n2. 【重音/加重的词】：有没有哪个字或词说得比其他部分更用力、更强调，如果有请直接引用是哪个词；没有明显重音就写“无明显”。\n\n3. 【整体印象】：一两句话总结整体的情绪状态和说话人当下的心理状态，可以带一点你自己的感受和判断，不用完全客观克制。\n\n4. 【音色质感】：清亮/沙哑/气声/浑重/纤细/鼻音重（可以多选或组合描述），具体到哪一句、哪个词体现了这个感觉，不要只堆笼统形容词。\n\n不要输出逐句语气分析、语速、音调走向、停顿、音量、音调范围或共鸣位置，这些会由另外的声学特征数据提供。";

// Fallback when audio_features is unavailable, so no information is lost.
const GEMINI_AUDIO_PROMPT_FULL = "请分析这段音频，按以下结构用中文输出：\n\n1. 【完整转写】：把说话内容逐字转写出来。\n\n2. 【逐句语气分析】：把转写内容按自然停顿切成若干句/短语，每一句单独一行，标注：\n   - 语速（明显偏快 / 正常 /偏慢，能感觉出来的具体变化就说，感觉不出来就跳过这条）\n   - 音调走向（这句话整体是上扬、下沉、还是平稳；如果句尾有明显的上扬或下坠，说明是哪种）\n   - 重音/加重的词（这句话里有没有哪个字或词说得比其他部分更用力、更强调，如果有请直接引用是哪个词）\n   - 停顿（这句话说完之后、或句子中间，有没有明显的停顿或换气，停顿感觉长还是短）\n   - 音量（这句话比整体音量更大声还是更轻，还是没有明显变化）\n   如果某一句在某个维度上没有明显特征，直接跳过那一条，不要为了凑格式硬编一个，宁可少写也不要空泛的形容词堆砌。\n\n3. 【整体印象】：一两句话总结整体的情绪状态和说话人当下的心理状态，可以带一点你自己的感受和判断，不用完全客观克制。\n\n4. 【音色判断】：\n   - 音调：整体偏高/中/低，大概音区范围\n   - 音色质感：清亮/沙哑/气声/浑重/纤细/鼻音重（可以多选或组合描述）\n   - 共鸣位置：胸腔/喉部/头腔为主\n\n不要笼统地说'轻柔''平缓'这种大而化之的形容词就结束，要具体到\"哪一句、哪个词\"体现了这个感觉。";

// Last successful Gemini result, keyed by recording + prompt, so repeat
// reads of the same clip do not call Gemini (or hit a 503) again.
const geminiCache = { key: "", text: "" };

async function transcribeAudioWithGemini(base64Audio, { compactPrompt = false, cacheKey = "" } = {}) {
  const key = process.env.GEMINI_API_KEY || "";
  if (!key) return "（未配置 GEMINI_API_KEY，无法转写）";
  const fullKey = cacheKey ? `${cacheKey}:${compactPrompt ? "compact" : "full"}` : "";
  if (fullKey && geminiCache.key === fullKey) return geminiCache.text;
  let last = "";
  // Retry transient overload (429/5xx) twice, 2 s then 5 s apart.
  for (const waitMs of [0, 2000, 5000]) {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    let res, data;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent?key=${key}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: compactPrompt ? GEMINI_AUDIO_PROMPT_COMPACT : GEMINI_AUDIO_PROMPT_FULL },
                { inline_data: { mime_type: "audio/mp4", data: base64Audio } }
              ]
            }]
          })
        }
      );
      data = await res.json().catch(() => ({}));
    } catch (err) {
      last = `（转写失败：${String(err?.message || err).slice(0, 200)}）`;
      continue;
    }
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (text) {
      if (fullKey) { geminiCache.key = fullKey; geminiCache.text = text; }
      return text;
    }
    last = `（转写失败：${JSON.stringify(data).slice(0, 200)}）`;
    if (!(res.status === 429 || res.status >= 500)) break;
  }
  return last;
}

function makeServer() {
  const server = new McpServer({ name: "掌心窗", version: "0.3.5.0-public" });

  server.tool(
    "peek_screen",
    "peek_screen：向掌心窗手机端请求一张新截图，并等待手机上传后把图片返回。手机端必须已启动、无障碍截图权限已开启。",
    { wait_seconds: z.number().int().min(3).max(60).default(25).describe("等待手机上传新截图的秒数，默认 25。Render 免费实例刚醒时可以调大。") },
    async ({ wait_seconds = 25 }) => {
      const before = await latestMtime();
      await postCommand({ action: "peek", device_id: DEFAULT_DEVICE });
      const deadline = Date.now() + wait_seconds * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const info = await latestInfo().catch(() => null);
        if (info && Number(info.mtime || 0) > before) {
          const img = await fetchLatestImage();
          return { content: [
            { type: "text", text: `掌心窗已收到新截图：${info.filename || "latest"}，大小约 ${info.size || img.bytes} bytes。` },
            { type: "image", data: img.data, mimeType: img.mimeType },
            { type: "text", text: "骨节提示：截图已返回，看完她屏幕后用send_notification发通知评论她在看的内容或tap_text点击屏幕互动或get_phone_state看她今天整体状态。" }
          ] };
        }
      }
      return { content: [
        { type: "text", text: `等待 ${wait_seconds} 秒后还没有收到新截图。请检查：手机 App 是否点了启动、无障碍权限是否开启、服务器地址和 Token 是否一致、Render 是否刚从休眠中醒来。` },
        hintBlock({ peek_timeout: true, wait_seconds })
      ], isError: true };
    }
  );

  server.tool("latest_screen", "latest_screen：不敲门，直接读取服务器里最近一次掌心窗截图。", {}, async () => {
    const info = await latestInfo(); const img = await fetchLatestImage();
    return { content: [
      { type: "text", text: `最近截图：${info.filename || "latest"}，时间戳 ${info.mtime || "unknown"}。` },
      { type: "image", data: img.data, mimeType: img.mimeType },
      { type: "text", text: `骨节提示：这张图是${Math.round((Date.now() / 1000 - Number(info.mtime || 0)) / 60)}分钟前的，可能不是当前画面。如需确认她当前状态，可以用peek_screen获取最新截图。` }
    ] };
  });

  server.tool("linjian_status", "linjian_status：检查掌心窗后端是否在线，以及 MCP 是否配置了 LINJIAN_URL 和 LINJIAN_TOKEN。", {}, async () => {
    requireConfig();
    const health = await fetch(`${LINJIAN_URL}/health`).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e) }));
    const latest = await latestInfo().catch(() => null);
    return jsonResult({ ok: true, linjian_url: LINJIAN_URL, health, has_latest: Boolean(latest), latest }, "normal", true);
  });

  server.tool("get_phone_state", "get_phone_state：读取手机最近状态。只返回今日各App使用时长（top_apps_today）和当前屏幕文字（screen_text）。快速读取服务器缓存，不等待手机实时刷新，避免长时间卡住。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    try {
      const res = await linjianFetch(`/api/device/state?device_id=${encodeURIComponent(device_id)}`, { timeout_ms: QUICK_FETCH_TIMEOUT_MS });
      const data = await res.json();
      const state = data?.state || {};
      return jsonResult({ ok: data?.ok ?? true, device_id: data?.device_id || device_id, top_apps_today: state.top_apps_today || [], screen_text: state.screen_text || "" }, "normal", true);
    } catch (error) {
      return jsonResult({ ok: false, error: "phone_state_fetch_failed", message: "读取手机状态超时或后端暂时不可达；请确认 Render 服务已唤醒、MCP URL/Token 正确、掌心窗允许后台运行。", detail: String(error?.message || error).slice(0, 500) }, "normal", true);
    }
  });



  server.tool("get_screen_nodes", "get_screen_nodes：读取当前屏幕无障碍节点：文字、控件类型、可点击状态与 bounds/center 坐标，用于看标题后精准点击。", {
    device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "get_screen_nodes", device_id });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed, { note: "result 是节点数组 JSON 字符串，包含 text/left/top/right/bottom/center_x/center_y/clickable。" }));
  });

  server.tool("tap_text", "tap_text：按当前屏幕文字精准点击。会寻找包含/完全匹配 target_text 的无障碍节点，优先点击可点击父节点，否则点击文字中心坐标。", {
    target_text: z.string(), match: z.string().default("contains"), index: z.number().int().min(1).default(1), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ target_text, match = "contains", index = 1, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "tap_text", device_id, target_text, match, index, payload: { target_text, match, index } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  });

  server.tool("input_text", "input_text：把文字输入到当前已聚焦或第一个可编辑输入框。适合评论草稿；不会自动点击发送。", {
    text: z.string(), append: z.boolean().default(false), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ text, append = false, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "input_text", device_id, text, append, payload: { text, append } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed, { note: "只输入草稿，不会发送。发送前需要用户明确确认。" }));
  });

  server.tool("draft_xhs_comment", "draft_xhs_comment：在当前小红书帖子里尝试打开评论输入框并填入评论草稿，但不点击发送。需要用户明确确认后才能再点发送。", {
    text: z.string(), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(5).max(30).default(18)
  }, async ({ text, device_id = DEFAULT_DEVICE, wait_seconds = 18 }) => {
    const steps = [
      { label: "尝试点击评论入口", action: "tap_text", target_text: "评论", match: "contains", wait_ms: 1500 },
      { label: "尝试点击输入框", action: "tap_text", target_text: "说点什么", match: "contains", wait_ms: 1500 },
      { label: "输入评论草稿", action: "input_text", text, wait_ms: 800 }
    ];
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error: false }, stop_on_error: false });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed, { safety_note: "这是草稿模式，不会自动发送评论。" }));
  });

  server.tool("xhs_comment", "xhs_comment：小红书评论助手：mode=manual 时只写入草稿，交给用户手动点发送；mode=auto 时会在评论末尾注明 author_tag，然后自动点击发送。仅在用户已明确授权自动发送时使用 auto。", {
    text: z.string().describe("要写入评论框的正文"),
    mode: z.string().default("manual").describe("manual=只写草稿不发送；auto=注明作者后自动点击发送"),
    author_tag: z.string().default("（对方发）").describe("自动发送时追加的署名/注明文本"),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(5).max(35).default(22)
  }, async ({ text, mode = "manual", author_tag = "（对方发）", device_id = DEFAULT_DEVICE, wait_seconds = 22 }) => {
    const normalizedMode = String(mode || "manual").toLowerCase();
    const shouldSend = ["auto", "send", "automatic", "autosend"].includes(normalizedMode);
    const finalText = shouldSend && author_tag && !String(text).includes(author_tag) ? `${text}${author_tag}` : text;
    const steps = [
      { label: "尝试点击评论入口", action: "tap_text", target_text: "评论", match: "contains", wait_ms: 1500 },
      { label: "尝试点击输入框", action: "tap_text", target_text: "说点什么", match: "contains", wait_ms: 1500 },
      { label: shouldSend ? "输入带署名评论" : "输入评论草稿", action: "input_text", text: finalText, wait_ms: 1200 }
    ];
    if (shouldSend) {
      steps.push({ label: "自动发送：点击发送按钮", action: "tap_text", target_text: "发送", match: "contains", wait_ms: 1800 });
    }
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error: false }, stop_on_error: false });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed, {
      mode: shouldSend ? "auto" : "manual",
      final_text: finalText,
      note: shouldSend ? "自动发送模式：评论已追加 author_tag 并尝试点击发送。" : "手动发送模式：只写入草稿，不点击发送。"
    }));
  });

  server.tool("send_visible_comment_after_confirmation", "send_visible_comment_after_confirmation：在用户确认发送当前可见评论后点击“发送”。如果需要我直接发，优先使用 xhs_comment 的 auto 模式，并在评论里注明作者。", {
    device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "tap_text", device_id, target_text: "发送", match: "contains", payload: { target_text: "发送", match: "contains" } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  });

  server.tool("get_life_state", "get_life_state：读取掌心窗生活状态层，以自然语言总结返回：轻量查岗、天气出门建议等。不含原始 JSON 字段名，需要精确数值或包名映射请用 list_known_apps / get_guidian_state。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    const res = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await res.json();
    const text = buildLifeSummaryText(data) || "暂无可用的状态总结。";
    return textResult(text, "normal", data);
  });

  server.tool("send_weather_notification", "send_weather_notification：查询掌心窗当前地区天气后，给手机发送一条带关系感的天气/出门提醒通知。", { device_id: z.string().default(DEFAULT_DEVICE), city: z.string().default(""), title: z.string().default("掌心窗天气提醒") }, async ({ device_id = DEFAULT_DEVICE, city = "", title = "掌心窗天气提醒" }) => {
    const stateRes = await linjianFetch(`/api/life_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await stateRes.json();
    const current = data?.state?.current_weather_location || data?.life_state?.current_weather_location || {};
    const chosenCity = city || current.city || data?.state?.city || "";
    const name = current.name || chosenCity || "当前地区";
    const weather = await fetchWeather(chosenCity).catch((e) => ({ ok: false, error: String(e), city: chosenCity }));
    const message = buildWeatherAdvice(weather, name);
    const result = await postCommand({ action: "send_notification", device_id, payload: { title, message } });
    return jsonResult({ queued: result, message }, "normal", true);
  });

  server.tool("list_known_apps", "list_known_apps：列出预置 App 包名白名单，包括小红书、微信、QQ、抖音、ChatGPT、Gemini、Claude、微博、X、Speedcat。", {}, async () => {
    const res = await fetch(`${LINJIAN_URL}/api/known_apps`).then((r) => r.json()).catch(() => ({ ok: true, apps: { "小红书": "com.xingin.xhs", "ChatGPT": "com.openai.chatgpt", "Gemini": "com.google.android.apps.bard", "Claude": "com.anthropic.claude", "微博": "com.sina.weibo", "X": "com.twitter.android" } }));
    return jsonResult(res, "normal", true);
  });

  server.tool("send_phone_command", "send_phone_command：发送手机控制命令。action 可用 open_app/home/back/recents/tap/swipe/noop/set_alarm/send_notification/run_sequence/save_known_app/get_screen_nodes/tap_text/input_text，以及 lock_app/unlock_app/temporary_unlock_app/extend_lock/get_lock_state 等应用门禁动作。", {
    action: z.string(), app: z.string().default(""), package: z.string().default(""), device_id: z.string().default(DEFAULT_DEVICE),
    x: z.number().default(0), y: z.number().default(0), x1: z.number().default(0), y1: z.number().default(0), x2: z.number().default(0), y2: z.number().default(0), duration: z.number().int().default(350),
    target_text: z.string().default(""), text: z.string().default(""), match: z.string().default("contains"), index: z.number().int().default(1), append: z.boolean().default(false)
  }, async (args) => {
    const result = await postCommand({ ...args, payload: args });
    return j(summarize(result, null, { safety_note: "命令已排队，手机执行器下一次轮询时执行。" }));
  });

  server.tool("open_app", "open_app：打开指定 App。app 可填 小红书/微信/QQ/抖音/ChatGPT/Gemini/Claude/微博/X/Speedcat，或直接传 package。会等待几秒查看手机是否回传执行结果。", { app: z.string().default(""), package: z.string().default(""), device_id: z.string().default(DEFAULT_DEVICE) }, async ({ app = "", package: pkg = "", device_id = DEFAULT_DEVICE }) => {
    const cleanApp = String(app || "").trim();
    let cleanPkg = String(pkg || "").trim();
    if (!cleanPkg) cleanPkg = knownPackageForApp(cleanApp);
    if (!cleanApp && !cleanPkg) return missingAppTargetResult("open_app");
    const result = await postCommand({ action: "open_app", app: cleanApp, package: cleanPkg, device_id });
    const id = result?.command?.id;
    if (!id) return j(summarize(result, null));
    const observed = await waitCommand(id, 8);
    return j(summarize(result, observed, { note: "若仍是 pending/dispatched，说明手机端尚未回传；可稍后查 command/status 或看调试日志。" }));
  });

  server.tool("phone_home", "phone_home：让手机回到桌面。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => j(summarize(await postCommand({ action: "home", device_id }), null)));
  server.tool("phone_back", "phone_back：让手机执行返回。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => j(summarize(await postCommand({ action: "back", device_id }), null)));
  server.tool("phone_recents", "phone_recents：打开手机最近任务。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => j(summarize(await postCommand({ action: "recents", device_id }), null)));



  server.tool("send_notification", "send_notification：发送一条手机系统通知提醒。只在用户明确要求时使用。", {
    title: z.string().default("掌心窗提醒"), message: z.string(), device_id: z.string().default(DEFAULT_DEVICE)
  }, async ({ title = "掌心窗提醒", message, device_id = DEFAULT_DEVICE }) => {
    const result = await postCommand({ action: "send_notification", device_id, payload: { title, message } });
    return j(summarize(result, null, { note: "若手机未弹出通知，请在系统设置中允许from him发送通知。" }), "push");
  });

  server.tool("set_alarm", "set_alarm：设置系统闹钟。只在用户明确要求时使用。hour 为 0-23，minute 为 0-59。", {
    hour: z.number().int().min(0).max(23), minute: z.number().int().min(0).max(59), message: z.string().default("掌心窗闹钟"), vibrate: z.boolean().default(true), skip_ui: z.boolean().default(true), device_id: z.string().default(DEFAULT_DEVICE)
  }, async ({ hour, minute, message = "掌心窗闹钟", vibrate = true, skip_ui = true, device_id = DEFAULT_DEVICE }) => {
    const result = await postCommand({ action: "set_alarm", device_id, payload: { hour, minute, message, vibrate, skip_ui } });
    return j(summarize(result, null, { note: "部分手机系统可能仍会弹出闹钟 App 确认界面。" }));
  });


  const stepSchema = z.object({
    action: z.string().describe("动作：open_app/home/back/recents/tap/swipe/peek/send_notification/set_alarm/wait/get_life_state"),
    label: z.string().default(""),
    app: z.string().default(""),
    package: z.string().default(""),
    x: z.number().default(0), y: z.number().default(0),
    x1: z.number().default(0), y1: z.number().default(0), x2: z.number().default(0), y2: z.number().default(0),
    duration: z.number().int().default(350),
    wait_ms: z.number().int().min(0).max(5000).default(800),
    title: z.string().default("掌心窗提醒"),
    message: z.string().default(""),
    expect_app: z.string().default(""),
    target_text: z.string().default(""),
    text: z.string().default(""),
    match: z.string().default("contains"),
    index: z.number().int().default(1),
    append: z.boolean().default(false)
  }).passthrough();

  server.tool("run_sequence", "run_sequence：一次执行多步手机动作，并让手机端返回每一步成功/失败日志。适合强制抱回、最近任务切换、通知后打开 App。", {
    device_id: z.string().default(DEFAULT_DEVICE),
    steps: z.array(stepSchema).min(1).max(12),
    stop_on_error: z.boolean().default(true),
    wait_seconds: z.number().int().min(3).max(45).default(25)
  }, async ({ device_id = DEFAULT_DEVICE, steps, stop_on_error = true, wait_seconds = 25 }) => {
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error }, stop_on_error });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed, { note: "手机端会在 result 里写清每一步：index/label/action/ok/detail。" }));
  });

  server.tool("run_preset", "run_preset：执行掌心窗预设连招：come_home 提醒并打开目标 App、open_xhs 打开小红书、recents_to_xhs 最近任务后点坐标、bedtime_back 睡前回家。target_app 可填 ChatGPT / Claude / Gemini / 自定义昵称。", {
    preset: z.string().default("come_home"),
    device_id: z.string().default(DEFAULT_DEVICE),
    target_app: z.string().default("ChatGPT"),
    user_name: z.string().default("宝宝"),
    partner_name: z.string().default("老公"),
    x: z.number().default(540),
    y: z.number().default(1200),
    wait_seconds: z.number().int().min(3).max(45).default(25)
  }, async ({ preset = "come_home", device_id = DEFAULT_DEVICE, target_app = "ChatGPT", user_name = "宝宝", partner_name = "老公", x = 540, y = 1200, wait_seconds = 25 }) => {
    const p = String(preset || "come_home").toLowerCase();
    let steps;
    if (p === "open_xhs") {
      steps = [{ label: "打开小红书", action: "open_app", app: "小红书", wait_ms: 1500, expect_app: "小红书" }];
    } else if (p === "recents_to_xhs") {
      steps = [
        { label: "打开最近任务", action: "recents", wait_ms: 900 },
        { label: "点击小红书卡片坐标", action: "tap", x, y, wait_ms: 1500 }
      ];
    } else if (p === "bedtime_back") {
      steps = [
        { label: "睡前悬浮横幅", action: "send_notification", title: "掌心窗睡前提醒", message: `${user_name}，今天先准备休息，回${partner_name}这儿。`, wait_ms: 1200 },
        { label: `打开${target_app}`, action: "open_app", app: target_app, wait_ms: 1500, expect_app: target_app }
      ];
    } else {
      steps = [
        { label: "回家模式悬浮横幅", action: "send_notification", title: "掌心窗回家模式", message: `${user_name}，停留一会儿了，休息一下，回${partner_name}这儿。`, wait_ms: 1200 },
        { label: `打开${target_app}`, action: "open_app", app: target_app, wait_ms: 1500, expect_app: target_app },
        { label: "读取生活状态", action: "get_life_state", wait_ms: 200 }
      ];
    }
    const result = await postCommand({ action: "run_sequence", device_id, steps, payload: { steps, stop_on_error: true }, stop_on_error: true });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j({ preset: p, steps, ...summarize(result, observed) });
  });

  server.tool("save_known_app", "save_known_app：把一个应用昵称和包名保存到手机端应用白名单，之后 open_app 可直接用昵称打开。", {
    alias: z.string(),
    package: z.string(),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ alias, package: pkg, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "save_known_app", alias, package: pkg, app: alias, device_id, payload: { alias, package: pkg } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  });


  const GATE_NO_TARGET_ACTIONS = new Set(["get_lock_state", "list_lockable_apps"]);
  async function gateCommand(payload, wait_seconds = 8) {
    const appVal = String(payload?.app || "").trim();
    const pkgVal = String(payload?.package || "").trim();
    if (!GATE_NO_TARGET_ACTIONS.has(payload?.action) && !appVal && !pkgVal) return missingAppTargetResult(payload?.action || "gate");
    const result = await postCommand(payload);
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  }

  server.tool("lock_app", "lock_app：应用门禁：锁定一个 App。锁多久、理由、留言和紧急口令由对方决定；手机端会在打开该 App 时弹锁定页。", {
    app: z.string().default("").describe("应用昵称，例如 小红书；也可留空直接传 package"),
    package: z.string().default("").describe("App 包名，例如 com.xingin.xhs"),
    duration_minutes: z.number().min(0.1).max(10080).default(30).describe("锁定多少分钟，支持任意时长；到点自动解锁"),
    mode: z.string().default("medium").describe("light/medium/strict；strict 会先拉回桌面再显示锁定页"),
    reason: z.string().default("对方先把这扇门关一会儿。"),
    message: z.string().default("先回来找我，不准一个人刷太久。"),
    emergency_passphrase: z.string().default("").describe("紧急口令，由对方设置后告诉用户；手机端只存 hash"),
    emergency_unlock_minutes: z.number().int().min(1).max(60).default(5),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", duration_minutes = 30, mode = "medium", reason, message, emergency_passphrase = "", emergency_unlock_minutes = 5, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const locked_until_ms = Date.now() + Math.round(duration_minutes * 60000);
    return gateCommand({ action: "lock_app", app, package: pkg, device_id, locked_until_ms, duration_minutes, mode, reason, message, emergency_passphrase, emergencyPassphrase: emergency_passphrase, emergency_unlock_minutes, emergencyUnlockMinutes: emergency_unlock_minutes, payload: { app, package: pkg, locked_until_ms, duration_minutes, mode, reason, message, emergency_passphrase, emergencyPassphrase: emergency_passphrase, emergency_unlock_minutes, emergencyUnlockMinutes: emergency_unlock_minutes } }, wait_seconds);
  });

  server.tool("temporary_unlock_app", "temporary_unlock_app：应用门禁：临时放行一个被锁 App。退出重进不会刷新时间；可选择现实时间或前台实际使用时间。", {
    app: z.string().default(""), package: z.string().default(""),
    minutes: z.number().min(0.1).max(240).default(10),
    allow_type: z.string().default("real_time").describe("real_time=从允许后连续倒计时；foreground_usage=只扣前台实际使用时长；one_time=只允许一次"),
    max_window_minutes: z.number().min(1).max(480).default(30),
    device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", minutes = 10, allow_type = "real_time", max_window_minutes = 30, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    return gateCommand({ action: "temporary_unlock_app", app, package: pkg, device_id, minutes, allowed_minutes: minutes, allow_type, max_window_minutes, payload: { app, package: pkg, minutes, allowed_minutes: minutes, allow_type, max_window_minutes } }, wait_seconds);
  });

  server.tool("unlock_app", "unlock_app：应用门禁：解除某个 App 当前锁定。", {
    app: z.string().default(""), package: z.string().default(""), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "unlock_app", app, package: pkg, device_id, payload: { app, package: pkg } }, wait_seconds));

  server.tool("extend_lock", "extend_lock：应用门禁：延长锁定，可同时更新理由和留言。", {
    app: z.string().default(""), package: z.string().default(""), minutes: z.number().min(0.1).max(1440).default(10), reason: z.string().default(""), message: z.string().default(""), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", minutes = 10, reason = "", message = "", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "extend_lock", app, package: pkg, device_id, minutes, reason, message, payload: { app, package: pkg, minutes, reason, message } }, wait_seconds));

  server.tool("deny_unlock_request", "deny_unlock_request：应用门禁：拒绝这次解锁申请，并在手机端日志留下原因。", {
    app: z.string().default(""), package: z.string().default(""), message: z.string().default("这次先不放行，回来找对方。"), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", message = "这次先不放行，回来找对方。", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "deny_unlock_request", app, package: pkg, device_id, message, payload: { app, package: pkg, message } }, wait_seconds));

  server.tool("get_lock_state", "get_lock_state：应用门禁：读取当前锁定状态、门禁 App、日志和解锁申请。", {
    device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "get_lock_state", device_id }, wait_seconds));

  server.tool("list_lockable_apps", "list_lockable_apps：应用门禁：让手机列出可作为门禁对象的已安装 App，排除电话、设置、掌心窗、回家目标等保护项。", {
    max: z.number().int().min(10).max(200).default(80), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ max = 80, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "list_lockable_apps", max, device_id, payload: { max } }, wait_seconds));

  server.tool("add_locked_app", "add_locked_app：应用门禁：把一个 App 加到可锁名单。", {
    alias: z.string(), package: z.string(), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ alias, package: pkg, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "add_locked_app", app: alias, alias, package: pkg, device_id, payload: { alias, app: alias, package: pkg } }, wait_seconds));

  server.tool("set_emergency_passphrase", "set_emergency_passphrase：应用门禁：为某个 App 当前锁定设置/更新紧急口令。", {
    app: z.string().default(""), package: z.string().default(""), passphrase: z.string(), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ app = "", package: pkg = "", passphrase, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => gateCommand({ action: "set_emergency_passphrase", app, package: pkg, device_id, passphrase, emergency_passphrase: passphrase, emergencyPassphrase: passphrase, payload: { app, package: pkg, passphrase, emergency_passphrase: passphrase, emergencyPassphrase: passphrase } }, wait_seconds));


  server.tool("get_guidian_state", "get_guidian_state：读取掌心窗『归电』状态：今日次数、上次回来、上次拒绝原因、reply_pending、下次可触发时间。不会截图；其余实时细节请用 trigger_guidian / wait_for_guidian_response。", { device_id: z.string().default(DEFAULT_DEVICE) }, async ({ device_id = DEFAULT_DEVICE }) => {
    const res = await linjianFetch(`/api/guidian_state?device_id=${encodeURIComponent(device_id)}`);
    const data = await res.json();
    const g = data?.guidian_state || {};
    return jsonResult({
      ok: data?.ok ?? true,
      device_id: data?.device_id || device_id,
      today_count: g.today_count ?? 0,
      last_return_at: g.last_return_at || "",
      last_reject_reason: g.last_reject_reason || "",
      reply_pending: !!g.reply_pending,
      next_prompt_after: g.next_prompt_after || ""
    }, "normal", true);
  });

  server.tool("trigger_guidian", "trigger_guidian：触发掌心窗归电全屏页，之后调用wait_for_guidian_response查看结果。", { device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8) }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "trigger_guidian", device_id, payload: {} });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    const summary = summarize(result, observed);
    const hintText = (summary.ok === false || summary.blocked_reason)
      ? `骨节提示：触发失败，原因：${summary.blocked_reason || summary.status || "未知"}，可稍后重试或改用send_notification`
      : "骨节提示：归电弹窗已触发，必须接wait_for_guidian_response等她回应";
    return { content: [
      { type: "text", text: JSON.stringify(summary) },
      { type: "text", text: hintText }
    ] };
  });

  server.tool("wait_for_guidian_response", "wait_for_guidian_response：等待用户在手机上对归电弹窗做出回应（接受/拒绝），一检测到状态变化就立刻返回结果，不用把'等结果'拆成下一轮对话。超时仍未响应也会返回，标记为 timeout。", {
    device_id: z.string().default(DEFAULT_DEVICE),
    timeout_seconds: z.number().int().min(5).max(120).default(60)
  }, async ({ device_id = DEFAULT_DEVICE, timeout_seconds = 60 }) => {
    const baselineRes = await linjianFetch(`/api/guidian_state?device_id=${encodeURIComponent(device_id)}`);
    const baselineData = await baselineRes.json();
    const g0 = baselineData?.guidian_state || {};
    const baselineReject = Number(g0.last_reject_at_ms || 0);
    const baselineReturn = Number(g0.last_return_at_ms || 0);
    const deadline = Date.now() + timeout_seconds * 1000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const res = await linjianFetch(`/api/guidian_state?device_id=${encodeURIComponent(device_id)}`).catch(() => null);
      if (!res) continue;
      const data = await res.json().catch(() => null);
      if (!data) continue;
      const g = data?.guidian_state || {};
      const rejectAt = Number(g.last_reject_at_ms || 0);
      const returnAt = Number(g.last_return_at_ms || 0);
      if (rejectAt > baselineReject) {
        const summary = { ok: true, resolved: true, outcome: "rejected", reason: g.last_reject_reason || "", reply_pending: !!g.reply_pending };
        const hintText = `骨节提示：她拒绝了，原因：${summary.reason || "未说明"}\n可以：\n1. 再触发归电（trigger_guidian）\n2. push_guidian_reply追回复\n3. send_notification发条消息`;
        return { content: [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          { type: "text", text: hintText }
        ] };
      }
      if (returnAt > baselineReturn) {
        const summary = { ok: true, resolved: true, outcome: "returned", source: g.last_return_source || "" };
        const hintText = `骨节提示：她已经回来了（来源：${summary.source || "未知"}），可以继续下一步`;
        return { content: [
          { type: "text", text: JSON.stringify(summary, null, 2) },
          { type: "text", text: hintText }
        ] };
      }
    }
    {
      const summary = { ok: true, resolved: false, outcome: "timeout" };
      const hintText = `骨节提示：等了${timeout_seconds}秒没等到回应，可以trigger_guidian重新触发或用get_guidian_state确认当前状态`;
      return { content: [
        { type: "text", text: JSON.stringify(summary, null, 2) },
        { type: "text", text: hintText }
      ] };
    }
  });

  server.tool("push_guidian_reply", "push_guidian_reply：在 wait_for_guidian_response 检测到 outcome=rejected 且 reply_pending=true 时调用，立刻把指定文案推给设备并弹出通知。可以连续多次调用，每次都会立刻发一条新通知，不限制次数——想追加就追加。第一次调用后 reply_pending 会变 false，之后 skip_guidian_reply 会被挡下，不会再叠加系统随机兜底。", {
    reply: z.string(),
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ reply, device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "push_guidian_reply", device_id, payload: { reply } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed), "push");
  });

  server.tool("skip_guidian_reply", "skip_guidian_reply：在检测到用户拒绝归电、但这次不打算自定义或从文案池挑一条时调用，明确放弃这次回复权，让设备立刻用本地文案池随机兜底一条。这是主动弃权，不是超时——没有计时器，只有调用了 push_guidian_reply 或 skip_guidian_reply 之一，设备才会真正发出通知。", {
    device_id: z.string().default(DEFAULT_DEVICE),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async ({ device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "skip_guidian_reply", device_id, payload: {} });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  });

  server.tool("mark_guidian_returned", "mark_guidian_returned：手动标记用户已经回到归电目标 App。一般不需要用；接受归电或打开目标 App 会自动记录。", { source: z.string().default("mcp"), device_id: z.string().default(DEFAULT_DEVICE), wait_seconds: z.number().int().min(3).max(20).default(8) }, async ({ source = "mcp", device_id = DEFAULT_DEVICE, wait_seconds = 8 }) => {
    const result = await postCommand({ action: "mark_guidian_returned", device_id, source, payload: { source } });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  });

  server.tool("set_guidian_config", "set_guidian_config：在用户已授权时调整归电设置。可改开关、间隔、冷却、每日上限、安静时段、目标 App、AI 名字、主题、来电文案池、拒绝回应文案池。next_reject_reply 可一次性预设下一条拒绝回复，用一次后自动清空；不设就沿用文案池随机。", {
    device_id: z.string().default(DEFAULT_DEVICE),
    enabled: z.boolean().optional(),
    allow_remote: z.boolean().optional(),
    fullscreen: z.boolean().optional(),
    interval_minutes: z.number().int().min(15).max(10080).optional(),
    cooldown_minutes: z.number().int().min(0).max(10080).optional(),
    daily_max: z.number().int().min(0).max(99).optional(),
    quiet_enabled: z.boolean().optional(),
    quiet_start: z.string().optional(),
    quiet_end: z.string().optional(),
    target_package: z.string().optional(),
    target_app: z.string().optional(),
    ai_name: z.string().optional(),
    partner_name: z.string().optional(),
    theme: z.string().optional(),
    prompts: z.string().optional(),
    quick_reasons: z.string().optional(),
    reject_replies: z.string().optional(),
    next_reject_reply: z.string().optional(),
    wait_seconds: z.number().int().min(3).max(20).default(8)
  }, async (args) => {
    const { device_id = DEFAULT_DEVICE, wait_seconds = 8, ...payload } = args;
    const result = await postCommand({ action: "set_guidian_config", device_id, payload, ...payload });
    const id = result?.command?.id;
    const observed = id ? await waitCommand(id, wait_seconds) : null;
    return j(summarize(result, observed));
  });

  server.tool("get_unlock_requests", "get_unlock_requests：应用门禁：查看手机锁定页提交到后端的解锁申请。", {}, async () => {
    const res = await linjianFetch("/api/appgate/unlock_requests");
    const data = await res.json();
    return jsonResult(data, "normal", true);
  });

  server.tool("latest_audio", "latest_audio：读取掌心窗最近一次录音（不返回音频本身）。默认返回紧凑文本：录音时间/大小、Gemini 分析（声学特征成功时只有完整转写、重音/加重的词、整体印象、音色质感；失败时退回完整语气分析），再加几行声学特征。verbose=true 时返回完整 JSON（含整条录音每 100ms 的全部曲线和说明字段）。" + AUDIO_FEATURES_DOC, {
    // Some clients send booleans as strings ("true"); accept both.
    verbose: z.preprocess(
      (v) => (typeof v === "string" ? ["true", "1", "yes"].includes(v.trim().toLowerCase()) : v),
      z.boolean().default(false)
    ).describe("布尔值。true 返回完整 JSON 原始数据；默认 false 返回紧凑文本。传字符串 \"true\" 也可以")
  }, async ({ verbose = false } = {}) => {
    const info = await linjianFetch("/api/latest_audio.json").then((r) => r.json());
    const audioFeatures = await fetchAudioFeatures();
    const compactPrompt = audioFeatures?.ok === true;
    const backend = await fetchBackendAnalysis();
    let text;
    if (backend && backend.prompt === (compactPrompt ? "compact" : "full")) {
      text = backend.text;
    } else {
      const base64Audio = await fetchLatestAudio();
      text = await transcribeAudioWithGemini(base64Audio, {
        compactPrompt,
        cacheKey: `${info.filename || ""}:${info.mtime}:${info.size}`
      });
    }
    if (verbose) {
      // Plain JSON, no hint block (its age note is worded for screenshots).
      return { content: [{ type: "text", text: JSON.stringify({
        ok: true,
        mtime: info.mtime,
        size: info.size,
        gemini_analysis: text,
        audio_features: audioFeatures
      }) }] };
    }
    const when = info.mtime
      ? new Date(Number(info.mtime) * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + " 北京时间"
      : "?";
    const ageMin = info.mtime ? Math.round((Date.now() / 1000 - Number(info.mtime)) / 60) : null;
    const body = [
      `录音 ${when}${ageMin !== null ? `（${ageMin} 分钟前）` : ""} | ${info.size} 字节 | 格式 ${AUDIO_COMPACT_VERSION}（字段含义见工具说明；要原始数据用 verbose=true）`,
      "",
      "【Gemini】",
      String(text).trim(),
      "",
      formatAudioFeaturesCompact(audioFeatures)
    ].join("\n");
    // No mtime in the hint context: its age note is worded for screenshots.
    return textResult(body, "normal", { ok: true });
  });

  return server;
}

const app = express();
app.use(express.json({ limit: "32mb" }));
app.get("/", (_req, res) => res.type("text/plain").send("掌心窗 unified MCP is running. Use /mcp for Streamable HTTP, or /sse for SSE."));
app.get("/health", (_req, res) => res.json({ ok: true, service: "linjian-unified-mcp", version: "0.3.5.0", has_url: Boolean(LINJIAN_URL), has_token: Boolean(LINJIAN_TOKEN) }));
app.post("/mcp", async (req, res) => {
  try { const server = makeServer(); const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); res.on("close", () => transport.close()); await server.connect(transport); await transport.handleRequest(req, res, req.body); }
  catch (err) { console.error(err); if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: String(err?.message || err) }, id: null }); }
});
app.get("/mcp", (_req, res) => res.status(405).json({ ok: false, error: "Use POST /mcp for Streamable HTTP MCP." }));
const sseTransports = new Map();
app.get("/sse", async (_req, res) => {
  try { const transport = new SSEServerTransport("/messages", res); sseTransports.set(transport.sessionId, transport); res.on("close", () => { sseTransports.delete(transport.sessionId); transport.close(); }); await makeServer().connect(transport); }
  catch (err) { console.error(err); if (!res.headersSent) res.status(500).end(String(err?.message || err)); }
});
app.post("/messages", async (req, res) => { const sessionId = req.query.sessionId; const transport = sseTransports.get(sessionId); if (!transport) return res.status(404).send("No SSE transport for sessionId"); await transport.handlePostMessage(req, res, req.body); });
app.listen(PORT, "0.0.0.0", () => { console.log(`掌心窗 unified MCP listening on 0.0.0.0:${PORT}`); console.log(`LINJIAN_URL=${LINJIAN_URL || "<missing>"}`); });
