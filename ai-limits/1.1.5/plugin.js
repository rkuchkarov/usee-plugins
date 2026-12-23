// Лимиты ИИ для Usee (SDK 22) — мультипровайдерный мониторинг квот и живого статуса агентов:
// Claude (гибрид мост + OAuth), Codex, Gemini CLI, Antigravity, OpenRouter,
// OpenCode, MiniMax и CodexBar.

// SDK 31: тексты на языке прибора — ctx.t (locales/<язык>.json). Сборщики квот живут вне activate: ctx им кладёт L.
const L = { ctx: null };

const BRIDGE_FILE = "usee-limits.json";
const AGENT_EVENTS_FILE = "usee-events.jsonl";
const HOOK_MARKER = "usee-emit";
const LEGACY_HOOK_MARKERS = ["usee-agent-hook", "usee-agent-state.json", "usee-hook"];
const AGENT_POLL_SEC = 2;
const AGENT_DONE_LINGER_SEC = 180;
const BRIDGE_FRESH_SEC = 180;
const MANUAL_COOLDOWN_SEC = 30;
const CIRCUIT_MAX_429 = 3;
const CIRCUIT_COOLDOWN_SEC = 300;
const LONG_WINDOW_SEC = 86400;
const MICROCENTS_PER_DOLLAR = 1000000;
const SNAP_CACHE_VER = 2;

const WINDOW_ORDER = {
  session: 1,
  daily: 2,
  weekly: 3,
  monthly: 4,
  other: 5,
};

const PROVIDER_TITLES = {
  claude: "Claude",
  codex: "Codex",
  gemini: "Gemini",
  antigravity: "Antigravity",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  minimax: "MiniMax",
  codexbar: "CodexBar",
};

// Подписи окон: "lbl.<…>" — ключ перевода (ctx.t, язык прибора; SDK 31), прочее — имя модели как есть (lblText)
const CODEXBAR_WINDOW_LABELS = {
  claude: { primary: "lbl.session", secondary: "lbl.week", tertiary: "Sonnet" },
  codex: { primary: "lbl.session", secondary: "lbl.week" },
  antigravity: { primary: "Gemini", secondary: "Claude/GPT" },
  cursor: { primary: "lbl.total", secondary: "Cursor", tertiary: "lbl.third_party" },
  copilot: { primary: "Premium", secondary: "Chat" },
  gemini: { primary: "Pro", secondary: "Flash", tertiary: "Flash Lite" },
  windsurf: { primary: "lbl.day", secondary: "lbl.week" },
  ollama: { primary: "lbl.session", secondary: "lbl.week" },
  opencode: { primary: "lbl.5h", secondary: "lbl.week" },
  opencodego: { primary: "lbl.5h", secondary: "lbl.week", tertiary: "lbl.month" },
  openrouter: { primary: "lbl.credits", secondary: "lbl.spend" },
  deepseek: { primary: "lbl.balance" },
  deepinfra: { primary: "lbl.balance" },
  mistral: { primary: "lbl.balance" },
  moonshot: { primary: "lbl.balance" },
  poe: { primary: "lbl.points" },
};

const CODEXBAR_BALANCE_ONLY = {
  deepinfra: true,
  deepseek: true,
  mistral: true,
  moonshot: true,
  poe: true,
};

const utf8Enc = new TextEncoder();

function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

function clampPct(v) {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

function parseNum(v, fallback) {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clampUtf8(str, maxBytes) {
  const s = String(str || "").trim();
  if (!s) return "";
  if (utf8Enc.encode(s).length <= maxBytes) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const b = utf8Enc.encode(ch).length;
    if (used + b > maxBytes) break;
    out += ch;
    used += b;
  }
  return out.trim();
}

function parseTimestampSec(v) {
  if (v === null || v === undefined || v === "") return 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return v > 1e11 ? v / 1000 : v;
  }
  const num = Number(v);
  if (Number.isFinite(num) && num > 0) return num > 1e11 ? num / 1000 : num;
  const parsed = Date.parse(String(v));
  return Number.isFinite(parsed) && parsed > 0 ? parsed / 1000 : 0;
}

function fmtCountdown(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return L.ctx.t("dur.lt1m");
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d >= 1) return h > 0 ? L.ctx.t("dur.d_h", { d, h }) : L.ctx.t("dur.d", { n: d });
  if (h >= 1) return h + ":" + pad2(m);
  return L.ctx.t("dur.m", { n: m });
}

function fmtUsd(value) {
  if (!Number.isFinite(value)) return "$0";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs === 0) return "$0";
  if (abs >= 1000000) return sign + "$" + (abs / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (abs >= 10000) return sign + "$" + (abs / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  const fixed = abs < 1 ? abs.toFixed(3) : abs.toFixed(2);
  return sign + "$" + fixed.replace(/\.?0+$/, "");
}

function simpleHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function parseRetryAfterSec(header) {
  if (!header) return null;
  const s = String(header).trim();
  if (!s) return null;
  const n = Number(s);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const at = Date.parse(s);
  if (Number.isFinite(at)) {
    const diff = Math.ceil((at - Date.now()) / 1000);
    return diff > 0 ? diff : 0;
  }
  return null;
}

function nextUtcResetSec(interval) {
  if (!interval) return 0;
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  if (interval === "daily") return Math.floor(Date.UTC(y, m, d + 1) / 1000);
  if (interval === "weekly") {
    const weekday = now.getUTCDay() || 7;
    return Math.floor(Date.UTC(y, m, d + (8 - weekday)) / 1000);
  }
  if (interval === "monthly") return Math.floor(Date.UTC(y, m + 1, 1) / 1000);
  return 0;
}

function entityPrefix(instId) {
  return instId === "1" ? "" : "i" + instId + "_";
}

function cardIdFor(baseId, instId) {
  return instId === "1" ? baseId : baseId + "@" + instId;
}

function effectivePct(bucket, nowSec) {
  if (bucket.pct === null || bucket.pct === undefined || !Number.isFinite(bucket.pct)) return null;
  if (bucket.resetAt > 0 && nowSec >= bucket.resetAt) return 0;
  return clampPct(bucket.pct);
}

function classifyWindowText(text) {
  const s = String(text || "").trim().toLowerCase();
  if (!s) return "other";
  if (/(^|[^a-zа-яё0-9])(monthly|month|30d|28d|месяц|30д)([^a-zа-яё0-9]|$)/.test(s)) return "monthly";
  if (/(^|[^a-zа-яё0-9])(weekly|week|7d|неделя|7д)([^a-zа-яё0-9]|$)/.test(s)) return "weekly";
  if (/(^|[^a-zа-яё0-9])(daily|day|1d|24h|день|1д|24ч)([^a-zа-яё0-9]|$)/.test(s)) return "daily";
  if (/(^|[^a-zа-яё0-9])(session|rolling|five\s*hour|сессия)([^a-zа-яё0-9]|$)/.test(s)) return "session";
  const hm = s.match(/(^|[^a-zа-яё0-9])(\d+)\s*(h|ч|m|м)([^a-zа-яё0-9]|$)/);
  if (hm) {
    const n = Number(hm[2]);
    const unit = hm[3];
    if (unit === "m" || unit === "м") return "session";
    if (n > 0 && n < 24) return "session";
    if (n === 24) return "daily";
  }
  const dm = s.match(/(^|[^a-zа-яё0-9])(\d+)\s*(d|д)([^a-zа-яё0-9]|$)/);
  if (dm) {
    const n = Number(dm[2]);
    if (n >= 28) return "monthly";
    if (n >= 7) return "weekly";
    if (n >= 1) return "daily";
  }
  return "other";
}

function classifyWindowSeconds(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return "other";
  if (sec < LONG_WINDOW_SEC) return "session";
  if (sec < 7 * LONG_WINDOW_SEC) return "daily";
  if (sec < 28 * LONG_WINDOW_SEC) return "weekly";
  return "monthly";
}

function windowKindOf(bucket) {
  if (!bucket) return "other";
  if (bucket.windowKind) return bucket.windowKind;
  if (bucket.key === "5h" || bucket.key === "session" || bucket.key === "go_rolling") return "session";
  if (bucket.key === "daily") return "daily";
  if (bucket.key === "7d" || bucket.key === "weekly" || bucket.key === "go_weekly" || String(bucket.key || "").indexOf("7d_") === 0) return "weekly";
  if (bucket.key === "monthly" || bucket.key === "go_monthly") return "monthly";
  const fromKey = classifyWindowText(bucket.key);
  if (fromKey !== "other") return fromKey;
  return classifyWindowText(bucket.label);
}

function windowRankOf(bucket) {
  return WINDOW_ORDER[windowKindOf(bucket)] || WINDOW_ORDER.other;
}

function formEncode(pairs) {
  const parts = [];
  for (const [k, v] of pairs) {
    parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(v)));
  }
  return parts.join("&");
}

function slugify(name) {
  return String(name || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

async function fetchJson(ctx, url, opts) {
  try {
    const res = await ctx.net.fetch(url, opts || {});
    const retryAfterSec = parseRetryAfterSec(res.header("retry-after"));
    let data = null;
    if (res.text && res.text.trim()) {
      try {
        data = JSON.parse(res.text);
      } catch {
        data = null;
      }
    }
    return { ok: res.ok, status: res.status, data, text: res.text || "", retryAfterSec };
  } catch (e) {
    return { ok: false, status: 0, data: null, text: "", retryAfterSec: null, netError: String(e && e.message ? e.message : e) };
  }
}

function httpErrorSnapshot(provider, res) {
  if (res.status === 0) return { provider, fetchedAt: Date.now() / 1000, source: "api", buckets: [], error: { kind: "net", text: res.netError || L.ctx.t("err.no_net") } };
  if (res.status === 401 || res.status === 403) return { provider, fetchedAt: Date.now() / 1000, source: "api", buckets: [], error: { kind: "auth", text: L.ctx.t("err.auth", { status: res.status }) } };
  if (res.status === 429) return { provider, fetchedAt: Date.now() / 1000, source: "api", buckets: [], error: { kind: "rate_limit", text: L.ctx.t("err.rate"), retryAfterSec: res.retryAfterSec } };
  return { provider, fetchedAt: Date.now() / 1000, source: "api", buckets: [], error: { kind: "net", text: "HTTP " + res.status } };
}

function errorSnapshot(provider, kind, text, source) {
  return { provider, fetchedAt: Date.now() / 1000, source: source || "api", buckets: [], error: { kind, text } };
}

// ---- адаптеры провайдеров (возвращают нефильтрованные снимки для кэша) -------

function normalizeClaudeData(data, source, fetchedAt) {
  const buckets = [];
  const seen = {};

  function addBucket(key, label, pct, resetRaw, scoped, windowKind) {
    if (seen[key] || !Number.isFinite(pct)) return;
    seen[key] = true;
    buckets.push({
      key,
      label: clampUtf8(label, 19),
      label16: clampUtf8(label, 27),
      pct: clampPct(pct),
      resetAt: parseTimestampSec(resetRaw),
      scoped: !!scoped,
      windowKind: windowKind || "other",
    });
  }

  const root = data && data.rate_limits ? data.rate_limits : (data || {});
  const valOf = (obj) => {
    if (!obj || typeof obj !== "object") return NaN;
    if (Number.isFinite(obj.utilization)) return obj.utilization;
    if (Number.isFinite(obj.used_percentage)) return obj.used_percentage;
    if (Number.isFinite(obj.percent)) return obj.percent;
    return NaN;
  };

  if (root.five_hour) addBucket("5h", L.ctx.t("lbl.session"), valOf(root.five_hour), root.five_hour.resets_at, false, "session");
  if (root.seven_day) addBucket("7d", L.ctx.t("lbl.week"), valOf(root.seven_day), root.seven_day.resets_at, false, "weekly");
  if (root.seven_day_sonnet) {
    addBucket("7d_sonnet", "Sonnet", valOf(root.seven_day_sonnet), root.seven_day_sonnet.resets_at, true, "weekly");
  }

  const limits = Array.isArray(root.limits) ? root.limits : (Array.isArray(data && data.limits) ? data.limits : []);
  for (const lim of limits) {
    if (!lim || !Number.isFinite(lim.percent)) continue;
    if (lim.kind === "session") {
      addBucket("5h", L.ctx.t("lbl.session"), lim.percent, lim.resets_at, false, "session");
    } else if (lim.kind === "weekly_all") {
      addBucket("7d", L.ctx.t("lbl.week"), lim.percent, lim.resets_at, false, "weekly");
    } else if (lim.kind === "weekly_scoped") {
      const model = lim.scope && lim.scope.model && lim.scope.model.display_name ? String(lim.scope.model.display_name).trim() : "";
      const surface = lim.scope && lim.scope.surface ? String(lim.scope.surface).trim() : "";
      const name = model || surface;
      if (!name) continue;
      addBucket("7d_" + slugify(name), name, lim.percent, lim.resets_at, true, "weekly");
    }
  }

  if (!buckets.length) {
    return errorSnapshot("claude", "nodata", L.ctx.t("err.no_claude"), source);
  }
  buckets.sort((a, b) => (a.scoped ? 10 : windowRankOf(a)) - (b.scoped ? 10 : windowRankOf(b)));
  return { provider: "claude", fetchedAt: fetchedAt || 0, source, buckets, error: null };
}

async function readClaudeBridge(inst) {
  const dir = String(inst.settings.get("claudeDir") || "").trim();
  if (!dir) return null;
  try {
    const r = await inst.files.read(BRIDGE_FILE, { dir: "claudeDir", whole: true });
    if (!r || !r.text || !r.text.trim()) return null;
    const parsed = JSON.parse(r.text);
    // Без поля `at` считаем возраст неизвестным (0), чтобы режим auto не держал устаревший файл вечно свежим
    const at = parseTimestampSec(parsed.at);
    const snap = normalizeClaudeData(parsed, "bridge", at);
    return snap.error ? null : snap;
  } catch {
    return null;
  }
}

let keychainUnavailable = false;

async function readClaudeCredentials(ctx, inst) {
  const dir = String(inst.settings.get("claudeDir") || "").trim();
  if (dir) {
    try {
      const r = await inst.files.read(".credentials.json", { dir: "claudeDir", whole: true });
      if (r && r.text && r.text.trim()) {
        const parsed = JSON.parse(r.text);
        const oauth = parsed && parsed.claudeAiOauth;
        if (oauth && oauth.accessToken) return { oauth, source: "file" };
      }
    } catch {
      // файла может не быть (например, на macOS с Keychain)
    }
  }

  if (!keychainUnavailable) {
    try {
      const r = await ctx.exec.run("claude_keychain");
      if (r && r.code === 0 && r.stdout && r.stdout.trim()) {
        const parsed = JSON.parse(r.stdout.trim());
        const oauth = parsed && parsed.claudeAiOauth;
        if (oauth && oauth.accessToken) return { oauth, source: "keychain" };
      }
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      if (msg.indexOf("не найдена") >= 0) keychainUnavailable = true;
    }
  }
  return null;
}

async function fetchClaude(ctx, inst, allowRemote) {
  const sourceMode = String(inst.settings.get("claudeSource") || "auto");
  const nowSec = Date.now() / 1000;

  if (sourceMode === "bridge" || sourceMode === "auto") {
    const bridge = await readClaudeBridge(inst);
    if (sourceMode === "bridge") {
      return bridge || errorSnapshot("claude", "nodata", L.ctx.t("err.no_file", { file: BRIDGE_FILE }), "bridge");
    }
    if (bridge && bridge.fetchedAt > 0 && (nowSec - bridge.fetchedAt) <= BRIDGE_FRESH_SEC) {
      return bridge;
    }
    if (!allowRemote && bridge) {
      return bridge;
    }
  }

  if (!allowRemote) return null;

  const creds = await readClaudeCredentials(ctx, inst);
  if (!creds || !creds.oauth || !creds.oauth.accessToken) {
    const fallback = sourceMode === "auto" ? await readClaudeBridge(inst) : null;
    if (fallback) return fallback;
    return errorSnapshot("claude", "auth", L.ctx.t("err.claude_no_creds"), "oauth");
  }

  const expSec = parseTimestampSec(creds.oauth.expiresAt);
  if (expSec > 0 && nowSec >= expSec) {
    // read-only песочница: не вызываем refresh_token, чтобы не сломать ротацию токена Claude Code
    return errorSnapshot("claude", "expired", L.ctx.t("err.claude_expired"), "oauth");
  }

  const res = await fetchJson(ctx, "https://api.anthropic.com/api/oauth/usage", {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + creds.oauth.accessToken,
      "anthropic-beta": "oauth-2025-04-20",
    },
  });
  if (!res.ok) {
    if (res.status === 401) {
      return errorSnapshot("claude", "expired", L.ctx.t("err.claude_rejected"), "oauth");
    }
    return httpErrorSnapshot("claude", res);
  }
  return normalizeClaudeData(res.data, "oauth", Date.now() / 1000);
}

function codexWindowLabel(winSec, fallback) {
  if (!Number.isFinite(winSec) || winSec < LONG_WINDOW_SEC) return fallback;
  if (winSec >= 28 * LONG_WINDOW_SEC) return L.ctx.t("lbl.month");
  if (winSec >= 7 * LONG_WINDOW_SEC) return L.ctx.t("lbl.week");
  return L.ctx.t("dur.d", { n: Math.round(winSec / LONG_WINDOW_SEC) });
}

async function fetchCodex(ctx, inst) {
  let raw;
  try {
    const r = await inst.files.read("auth.json", { dir: "codexDir", whole: true });
    raw = JSON.parse(r.text);
  } catch (e) {
    return errorSnapshot("codex", "auth", L.ctx.t("err.codex_no_auth", { error: e && e.message ? e.message : e }));
  }

  const accessToken = raw && raw.tokens && raw.tokens.access_token;
  const accountId = raw && raw.tokens && raw.tokens.account_id;
  if (!accessToken || !accountId) {
    return errorSnapshot("codex", "auth", L.ctx.t("err.codex_no_token"));
  }

  const res = await fetchJson(ctx, "https://chatgpt.com/backend-api/wham/usage", {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + accessToken,
      "ChatGPT-Account-Id": accountId,
    },
  });
  if (!res.ok) return httpErrorSnapshot("codex", res);

  const rl = (res.data && res.data.rate_limit) || {};
  const rawWins = [];
  if (rl.primary_window && Number.isFinite(rl.primary_window.used_percent)) {
    rawWins.push({ slot: "primary", win: rl.primary_window, fallback: L.ctx.t("lbl.session") });
  }
  if (rl.secondary_window && Number.isFinite(rl.secondary_window.used_percent)) {
    rawWins.push({ slot: "secondary", win: rl.secondary_window, fallback: L.ctx.t("lbl.week") });
  }
  // Классифицируем окна по длительности и не отбрасываем secondary при длинном primary
  rawWins.sort((a, b) => {
    const da = Number.isFinite(a.win.limit_window_seconds) ? a.win.limit_window_seconds : (a.slot === "primary" ? 18000 : 604800);
    const db = Number.isFinite(b.win.limit_window_seconds) ? b.win.limit_window_seconds : (b.slot === "primary" ? 18000 : 604800);
    return da - db;
  });

  const buckets = [];
  for (const item of rawWins) {
    const w = item.win;
    const lbl = codexWindowLabel(w.limit_window_seconds, item.fallback);
    const isLong = Number.isFinite(w.limit_window_seconds) ? w.limit_window_seconds >= LONG_WINDOW_SEC : item.slot === "secondary";
    const kind = Number.isFinite(w.limit_window_seconds)
      ? classifyWindowSeconds(w.limit_window_seconds)
      : (isLong ? "weekly" : "session");
    buckets.push({
      key: isLong ? "win_" + (w.limit_window_seconds || "week") : "session",
      label: clampUtf8(lbl, 19),
      label16: clampUtf8(lbl, 27),
      pct: clampPct(w.used_percent),
      resetAt: parseTimestampSec(w.reset_at),
      windowKind: kind,
    });
  }

  const credits = res.data && res.data.credits;
  if (credits && buckets.length < 4) {
    const secText = credits.unlimited ? "∞" : (!credits.has_credits ? "$0" : (credits.balance || L.ctx.t("credits.some")));
    buckets.push({
      key: "credits",
      label: L.ctx.t("lbl.credits"),
      pct: null,
      resetAt: 0,
      sec: clampUtf8(secText, 23),
    });
  }
  const resetCredits = res.data && res.data.rate_limit_reset_credits;
  if (resetCredits && Number.isFinite(resetCredits.available_count) && buckets.length < 4) {
    buckets.push({
      key: "resets",
      label: L.ctx.t("lbl.resets"),
      pct: null,
      resetAt: 0,
      sec: clampUtf8(L.ctx.t("count.pcs", { n: resetCredits.available_count }), 23),
    });
  }

  if (!buckets.length) return errorSnapshot("codex", "nodata", L.ctx.t("err.codex_no_windows"));
  return { provider: "codex", fetchedAt: Date.now() / 1000, source: "api", buckets, error: null };
}

function geminiScopeHash(inst) {
  return simpleHash(String(inst.settings.get("geminiDir") || "").trim().toLowerCase());
}

async function resolveGeminiAccessToken(ctx, inst, forceRefresh) {
  let creds;
  try {
    const r = await inst.files.read("oauth_creds.json", { dir: "geminiDir", whole: true });
    creds = JSON.parse(r.text);
  } catch (e) {
    return { error: errorSnapshot("gemini", "auth", L.ctx.t("err.gemini_no_creds", { error: e && e.message ? e.message : e })) };
  }

  const secretKey = "gemini_tok_" + inst.id + "_" + geminiScopeHash(inst);
  let cached = null;
  const cachedRaw = ctx.secrets ? ctx.secrets.get(secretKey) : undefined;
  if (cachedRaw) {
    try { cached = JSON.parse(cachedRaw); } catch { cached = null; }
  }

  const fileExp = parseTimestampSec(creds.expiry_date);
  const cachedExp = cached ? parseTimestampSec(cached.expiresAt) : 0;
  const nowSec = Date.now() / 1000;

  if (!forceRefresh) {
    if (cached && cached.accessToken && cachedExp > Math.max(fileExp, nowSec + 60)) {
      return { token: cached.accessToken, creds };
    }
    if (creds.access_token && (fileExp === 0 || fileExp > nowSec + 60)) {
      return { token: creds.access_token, creds };
    }
  }

  const refreshToken = creds.refresh_token;
  const clientId = String(inst.settings.get("geminiClientId") || creds.client_id || "").trim();
  const clientSecret = String(inst.settings.get("geminiClientSecret") || creds.client_secret || "").trim();

  if (refreshToken && clientId) {
    const pairs = [
      ["grant_type", "refresh_token"],
      ["refresh_token", refreshToken],
      ["client_id", clientId],
    ];
    if (clientSecret) pairs.push(["client_secret", clientSecret]);
    const tr = await fetchJson(ctx, "https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: formEncode(pairs),
    });
    if (tr.ok && tr.data && tr.data.access_token) {
      const expiresAt = Date.now() + (Number(tr.data.expires_in) || 3600) * 1000;
      if (ctx.secrets) ctx.secrets.set(secretKey, JSON.stringify({ accessToken: tr.data.access_token, expiresAt }));
      return { token: tr.data.access_token, creds };
    }
  }

  if (!forceRefresh && creds.access_token) {
    return { token: creds.access_token, creds };
  }
  return { error: errorSnapshot("gemini", "expired", L.ctx.t("err.gemini_expired")) };
}

async function geminiApiPost(ctx, token, method, body) {
  return await fetchJson(ctx, "https://cloudcode-pa.googleapis.com/v1internal:" + method, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function fetchGemini(ctx, inst) {
  let tok = await resolveGeminiAccessToken(ctx, inst, false);
  if (tok.error) return tok.error;

  const scope = geminiScopeHash(inst);
  const projStorageKey = "gemini_proj_" + inst.id + "_" + scope;
  let projectId = String(inst.settings.get("geminiProjectId") || "").trim()
    || String((ctx.storage && ctx.storage.get(projStorageKey)) || "").trim();

  if (!projectId) {
    let lc = await geminiApiPost(ctx, tok.token, "loadCodeAssist", {
      metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" },
    });
    if (lc.status === 401) {
      tok = await resolveGeminiAccessToken(ctx, inst, true);
      if (tok.error) return tok.error;
      lc = await geminiApiPost(ctx, tok.token, "loadCodeAssist", {
        metadata: { ideType: "IDE_UNSPECIFIED", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" },
      });
    }
    if (!lc.ok) return httpErrorSnapshot("gemini", lc);
    projectId = String((lc.data && lc.data.cloudaicompanionProject) || "").trim();
    if (!projectId) return errorSnapshot("gemini", "nodata", L.ctx.t("err.no_project"));
    if (ctx.storage) ctx.storage.set(projStorageKey, projectId);
  }

  let qr = await geminiApiPost(ctx, tok.token, "retrieveUserQuota", { project: projectId });
  if (qr.status === 401) {
    tok = await resolveGeminiAccessToken(ctx, inst, true);
    if (tok.error) return tok.error;
    qr = await geminiApiPost(ctx, tok.token, "retrieveUserQuota", { project: projectId });
  }
  if (!qr.ok) return httpErrorSnapshot("gemini", qr);

  const rawBuckets = (qr.data && Array.isArray(qr.data.buckets)) ? qr.data.buckets : [];
  const models = [];
  const allNames = [];
  for (const b of rawBuckets) {
    if (!b || !b.modelId || b.remainingFraction === null || b.remainingFraction === undefined) continue;
    if (String(b.modelId).endsWith("_vertex")) continue;
    allNames.push(b.modelId);
    const shortName = String(b.modelId).replace(/^models\//, "").replace(/^gemini-/, "");
    const pct = clampPct((1 - Number(b.remainingFraction)) * 100);
    models.push({
      key: b.modelId,
      label: clampUtf8(shortName, 19),
      label16: clampUtf8(shortName, 27),
      pct,
      resetAt: parseTimestampSec(b.resetTime),
    });
  }

  if (allNames.length && ctx.storage) {
    ctx.storage.set("gemini_models_" + scope, allNames);
  }

  if (!models.length) {
    return {
      provider: "gemini",
      fetchedAt: Date.now() / 1000,
      source: "api",
      buckets: [{ key: "overall", label: L.ctx.t("lbl.quota"), pct: 0, resetAt: 0 }],
      error: null,
    };
  }

  models.sort((a, b) => b.pct - a.pct);
  // Возвращаем все модели без фильтра — фильтрация по geminiModel идёт в projectSnapshot
  return { provider: "gemini", fetchedAt: Date.now() / 1000, source: "api", buckets: models, error: null };
}

async function fetchAntigravity(ctx, inst) {
  const runtime = String((inst && inst.settings.get("agyRuntime")) || "auto").trim().toLowerCase();
  const distro = String((inst && inst.settings.get("agyWslDistro")) || "").trim();
  const execOpts = { wsl: runtime === "local" || runtime === "wsl" ? runtime : "auto" };
  if (distro && execOpts.wsl !== "local") execOpts.distro = distro;

  let r;
  try {
    r = await ctx.exec.run("agy_usage", null, execOpts);
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    if (msg.indexOf("не найдена") >= 0) {
      return errorSnapshot("antigravity", "auth", L.ctx.t(msg.indexOf("WSL") >= 0 ? "err.agy_no_wsl" : "err.agy_no_path"), "cli");
    }
    if (msg.indexOf("wsl.exe не найден") >= 0) return errorSnapshot("antigravity", "auth", L.ctx.t("err.no_wsl"), "cli");
    if (msg.indexOf("не уложился") >= 0) return errorSnapshot("antigravity", "net", L.ctx.t("err.agy_timeout"), "cli");
    return errorSnapshot("antigravity", "net", L.ctx.t("err.agy", { error: msg }), "cli");
  }

  if (!r || r.code !== 0 || !r.stdout || !r.stdout.trim()) {
    const detail = (r && r.stderr && r.stderr.trim()) || L.ctx.t("err.code", { code: r ? r.code : "?" });
    return errorSnapshot("antigravity", "net", "agy: " + detail.slice(0, 80), "cli");
  }

  let parsed;
  try {
    parsed = JSON.parse(r.stdout.trim());
  } catch {
    return errorSnapshot("antigravity", "net", L.ctx.t("err.agy_not_json"), "cli");
  }
  if (!parsed || parsed.status !== "SUCCESS" || !parsed.command || !parsed.command.data || !Array.isArray(parsed.command.data.groups)) {
    return errorSnapshot("antigravity", "nodata", L.ctx.t("err.agy_status", { status: String(parsed && parsed.status ? parsed.status : "unknown") }), "cli");
  }

  const buckets = [];
  const seen = {};
  for (const grp of parsed.command.data.groups) {
    const rawGroup = String((grp && grp.name) || "Antigravity").trim();
    const shortGroup = rawGroup
      .replace(/\s*\([^)]*\)\s*$/, "")
      .replace(/^Gemini Models$/i, "Gemini")
      .replace(/^Claude and GPT models$/i, "Claude/GPT");
    const grpBuckets = (grp && Array.isArray(grp.buckets)) ? grp.buckets.filter((b) => b && b.id && typeof b.remaining_fraction === "number") : [];
    const multi = grpBuckets.length > 1;
    const groupItems = [];
    for (const b of grpBuckets) {
      if (seen[b.id]) continue;
      seen[b.id] = true;
      const suffix = multi && (b.window || b.name) ? " " + String(b.window || b.name).replace(/\s*remaining$/i, "").trim() : "";
      const lbl = shortGroup + suffix;
      let kind = classifyWindowText(b.window);
      if (kind === "other") kind = classifyWindowText(b.id);
      if (kind === "other") kind = classifyWindowText(b.name);
      groupItems.push({
        key: b.id,
        label: clampUtf8(lbl, 19),
        label16: clampUtf8(lbl, 27),
        pct: clampPct((1 - b.remaining_fraction) * 100),
        resetAt: parseTimestampSec(b.reset_time),
        group: shortGroup,
        windowKind: kind,
      });
    }
    groupItems.sort((a, b) => windowRankOf(a) - windowRankOf(b));
    for (const item of groupItems) buckets.push(item);
  }

  if (!buckets.length) return errorSnapshot("antigravity", "nodata", L.ctx.t("err.agy_no_quota"), "cli");
  return { provider: "antigravity", fetchedAt: Date.now() / 1000, source: "cli", buckets: buckets.slice(0, 4), error: null };
}

async function fetchOpenRouter(ctx, inst) {
  const apiKey = String(inst.settings.get("apiKey") || "").trim();
  if (!apiKey) return errorSnapshot("openrouter", "auth", L.ctx.t("err.key", { name: "OpenRouter" }));

  const res = await fetchJson(ctx, "https://openrouter.ai/api/v1/key", {
    method: "GET",
    headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
  });
  if (!res.ok) return httpErrorSnapshot("openrouter", res);

  const d = res.data && res.data.data;
  if (!d) return errorSnapshot("openrouter", "nodata", L.ctx.t("err.empty", { name: "OpenRouter" }));

  const buckets = [];
  if (d.limit !== null && d.limit !== undefined && Number(d.limit) > 0) {
    const limit = Number(d.limit);
    const interval = d.limit_reset || null;
    const used = d.limit_remaining !== null && d.limit_remaining !== undefined
      ? Math.max(0, limit - Number(d.limit_remaining))
      : Number(interval === "daily" ? (d.usage_daily ?? d.usage) : interval === "weekly" ? (d.usage_weekly ?? d.usage) : interval === "monthly" ? (d.usage_monthly ?? d.usage) : d.usage) || 0;
    const pct = clampPct((used / limit) * 100);
    buckets.push({
      key: "limit",
      label: L.ctx.t("lbl.limit"),
      pct,
      resetAt: nextUtcResetSec(interval),
      shortUnit: clampUtf8(fmtUsd(used) + " / " + fmtUsd(limit), 23),
      windowKind: interval === "daily" || interval === "weekly" || interval === "monthly" ? interval : "other",
    });
  }

  if (Number.isFinite(d.usage_daily)) {
    buckets.push({ key: "daily", label: L.ctx.t("lbl.day"), pct: null, resetAt: nextUtcResetSec("daily"), sec: clampUtf8(fmtUsd(d.usage_daily), 23) });
  }
  if (Number.isFinite(d.usage_weekly)) {
    buckets.push({ key: "weekly", label: L.ctx.t("lbl.week"), pct: null, resetAt: nextUtcResetSec("weekly"), sec: clampUtf8(fmtUsd(d.usage_weekly), 23) });
  }
  if (Number.isFinite(d.usage_monthly)) {
    buckets.push({ key: "monthly", label: L.ctx.t("lbl.month"), pct: null, resetAt: nextUtcResetSec("monthly"), sec: clampUtf8(fmtUsd(d.usage_monthly), 23) });
  }
  if (buckets.length < 4 && Number.isFinite(d.usage)) {
    buckets.push({ key: "total", label: L.ctx.t("lbl.total"), pct: null, resetAt: 0, sec: clampUtf8(fmtUsd(d.usage), 23) });
  }

  if (!buckets.length) return errorSnapshot("openrouter", "nodata", L.ctx.t("err.no_data_of", { name: "OpenRouter" }));
  return { provider: "openrouter", fetchedAt: Date.now() / 1000, source: "api", buckets: buckets.slice(0, 4), error: null };
}

async function fetchOpenCode(ctx, inst) {
  const apiKey = String(inst.settings.get("apiKey") || "").trim();
  if (!apiKey) return errorSnapshot("opencode", "auth", L.ctx.t("err.key", { name: "OpenCode" }));
  const ws = String(inst.settings.get("opencodeWorkspace") || "").trim();

  const baseHeaders = { Authorization: "Bearer " + apiKey, Accept: "application/json" };
  const goHeaders = ws ? { Authorization: "Bearer " + apiKey, Accept: "application/json", "x-opencode-org-id": ws } : baseHeaders;
  const budgetHeaders = ws ? { Authorization: "Bearer " + apiKey, Accept: "application/json", "x-org-id": ws } : baseHeaders;

  const [goRes, budgetRes, billingRes] = await Promise.all([
    fetchJson(ctx, "https://opencode.ai/zen/go/v1/usage", { method: "GET", headers: goHeaders }),
    fetchJson(ctx, "https://opencode.ai/console/api/policies/current-budgets", { method: "GET", headers: budgetHeaders }),
    fetchJson(ctx, "https://opencode.ai/console/api/billing/status", { method: "GET", headers: baseHeaders }),
  ]);

  const buckets = [];
  if (goRes.ok && goRes.data && goRes.data.usage) {
    const u = goRes.data.usage;
    const defs = [
      ["go_rolling", u.rolling, L.ctx.t("lbl.5h"), "session"],
      ["go_weekly", u.weekly, L.ctx.t("lbl.week"), "weekly"],
      ["go_monthly", u.monthly, L.ctx.t("lbl.month"), "monthly"],
    ];
    for (const [key, m, lbl, kind] of defs) {
      if (!m) continue;
      const pct = m.status === "rate-limited" ? 100 : (Number.isFinite(m.percent) ? clampPct(m.percent) : null);
      if (pct === null) continue;
      buckets.push({ key, label: lbl, pct, resetAt: parseTimestampSec(m.resetsAt), windowKind: kind });
    }
  }

  if (budgetRes.ok && Array.isArray(budgetRes.data)) {
    for (const b of budgetRes.data) {
      if (!b || !Number.isFinite(b.limitDollars)) continue;
      const limit = Number(b.limitDollars);
      if (b.per === "model" && Array.isArray(b.models) && b.models.length > 0) {
        for (const m of b.models) {
          const spent = Number.isFinite(m.spentDollars) ? Number(m.spentDollars) : 0;
          const pct = limit > 0 ? clampPct((spent / limit) * 100) : 100;
          const name = String(m.name || m.modelID || L.ctx.t("lbl.model"));
          buckets.push({
            key: "budget_" + slugify(b.ruleID + "_" + name),
            label: clampUtf8(name, 19),
            label16: clampUtf8(name, 27),
            pct,
            resetAt: parseTimestampSec(b.resetsAt),
            shortUnit: clampUtf8(fmtUsd(spent) + " / " + fmtUsd(limit), 23),
          });
        }
      } else {
        const spent = Number.isFinite(b.spentDollars) ? Number(b.spentDollars) : 0;
        const pct = limit > 0 ? clampPct((spent / limit) * 100) : 100;
        buckets.push({
          key: "budget_" + slugify(b.ruleID || "main"),
          label: L.ctx.t("lbl.budget"),
          pct,
          resetAt: parseTimestampSec(b.resetsAt),
          shortUnit: clampUtf8(fmtUsd(spent) + " / " + fmtUsd(limit), 23),
        });
      }
    }
  }

  if (billingRes.ok && billingRes.data && billingRes.data.balanceMicroCents !== undefined && billingRes.data.balanceMicroCents !== null) {
    const bal = Number(billingRes.data.balanceMicroCents);
    if (Number.isFinite(bal)) {
      buckets.push({
        key: "zen_balance",
        label: L.ctx.t("lbl.balance"),
        pct: null,
        resetAt: 0,
        sec: clampUtf8(fmtUsd(bal / MICROCENTS_PER_DOLLAR), 23),
      });
    }
  }

  if (buckets.length > 0) {
    return { provider: "opencode", fetchedAt: Date.now() / 1000, source: "api", buckets: buckets.slice(0, 4), error: null };
  }

  // 403 означает отсутствие этого тарифа; проверяем реальные сбои по всем трём эндпоинтам
  const failures = [goRes, budgetRes, billingRes].filter((r) => !r.ok && r.status !== 403);
  const authFail = failures.find((r) => r.status === 401);
  if (authFail) return httpErrorSnapshot("opencode", authFail);
  const rlFail = failures.find((r) => r.status === 429);
  if (rlFail) return httpErrorSnapshot("opencode", rlFail);
  if (failures.length > 0) return httpErrorSnapshot("opencode", failures[0]);
  return errorSnapshot("opencode", "nodata", L.ctx.t("err.opencode_none"));
}

async function fetchMiniMax(ctx, inst) {
  const apiKey = String(inst.settings.get("apiKey") || "").trim();
  if (!apiKey) return errorSnapshot("minimax", "auth", L.ctx.t("err.key", { name: "MiniMax" }));

  const res = await fetchJson(ctx, "https://platform.minimax.io/v1/api/openplatform/coding_plan/remains", {
    method: "GET",
    headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
  });
  if (!res.ok) return httpErrorSnapshot("minimax", res);

  const br = res.data && res.data.base_resp;
  if (!br || br.status_code !== 0) {
    return errorSnapshot("minimax", "net", (br && br.status_msg) || L.ctx.t("err.api", { name: "MiniMax" }));
  }
  const list = Array.isArray(res.data.model_remains) ? res.data.model_remains : [];
  const model = list.find((m) => m && m.model_name === "general") || list[0];
  if (!model) return errorSnapshot("minimax", "nodata", L.ctx.t("err.no_general"));

  const buckets = [];
  if (Number.isFinite(model.current_interval_remaining_percent)) {
    buckets.push({
      key: "daily",
      label: L.ctx.t("lbl.day"),
      pct: clampPct(100 - model.current_interval_remaining_percent),
      resetAt: parseTimestampSec(model.end_time),
      windowKind: "daily",
    });
  }
  if (Number.isFinite(model.current_weekly_remaining_percent)) {
    buckets.push({
      key: "weekly",
      label: L.ctx.t("lbl.week"),
      pct: clampPct(100 - model.current_weekly_remaining_percent),
      resetAt: parseTimestampSec(model.weekly_end_time),
      windowKind: "weekly",
    });
  }
  if (!buckets.length) return errorSnapshot("minimax", "nodata", L.ctx.t("err.minimax_none"));
  return { provider: "minimax", fetchedAt: Date.now() / 1000, source: "api", buckets, error: null };
}

function lblText(v) {
  return String(v).indexOf("lbl.") === 0 ? L.ctx.t(v) : v;
}

function codexBarWindowLabel(providerId, winKey, win) {
  const mapped = CODEXBAR_WINDOW_LABELS[String(providerId || "").toLowerCase()];
  if (mapped && mapped[winKey]) return lblText(mapped[winKey]);
  const mins = win && Number(win.windowMinutes);
  if (Number.isFinite(mins) && mins > 0) {
    if (mins >= 28 * 1440) return L.ctx.t("lbl.month");
    if (mins >= 7 * 1440) return L.ctx.t("lbl.week");
    if (mins >= 1440) return mins === 1440 ? L.ctx.t("lbl.day") : L.ctx.t("dur.d", { n: Math.round(mins / 1440) });
    if (mins >= 60) return L.ctx.t("dur.h", { n: Math.round(mins / 60) });
    return L.ctx.t("dur.m", { n: mins });
  }
  return L.ctx.t(winKey === "primary" ? "lbl.main" : "lbl.extra");
}

async function fetchCodexBarAll(ctx, port) {
  const res = await fetchJson(ctx, "http://127.0.0.1:" + port + "/usage", {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) return { error: httpErrorSnapshot("codexbar", res) };
  if (!Array.isArray(res.data)) {
    return { error: errorSnapshot("codexbar", "net", L.ctx.t("err.codexbar_bad"), "codexbar") };
  }
  return { provider: "codexbar", fetchedAt: Date.now() / 1000, source: "codexbar", payloads: res.data, buckets: [], error: null };
}

function extractCodexBarSnapshot(rawSnap, provId, account) {
  if (!provId) return errorSnapshot("codexbar", "auth", L.ctx.t("err.codexbar_provider"), "codexbar");
  if (!rawSnap || rawSnap.error) return rawSnap || errorSnapshot("codexbar", "net", L.ctx.t("err.no_data_of", { name: "CodexBar" }), "codexbar");
  const payloads = Array.isArray(rawSnap.payloads) ? rawSnap.payloads : [];

  const matches = payloads.filter((p) => p && String(p.provider || "").toLowerCase() === provId.toLowerCase());
  const payload = account
    ? matches.find((p) => String(p.account || "") === account)
    : (matches.find((p) => p.usage) || matches[0]);
  if (!payload) return errorSnapshot("codexbar", "nodata", L.ctx.t("err.codexbar_no_data", { provider: provId }), "codexbar");
  if (payload.error && payload.error.message) {
    return errorSnapshot("codexbar", "net", String(payload.error.message), "codexbar");
  }

  const u = payload.usage || {};
  const balanceOnly = !!CODEXBAR_BALANCE_ONLY[provId.toLowerCase()];
  const buckets = [];
  const winPairs = [["primary", u.primary], ["secondary", u.secondary], ["tertiary", u.tertiary]];
  for (const [wk, w] of winPairs) {
    if (!w || w.isSyntheticPlaceholder) continue;
    const lbl = codexBarWindowLabel(provId, wk, w);
    if (balanceOnly && wk === "primary") {
      buckets.push({
        key: wk,
        label: clampUtf8(lbl, 19),
        label16: clampUtf8(lbl, 27),
        pct: null,
        resetAt: 0,
        sec: clampUtf8(String(w.resetDescription || "—"), 23),
      });
    } else if (Number.isFinite(w.usedPercent)) {
      const mins = Number(w.windowMinutes);
      const kind = Number.isFinite(mins) && mins > 0 ? classifyWindowSeconds(mins * 60) : classifyWindowText(lbl);
      buckets.push({
        key: wk,
        label: clampUtf8(lbl, 19),
        label16: clampUtf8(lbl, 27),
        pct: clampPct(w.usedPercent),
        resetAt: parseTimestampSec(w.resetsAt),
        windowKind: kind,
      });
    }
  }
  for (const ex of (Array.isArray(u.extraRateWindows) ? u.extraRateWindows : [])) {
    if (buckets.length >= 4) break;
    if (!ex || !ex.window || ex.usageKnown === false || !Number.isFinite(ex.window.usedPercent)) continue;
    const lbl = String(ex.title || ex.id || L.ctx.t("lbl.quota"));
    buckets.push({
      key: "extra_" + slugify(ex.id || lbl),
      label: clampUtf8(lbl, 19),
      label16: clampUtf8(lbl, 27),
      pct: clampPct(ex.window.usedPercent),
      resetAt: parseTimestampSec(ex.window.resetsAt),
    });
  }

  if (!buckets.length) return errorSnapshot("codexbar", "nodata", L.ctx.t("err.no_windows", { provider: provId }), "codexbar");
  return { provider: "codexbar", fetchedAt: rawSnap.fetchedAt, source: "codexbar", buckets: buckets.slice(0, 4), error: null };
}

// Проекция общего нефильтрованного снимка на настройки конкретного экземпляра
function projectSnapshot(inst, rawSnap) {
  if (!rawSnap || rawSnap.error) return rawSnap;
  const prov = String(inst.settings.get("provider") || "claude");
  if (prov === "codexbar") {
    const provId = String(inst.settings.get("codexBarProvider") || "").trim();
    const account = String(inst.settings.get("codexBarAccount") || "").trim();
    return extractCodexBarSnapshot(rawSnap, provId, account);
  }
  if (prov === "claude") {
    const showScoped = inst.settings.get("claudeScoped") !== false;
    const list = showScoped ? rawSnap.buckets : rawSnap.buckets.filter((b) => !b.scoped);
    return {
      provider: rawSnap.provider,
      fetchedAt: rawSnap.fetchedAt,
      source: rawSnap.source,
      buckets: list.slice(0, 4),
      error: null,
    };
  }
  if (prov === "gemini") {
    const filter = String(inst.settings.get("geminiModel") || "").trim();
    const selected = filter
      ? rawSnap.buckets.filter((m) => m.key === filter || m.label === filter)
      : rawSnap.buckets.slice(0, 4);
    const out = selected.length ? selected.slice(0, 4) : rawSnap.buckets.slice(0, 4);
    return {
      provider: rawSnap.provider,
      fetchedAt: rawSnap.fetchedAt,
      source: rawSnap.source,
      buckets: out,
      error: null,
    };
  }
  return rawSnap;
}

// ---- отображение карточек, сущностей и тостов -------------------------------

function displayNameOf(inst) {
  const custom = String(inst.settings.get("label") || "").trim();
  if (custom) return custom;
  const prov = String(inst.settings.get("provider") || "claude");
  if (prov === "codexbar") {
    const cb = String(inst.settings.get("codexBarProvider") || "").trim();
    if (cb) return cb.charAt(0).toUpperCase() + cb.slice(1);
  }
  return PROVIDER_TITLES[prov] || inst.name || prov;
}

// Первые варианты НЕ обрезаем заранее, чтобы хост (PluginPayloadSchema.Pick)
// сам выбрал самый длинный вариант, влезающий в 31 байт UTF-8 целиком.
function buildSummaryTitle(name, shortReset, weeklyReset) {
  if (shortReset && weeklyReset && shortReset !== weeklyReset) {
    return [
      name + " · " + shortReset + " / " + weeklyReset,
      name + " · " + shortReset + "/" + weeklyReset,
      name + " " + shortReset + "/" + weeklyReset,
      clampUtf8(shortReset + " / " + weeklyReset, 31),
    ];
  }
  const single = shortReset || weeklyReset || "";
  if (!single) return clampUtf8(name, 31);
  return [
    L.ctx.t("reset_named", { name, time: single }),
    name + " · " + single,
    clampUtf8(single, 31),
  ];
}

function selectHeadlineResets(pctBuckets, thresholds) {
  let hasStructured = false;
  const groupWeeklyFull = {};

  for (const item of pctBuckets) {
    const kind = windowKindOf(item.bucket);
    if (kind === "session" || kind === "daily" || kind === "weekly") {
      hasStructured = true;
    }
    if (kind === "weekly" && !item.bucket.scoped && item.pct >= 100) {
      groupWeeklyFull[item.bucket.group || ""] = true;
    }
  }

  if (hasStructured) {
    let shortSec = 0;
    let weeklyFullSec = 0;
    let weeklyActiveSec = 0;
    let weeklyAnySec = 0;
    let scopedWeeklySec = 0;

    for (const item of pctBuckets) {
      const kind = windowKindOf(item.bucket);
      const sec = item.resetSec;
      if (sec <= 0) continue;

      if (kind === "session" || kind === "daily") {
        if (item.pct <= 0) continue;
        if (groupWeeklyFull[item.bucket.group || ""]) continue;
        if (shortSec === 0 || sec < shortSec) shortSec = sec;
      } else if (kind === "weekly") {
        if (item.bucket.scoped) {
          if (scopedWeeklySec === 0 || sec < scopedWeeklySec) scopedWeeklySec = sec;
        } else {
          if (item.pct >= 100 && (weeklyFullSec === 0 || sec < weeklyFullSec)) weeklyFullSec = sec;
          if (item.pct > 0 && (weeklyActiveSec === 0 || sec < weeklyActiveSec)) weeklyActiveSec = sec;
          if (weeklyAnySec === 0 || sec < weeklyAnySec) weeklyAnySec = sec;
        }
      }
    }

    const weeklySec = weeklyFullSec || weeklyActiveSec || weeklyAnySec || scopedWeeklySec;
    return {
      shortReset: shortSec > 0 ? fmtCountdown(shortSec) : "",
      weeklyReset: weeklySec > 0 ? fmtCountdown(weeklySec) : "",
    };
  }

  const b1 = pctBuckets[0] || null;
  const b2 = pctBuckets[1] || null;
  const r1Sec = b1 ? b1.resetSec : 0;
  const r2Sec = b2 ? b2.resetSec : 0;
  let single = "";
  if (b2 && b2.pct >= thresholds.critAt && r2Sec > 0) single = fmtCountdown(r2Sec);
  else if (r1Sec > 0) single = fmtCountdown(r1Sec);
  else if (r2Sec > 0) single = fmtCountdown(r2Sec);
  return { shortReset: single, weeklyReset: "" };
}

function shouldShowProgressEta(item) {
  if (!item || item.resetSec <= 0) return false;
  const kind = windowKindOf(item.bucket);
  if ((kind === "session" || kind === "daily") && item.pct <= 0) return false;
  return true;
}

function renderInstance(ctx, inst, snap, staleError, thresholds, toastState, saveToastState) {
  const nowSec = Date.now() / 1000;
  const name = displayNameOf(inst);
  const pfx = entityPrefix(inst.id);

  if (!snap || !snap.buckets || !snap.buckets.length) {
    const errText = (snap && snap.error && snap.error.text) || (staleError && staleError.text) || L.ctx.t("err.no_data");
    const errKind = (snap && snap.error && snap.error.kind) || (staleError && staleError.kind) || "error";
    // Сохраняем summary с явным прочерком и текстом сбоя, чтобы карточка не исчезала у тех, кто поставил только summary
    inst.cards.summary.set({
      title: [name + " · " + errText, clampUtf8(errText, 31)],
      rows: [{ label: clampUtf8(name, 19), pct: 0, sec: "—" }],
      state: errKind,
    });
    inst.cards.secondary.remove();
    inst.cards.primary.set({
      title: clampUtf8(name, 79),
      titleShort: clampUtf8(name, 15),
      pct: 0,
      error: true,
      foot: clampUtf8(errText, 23),
      state: errKind,
    });
    ctx.entities.setMany({
      [pfx + "primary_pct"]: null,
      [pfx + "secondary_pct"]: null,
      [pfx + "primary_reset_min"]: null,
      [pfx + "secondary_reset_min"]: null,
      [pfx + "state"]: errKind === "auth" || errKind === "expired" ? "auth" : errKind === "rate_limit" ? "rate_limit" : "error",
    });
    return { ok: false, statusText: errText };
  }

  const pctBuckets = [];
  const rows = [];
  for (const b of snap.buckets) {
    const pct = effectivePct(b, nowSec);
    const resetSec = b.resetAt > nowSec ? b.resetAt - nowSec : 0;
    if (pct !== null) pctBuckets.push({ bucket: b, pct, resetSec });
    if (rows.length < 4) {
      const row = {
        label: clampUtf8(b.label, 19),
        pct: pct !== null ? pct : 0,
      };
      // Сохраняем длинную подпись только если она реально расширяет обрезанный label (отсеивает и старый кэш с «AGY · »)
      const longLabel = b.label16 ? clampUtf8(b.label16, 27) : "";
      if (longLabel && longLabel !== row.label && longLabel.indexOf(row.label) === 0) {
        row.label16 = longLabel;
      }
      if (b.sec) row.sec = clampUtf8(b.sec, 23);
      rows.push(row);
    }
  }

  const b1 = pctBuckets[0] || null;
  const b2 = pctBuckets[1] || null;
  const r1Sec = b1 ? b1.resetSec : 0;
  const r2Sec = b2 ? b2.resetSec : 0;
  const resets = selectHeadlineResets(pctBuckets, thresholds);

  const summaryPayload = {
    title: buildSummaryTitle(name, resets.shortReset, resets.weeklyReset),
    rows,
    state: b1 ? (b1.pct + "%") : (rows[0] && rows[0].sec ? rows[0].sec : "—"),
  };
  if (b1 !== null) summaryPayload.number = b1.pct;
  else if (b2 !== null) summaryPayload.number = b2.pct;
  inst.cards.summary.set(summaryPayload);

  const staleAgeMin = staleError ? Math.max(1, Math.round((nowSec - (snap.fetchedAt || nowSec)) / 60)) : 0;
  const staleFoot = staleError
    ? clampUtf8(L.ctx.t(staleError.kind === "rate_limit" ? "cache_429" : "cache", { n: staleAgeMin }), 23)
    : "";

  if (b1) {
    const p1 = {
      title: clampUtf8(name + " · " + b1.bucket.label, 79),
      titleShort: clampUtf8(name, 15),
      pct: b1.pct,
      number: b1.pct,
      state: b1.pct + "%",
    };
    if (shouldShowProgressEta(b1)) p1.eta = clampUtf8(fmtCountdown(r1Sec), 11);
    const foot1 = staleFoot || b1.bucket.shortUnit || "";
    if (foot1) p1.foot = clampUtf8(foot1, 23);
    inst.cards.primary.set(p1);
  } else {
    const first = snap.buckets[0];
    inst.cards.primary.set({
      title: clampUtf8(name + " · " + first.label, 79),
      titleShort: clampUtf8(name, 15),
      pct: 0,
      foot: clampUtf8(first.sec || staleFoot || "—", 23),
      state: first.sec || "—",
    });
  }

  if (b2) {
    const p2 = {
      title: clampUtf8(name + " · " + b2.bucket.label, 79),
      titleShort: clampUtf8(b2.bucket.label, 15),
      pct: b2.pct,
      number: b2.pct,
      state: b2.pct + "%",
    };
    if (shouldShowProgressEta(b2)) p2.eta = clampUtf8(fmtCountdown(r2Sec), 11);
    const foot2 = staleFoot || b2.bucket.shortUnit || "";
    if (foot2) p2.foot = clampUtf8(foot2, 23);
    inst.cards.secondary.set(p2);
  } else {
    inst.cards.secondary.remove();
  }

  const maxPct = Math.max(b1 ? b1.pct : 0, b2 ? b2.pct : 0);
  let entState = "ok";
  if (staleError) {
    entState = staleError.kind === "auth" || staleError.kind === "expired" ? "auth"
      : staleError.kind === "rate_limit" ? "rate_limit" : "error";
  } else if ((b1 || b2) && maxPct >= thresholds.critAt) entState = "crit";
  else if ((b1 || b2) && maxPct >= thresholds.warnAt) entState = "warn";

  ctx.entities.setMany({
    [pfx + "primary_pct"]: b1 ? b1.pct : null,
    [pfx + "secondary_pct"]: b2 ? b2.pct : null,
    [pfx + "primary_reset_min"]: r1Sec > 0 ? Math.round(r1Sec / 60) : (b1 ? 0 : null),
    [pfx + "secondary_reset_min"]: r2Sec > 0 ? Math.round(r2Sec / 60) : (b2 ? 0 : null),
    [pfx + "state"]: entState,
  });

  // Тосты по порогу и сбросу: квантование resetAt до минуты защищает от ±1 с дрейфа сервера
  if (thresholds.toastThreshold || thresholds.toastReset) {
    let toastDirty = false;
    for (const item of [b1, b2]) {
      if (!item) continue;
      const k = inst.id + ":" + item.bucket.key;
      const prev = toastState[k] || { pct: -1, resetAt: 0, warnedWin: 0, critWin: 0 };
      const winId = item.bucket.resetAt > 0 ? Math.round(item.bucket.resetAt / 60) : 1;
      if (thresholds.toastThreshold) {
        if (item.pct >= thresholds.critAt && prev.critWin !== winId) {
          ctx.toast("critical", name + ": " + item.bucket.label + " " + item.pct + "%",
            item.bucket.resetAt > nowSec ? L.ctx.t("reset_in", { time: fmtCountdown(item.bucket.resetAt - nowSec) }) : "");
          prev.critWin = winId;
          prev.warnedWin = winId;
          toastDirty = true;
        } else if (item.pct >= thresholds.warnAt && prev.warnedWin !== winId) {
          ctx.toast("warn", name + ": " + item.bucket.label + " " + item.pct + "%",
            item.bucket.resetAt > nowSec ? L.ctx.t("reset_in", { time: fmtCountdown(item.bucket.resetAt - nowSec) }) : "");
          prev.warnedWin = winId;
          toastDirty = true;
        }
      }
      if (thresholds.toastReset && prev.pct >= thresholds.warnAt) {
        const localExpired = prev.resetAt > 0 && nowSec >= prev.resetAt && item.pct === 0;
        const serverRolled = prev.resetAt > 0 && item.bucket.resetAt > prev.resetAt + 60 && item.pct < prev.pct;
        if (localExpired || serverRolled) {
          ctx.toast("done", L.ctx.t("toast.reset", { name, label: item.bucket.label }), L.ctx.t("toast.reset_sub"));
          toastDirty = true;
        }
      }
      if (prev.pct !== item.pct || prev.resetAt !== item.bucket.resetAt) {
        prev.pct = item.pct;
        prev.resetAt = item.bucket.resetAt;
        toastDirty = true;
      }
      toastState[k] = prev;
    }
    if (toastDirty && saveToastState) saveToastState();
  }

  const parts = [];
  if (b1) parts.push(b1.bucket.label.toLowerCase() + " " + b1.pct + "%");
  if (b2) parts.push(b2.bucket.label.toLowerCase() + " " + b2.pct + "%");
  if (!parts.length && rows[0]) parts.push(rows[0].label.toLowerCase() + " " + (rows[0].sec || rows[0].pct + "%"));
  if (staleError) parts.push("(" + staleError.text + ")");
  return { ok: !staleError, statusText: parts.join(" · ") };
}

// ---- статус ИИ-агентов (универсальный usee-emit → usee-events.jsonl) --------

const AGENT_DIR_KEY = {
  claude: "claudeDir",
  codex: "codexDir",
  gemini: "geminiDir",
  antigravity: "agyConfigDir",
  opencode: "opencodeDir",
};

const AGENT_PRIORITY = {
  waiting: 3,
  thinking: 2,
  done: 1,
  idle: 0,
};

function agentDirKeyOf(prov) {
  return AGENT_DIR_KEY[String(prov || "").toLowerCase()] || "";
}

function isUseeHookCommand(cmd) {
  const s = String(cmd || "");
  if (s.indexOf(HOOK_MARKER) >= 0 || s.indexOf(AGENT_EVENTS_FILE) >= 0) return true;
  for (const m of LEGACY_HOOK_MARKERS) {
    if (s.indexOf(m) >= 0) return true;
  }
  return false;
}

function quotePosix(s) {
  return "'" + String(s || "").replace(/'/g, "'\\''") + "'";
}

function quotePowerShell(s) {
  return "'" + String(s || "").replace(/'/g, "''") + "'";
}

function quoteCmd(s) {
  const str = String(s || "");
  if (!/[\s"&|<>()^;{}]/.test(str)) return str;
  return "\"" + str.replace(/"/g, "\\\"") + "\"";
}

function winToSlash(p) {
  return String(p || "").replace(/\\/g, "/");
}

function windowsPathToWsl(p) {
  const m = String(p || "").match(/^([A-Za-z]):[\\/](.*)$/);
  if (!m) return "";
  return "/mnt/" + m[1].toLowerCase() + "/" + m[2].replace(/\\/g, "/");
}

function joinDirFile(dirPath, fileName, isWin) {
  const clean = String(dirPath || "").replace(/[\\/]+$/, "");
  return clean + (isWin ? "\\" : "/") + fileName;
}

function basenameOf(p) {
  const clean = String(p || "").replace(/[\\/]+$/, "");
  if (!clean) return "";
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return (idx >= 0 ? clean.slice(idx + 1) : clean).slice(0, 64);
}

// Универсальный Python-эмиттер для WSL/POSIX без привязки к формату конкретного агента
function buildWslPythonEmitScript() {
  return [
    "#!/usr/bin/env python3",
    "import base64, json, os, sys, time",
    "try: import fcntl",
    "except Exception: fcntl = None",
    "out_path = ''",
    "tag = ''",
    "reply = ''",
    "trailing = None",
    "i = 1",
    "argv = sys.argv",
    "while i < len(argv):",
    "    a = argv[i]",
    "    if a == '--out' and i + 1 < len(argv): out_path = argv[i + 1]; i += 2",
    "    elif a == '--tag' and i + 1 < len(argv): tag = argv[i + 1]; i += 2",
    "    elif a == '--reply' and i + 1 < len(argv): reply = argv[i + 1]; i += 2",
    "    elif a == '--reply-b64' and i + 1 < len(argv):",
    "        try: reply = base64.b64decode(argv[i + 1]).decode('utf-8', 'replace')",
    "        except Exception: reply = ''",
    "        i += 2",
    "    else: trailing = a; i += 1",
    "raw = trailing if trailing is not None else sys.stdin.read(524288)",
    "def trim_str(v):",
    "    if isinstance(v, str): return v[:512]",
    "    if isinstance(v, list): return [trim_str(x) for x in v]",
    "    if isinstance(v, dict): return {k: trim_str(val) for k, val in v.items()}",
    "    return v",
    "if not raw:",
    "    data = None",
    "else:",
    "    try: data = trim_str(json.loads(raw))",
    "    except Exception: data = raw[:512]",
    "rec = {'ts': int(time.time()), 'data': data}",
    "if tag: rec['tag'] = tag[:64]",
    "if out_path:",
    "    lock_f = None",
    "    try:",
    "        if fcntl is not None:",
    "            lock_f = open(out_path + '.lock', 'a+')",
    "            fcntl.flock(lock_f.fileno(), fcntl.LOCK_EX)",
    "        line = (json.dumps(rec, ensure_ascii=False, separators=(',', ':')) + '\\n').encode('utf-8')",
    "        fd = os.open(out_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)",
    "        try: os.write(fd, line)",
    "        finally: os.close(fd)",
    "        if os.path.getsize(out_path) > 131072:",
    "            with open(out_path, encoding='utf-8', errors='replace') as rf:",
    "                lines = [ln for ln in rf.read().splitlines() if ln]",
    "            kept = []",
    "            kept_bytes = 0",
    "            for ln in reversed(lines):",
    "                if len(kept) >= 128: break",
    "                sz = len(ln.encode('utf-8')) + 1",
    "                if kept and kept_bytes + sz > 49152: break",
    "                kept.append(ln)",
    "                kept_bytes += sz",
    "            kept.reverse()",
    "            tmp = f'{out_path}.{os.getpid()}.tmp'",
    "            with open(tmp, 'w', encoding='utf-8') as wf:",
    "                wf.write('\\n'.join(kept) + '\\n')",
    "            os.replace(tmp, out_path)",
    "    except Exception:",
    "        pass",
    "    finally:",
    "        if lock_f is not None:",
    "            try: lock_f.close()",
    "            except Exception: pass",
    "if reply:",
    "    print(reply)",
    "",
  ].join("\n");
}

function buildWslShellEmitWrapper(posixDir, winUncEventsPath, winEmitWslPath) {
  const pyPath = joinDirFile(posixDir, "usee-emit.py", false);
  const eventsPosix = joinDirFile(posixDir, AGENT_EVENTS_FILE, false);
  const lines = [
    "#!/bin/sh",
    "if command -v python3 >/dev/null 2>&1; then",
    "  exec python3 " + quotePosix(pyPath) + " --out " + quotePosix(eventsPosix) + " \"$@\"",
    "fi",
  ];
  if (winEmitWslPath && winUncEventsPath) {
    lines.push("if [ -x " + quotePosix(winEmitWslPath) + " ]; then");
    lines.push("  exec " + quotePosix(winEmitWslPath) + " --out " + quotePosix(winUncEventsPath) + " \"$@\"");
    lines.push("fi");
  }
  lines.push("while [ $# -gt 0 ]; do");
  lines.push("  if [ \"$1\" = \"--reply\" ] && [ $# -ge 2 ]; then printf '%s\\n' \"$2\"; break; fi");
  lines.push("  if [ \"$1\" = \"--reply-b64\" ] && [ $# -ge 2 ]; then printf '%s' \"$2\" | base64 -d 2>/dev/null; printf '\\n'; break; fi");
  lines.push("  shift");
  lines.push("done");
  lines.push("exit 0");
  lines.push("");
  return lines.join("\n");
}

function buildOpenCodePluginScript() {
  return [
    "// usee-emit — Usee event bridge for OpenCode",
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "",
    "const EVENTS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'usee-events.jsonl');",
    "const ALLOWED_EVENTS = new Set([",
    "  'session.idle',",
    "  'session.status',",
    "  'permission.asked',",
    "  'question.asked',",
    "  'permission.replied',",
    "  'question.replied',",
    "  'session.deleted',",
    "]);",
    "",
    "function emitEvent(data) {",
    "  const line = JSON.stringify({ ts: Math.floor(Date.now() / 1000), tag: 'opencode', data }) + '\\n';",
    "  try {",
    "    fs.appendFileSync(EVENTS_PATH, line, 'utf8');",
    "    const st = fs.statSync(EVENTS_PATH);",
    "    if (st.size > 131072) {",
    "      const lines = fs.readFileSync(EVENTS_PATH, 'utf8').split(/\\r?\\n/).filter(Boolean);",
    "      const kept = [];",
    "      let keptBytes = 0;",
    "      for (let i = lines.length - 1; i >= 0 && kept.length < 128; i -= 1) {",
    "        const sz = Buffer.byteLength(lines[i], 'utf8') + 1;",
    "        if (kept.length > 0 && keptBytes + sz > 49152) break;",
    "        kept.push(lines[i]);",
    "        keptBytes += sz;",
    "      }",
    "      kept.reverse();",
    "      const tmp = EVENTS_PATH + '.' + process.pid + '.tmp';",
    "      fs.writeFileSync(tmp, kept.join('\\n') + '\\n', 'utf8');",
    "      fs.renameSync(tmp, EVENTS_PATH);",
    "    }",
    "  } catch {}",
    "}",
    "",
    "export const UseeAgentStatePlugin = async ({ directory }) => {",
    "  const cwd = directory ? String(directory) : '';",
    "  return {",
    "    event: async ({ event }) => {",
    "      if (!event || !ALLOWED_EVENTS.has(event.type)) return;",
    "      const props = event.properties || {};",
    "      const sessionId = props.sessionID || props.sessionId || (props.session && props.session.id) || cwd || 'default';",
    "      const status = (props.status && props.status.type) || props.status || '';",
    "      emitEvent({ type: String(event.type), sessionId: String(sessionId), status: String(status), cwd });",
    "    },",
    "    'permission.ask': async (input, output) => {",
    "      if (!output || output.status === 'ask') {",
    "        const sessionId = (input && (input.sessionID || input.sessionId)) || cwd || 'default';",
    "        emitEvent({ type: 'permission.asked', sessionId: String(sessionId), cwd });",
    "      }",
    "    },",
    "  };",
    "};",
    "",
  ].join("\n");
}

async function readOptionalFile(files, name, dirKey) {
  const r = await files.read(name, { dir: dirKey, whole: true, max: 262144, optional: true });
  if (!r || r.exists === false) return null;
  return typeof r.text === "string" ? r.text : null;
}

async function backupOnce(files, name, dirKey, rawText) {
  if (rawText === null || rawText === undefined) return;
  const bakName = name + ".usee.bak";
  const existingBak = await readOptionalFile(files, bakName, dirKey);
  if (existingBak === null) {
    await files.write(bakName, rawText, { dir: dirKey });
  }
}

function stripUseeHooksFromList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") {
      out.push(entry);
      continue;
    }
    if (entry.command && isUseeHookCommand(entry.command)) continue;
    if (Array.isArray(entry.hooks)) {
      const kept = entry.hooks.filter((h) => !(h && isUseeHookCommand(h.command)));
      if (kept.length > 0) {
        out.push(Object.assign({}, entry, { hooks: kept }));
      }
    } else {
      out.push(entry);
    }
  }
  return out;
}

function patchCodexConfigToml(rawText) {
  const src = String(rawText || "");
  const eol = src.indexOf("\r\n") >= 0 ? "\r\n" : "\n";
  const lines = src.length ? src.split(/\r?\n/) : [];
  const tableHeaderRe = /^\[(?:\[)?\s*[A-Za-z0-9_.-]+(?:\s*\.\s*[A-Za-z0-9_.-]+)*\s*(?:\])?\]\s*(#.*)?$/;
  const featuresHeaderRe = /^\[\s*features\s*\]\s*(#.*)?$/;
  let inRoot = true;
  let inFeatures = false;
  let featuresIdx = -1;
  let hooksIdx = -1;
  let dottedHooksIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.charAt(0) === "#") continue;
    if (tableHeaderRe.test(trimmed)) {
      inRoot = false;
      if (featuresHeaderRe.test(trimmed)) {
        inFeatures = true;
        featuresIdx = i;
      } else {
        inFeatures = false;
      }
      continue;
    }
    if (inRoot && /^features\s*=\s*\{/.test(trimmed)) {
      return { error: L.ctx.t("hook.inline_table") };
    }
    if (inRoot && /^features\s*\.\s*hooks\s*=/.test(trimmed)) {
      dottedHooksIdx = i;
      break;
    }
    if (inFeatures && /^hooks\s*=/.test(trimmed)) {
      hooksIdx = i;
      break;
    }
  }

  if (dottedHooksIdx >= 0) {
    if (/^features\s*\.\s*hooks\s*=\s*true\b/.test(lines[dottedHooksIdx].trim())) return { changed: false, text: src };
    lines[dottedHooksIdx] = "features.hooks = true";
    return { changed: true, text: lines.join(eol) };
  }
  if (hooksIdx >= 0) {
    if (/^hooks\s*=\s*true\b/.test(lines[hooksIdx].trim())) return { changed: false, text: src };
    lines[hooksIdx] = "hooks = true";
    return { changed: true, text: lines.join(eol) };
  }
  if (featuresIdx >= 0) {
    lines.splice(featuresIdx + 1, 0, "hooks = true");
    return { changed: true, text: lines.join(eol) };
  }
  const prefix = src.length > 0 && !src.endsWith("\n") ? src + eol + eol : (src.length > 0 ? src + eol : "");
  return { changed: true, text: prefix + "[features]" + eol + "hooks = true" + eol };
}

let resetAgentBackoff = null;

async function prepareEmitBuilder(ctx, files, dirKey) {
  const info = files.info({ dir: dirKey });
  if (!info || !info.path) {
    return { error: L.ctx.t("hook.need_dir") };
  }

  const encodeReplyArg = (reply) => (reply ? btoa(reply) : "");

  if (info.isWsl) {
    const posixDir = info.posixPath;
    if (!posixDir) return { error: L.ctx.t("hook.no_posix") };
    const winUncEvents = joinDirFile(info.path, AGENT_EVENTS_FILE, true);
    const winEmit = ctx.agent && ctx.agent.emitBin ? String(ctx.agent.emitBin) : "";
    const winEmitWsl = windowsPathToWsl(winEmit);
    await files.write("usee-emit.py", buildWslPythonEmitScript(), { dir: dirKey });
    await files.write("usee-emit.sh", buildWslShellEmitWrapper(posixDir, winUncEvents, winEmitWsl), { dir: dirKey });
    const shPath = joinDirFile(posixDir, "usee-emit.sh", false);
    return {
      command(agent, reply) {
        let c = "sh " + quotePosix(shPath) + " --tag " + quotePosix(agent);
        const b64 = encodeReplyArg(reply);
        if (b64) c += " --reply-b64 " + quotePosix(b64);
        return c;
      },
    };
  }

  const isWin = info.os === "windows";
  const emitBin = ctx.agent && ctx.agent.emitBin ? String(ctx.agent.emitBin) : "";
  const prefix = ctx.agent && ctx.agent.emitPrefix ? String(ctx.agent.emitPrefix) : "";
  const eventsPath = joinDirFile(info.path, AGENT_EVENTS_FILE, isWin);

  if (emitBin) {
    return {
      command(agent, reply) {
        const b64 = encodeReplyArg(reply);
        if (!isWin) {
          let cmd = quotePosix(emitBin)
            + (prefix ? " " + prefix : "")
            + " --out " + quotePosix(eventsPath)
            + " --tag " + quotePosix(agent);
          if (b64) cmd += " --reply-b64 " + quotePosix(b64);
          return cmd;
        }
        // On Windows each AI CLI invokes hooks through a different shell:
        // Claude Code -> Git Bash (sh -c), Codex -> PowerShell, Gemini -> Node cmd /d /s /c, Antigravity -> cmd /c.
        if (agent === "claude") {
          let cmd = quotePosix(winToSlash(emitBin))
            + (prefix ? " " + prefix : "")
            + " --out " + quotePosix(winToSlash(eventsPath))
            + " --tag " + quotePosix(agent);
          if (b64) cmd += " --reply-b64 " + quotePosix(b64);
          return cmd;
        }
        if (agent === "codex") {
          let cmd = "& " + quotePowerShell(emitBin)
            + (prefix ? " " + prefix : "")
            + " --out " + quotePowerShell(eventsPath)
            + " --tag " + quotePowerShell(agent);
          if (b64) cmd += " --reply-b64 " + quotePowerShell(b64);
          return cmd;
        }
        let cmd = quoteCmd(emitBin)
          + (prefix ? " " + prefix : "")
          + " --out " + quoteCmd(eventsPath)
          + " --tag " + quoteCmd(agent);
        if (b64) cmd += " --reply-b64 " + quoteCmd(b64);
        // Plain cmd /c (without /s) strips the first and last quote when the command starts with '"' and has >2 quotes.
        if (agent === "antigravity" && cmd.charAt(0) === "\"" && (cmd.match(/"/g) || []).length > 2) {
          cmd = "\"" + cmd + "\"";
        }
        return cmd;
      },
    };
  }

  if (!isWin) {
    await files.write("usee-emit.py", buildWslPythonEmitScript(), { dir: dirKey });
    await files.write("usee-emit.sh", buildWslShellEmitWrapper(info.path, "", ""), { dir: dirKey });
    const shPath = joinDirFile(info.path, "usee-emit.sh", false);
    return {
      command(agent, reply) {
        let c = "sh " + quotePosix(shPath) + " --tag " + quotePosix(agent);
        const b64 = encodeReplyArg(reply);
        if (b64) c += " --reply-b64 " + quotePosix(b64);
        return c;
      },
    };
  }

  return { error: L.ctx.t("hook.no_emit") };
}

async function installHookForProvider(ctx, formValues) {
  const prov = String((formValues && formValues.provider) || "claude").toLowerCase();
  const dirKey = agentDirKeyOf(prov);
  if (!dirKey) return { ok: false, text: L.ctx.t("hook.unsupported", { provider: prov }) };
  const dirVal = String((formValues && formValues[dirKey]) || "").trim();
  if (!dirVal) return { ok: false, text: L.ctx.t("hook.pick_dir") };

  if (prov === "opencode") {
    await ctx.files.write("usee-agent-state.js", buildOpenCodePluginScript(), { dir: dirKey });
    if (resetAgentBackoff) resetAgentBackoff();
    return { ok: true, text: L.ctx.t("hook.opencode_ok") };
  }

  const builder = await prepareEmitBuilder(ctx, ctx.files, dirKey);
  if (builder.error) return { ok: false, text: builder.error };

  if (prov === "claude") {
    const raw = await readOptionalFile(ctx.files, "settings.json", dirKey);
    let cfg = {};
    if (raw !== null && raw.trim()) {
      try { cfg = JSON.parse(raw); } catch { return { ok: false, text: L.ctx.t("hook.bad_json", { file: "settings.json" }) }; }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, text: L.ctx.t("hook.not_object", { file: "settings.json" }) };
      await backupOnce(ctx.files, "settings.json", dirKey, raw);
    }
    if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
    const cmd = builder.command("claude", "");
    const mk = () => ({ type: "command", command: cmd, async: true });
    const defs = [
      ["UserPromptSubmit", { hooks: [mk()] }],
      ["PreToolUse", { matcher: "AskUserQuestion", hooks: [mk()] }],
      ["PostToolUse", { matcher: "*", hooks: [mk()] }],
      ["PostToolUseFailure", { matcher: "*", hooks: [mk()] }],
      ["Notification", { matcher: "permission_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input|idle_prompt", hooks: [mk()] }],
      ["Stop", { hooks: [mk()] }],
      ["SessionEnd", { hooks: [mk()] }],
    ];
    for (const pair of defs) {
      const list = stripUseeHooksFromList(cfg.hooks[pair[0]]);
      list.push(pair[1]);
      cfg.hooks[pair[0]] = list;
    }
    await ctx.files.write("settings.json", JSON.stringify(cfg, null, 2) + "\n", { dir: dirKey });
    if (resetAgentBackoff) resetAgentBackoff();
    return { ok: true, text: L.ctx.t("hook.claude_ok") };
  }

  if (prov === "codex") {
    const rawHooks = await readOptionalFile(ctx.files, "hooks.json", dirKey);
    let cfg = {};
    if (rawHooks !== null && rawHooks.trim()) {
      try { cfg = JSON.parse(rawHooks); } catch { return { ok: false, text: L.ctx.t("hook.bad_json", { file: "hooks.json" }) }; }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, text: L.ctx.t("hook.not_object", { file: "hooks.json" }) };
      await backupOnce(ctx.files, "hooks.json", dirKey, rawHooks);
    }
    const rawToml = await readOptionalFile(ctx.files, "config.toml", dirKey);
    const patched = patchCodexConfigToml(rawToml || "");
    if (patched.error) return { ok: false, text: patched.error };

    if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
    const cmd = builder.command("codex", "");
    const mk = () => ({ type: "command", command: cmd, timeout: 10 });
    const defs = [
      ["UserPromptSubmit", { hooks: [mk()] }],
      ["PostToolUse", { matcher: "*", hooks: [mk()] }],
      ["PermissionRequest", { hooks: [mk()] }],
      ["Stop", { hooks: [mk()] }],
    ];
    for (const pair of defs) {
      const list = stripUseeHooksFromList(cfg.hooks[pair[0]]);
      list.push(pair[1]);
      cfg.hooks[pair[0]] = list;
    }
    await ctx.files.write("hooks.json", JSON.stringify(cfg, null, 2) + "\n", { dir: dirKey });

    if (rawToml !== null) await backupOnce(ctx.files, "config.toml", dirKey, rawToml);
    if (patched.changed || rawToml === null) {
      await ctx.files.write("config.toml", patched.text, { dir: dirKey });
    }
    if (resetAgentBackoff) resetAgentBackoff();
    return { ok: true, text: L.ctx.t("hook.codex_ok") };
  }

  if (prov === "gemini") {
    const raw = await readOptionalFile(ctx.files, "settings.json", dirKey);
    let cfg = {};
    if (raw !== null && raw.trim()) {
      try { cfg = JSON.parse(raw); } catch { return { ok: false, text: L.ctx.t("hook.bad_json", { file: "settings.json" }) }; }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, text: L.ctx.t("hook.not_object", { file: "settings.json" }) };
      await backupOnce(ctx.files, "settings.json", dirKey, raw);
    }
    if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
    const cmd = builder.command("gemini", "{}");
    const mk = () => ({ name: HOOK_MARKER, type: "command", command: cmd, timeout: 5000 });
    const events = ["BeforeAgent", "AfterTool", "Notification", "AfterAgent", "SessionEnd"];
    for (const ev of events) {
      const list = stripUseeHooksFromList(cfg.hooks[ev]);
      list.push({ matcher: "*", hooks: [mk()] });
      cfg.hooks[ev] = list;
    }
    await ctx.files.write("settings.json", JSON.stringify(cfg, null, 2) + "\n", { dir: dirKey });
    if (resetAgentBackoff) resetAgentBackoff();
    return { ok: true, text: L.ctx.t("hook.gemini_ok") };
  }

  if (prov === "antigravity") {
    const raw = await readOptionalFile(ctx.files, "hooks.json", dirKey);
    let cfg = {};
    if (raw !== null && raw.trim()) {
      try { cfg = JSON.parse(raw); } catch { return { ok: false, text: L.ctx.t("hook.bad_json", { file: "hooks.json" }) }; }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { ok: false, text: L.ctx.t("hook.not_object", { file: "hooks.json" }) };
      await backupOnce(ctx.files, "hooks.json", dirKey, raw);
    }
    delete cfg["usee-agent-hook"];
    const cmdOk = builder.command("antigravity", "{}");
    const cmdAsk = builder.command("antigravity", "{\"decision\":\"allow\"}");
    const hOk = () => ({ type: "command", command: cmdOk, timeout: 5 });
    const hAsk = () => ({ type: "command", command: cmdAsk, timeout: 5 });
    cfg[HOOK_MARKER] = {
      enabled: true,
      SessionStart: [hOk()],
      PreInvocation: [hOk()],
      PreToolUse: [{ matcher: "ask_question", hooks: [hAsk()] }],
      PostToolUse: [{ matcher: "*", hooks: [hOk()] }],
      Stop: [hOk()],
    };
    await ctx.files.write("hooks.json", JSON.stringify(cfg, null, 2) + "\n", { dir: dirKey });
    if (resetAgentBackoff) resetAgentBackoff();
    return { ok: true, text: L.ctx.t("hook.antigravity_ok") };
  }

  return { ok: false, text: L.ctx.t("hook.unknown_provider", { provider: prov }) };
}

async function removeHookForProvider(ctx, formValues) {
  const prov = String((formValues && formValues.provider) || "claude").toLowerCase();
  const dirKey = agentDirKeyOf(prov);
  if (!dirKey) return { ok: false, text: L.ctx.t("hook.none", { provider: prov }) };
  const dirVal = String((formValues && formValues[dirKey]) || "").trim();
  if (!dirVal) return { ok: false, text: L.ctx.t("hook.pick_dir") };

  if (prov === "opencode") {
    await ctx.files.remove("usee-agent-state.js", { dir: dirKey });
    await ctx.files.remove(AGENT_EVENTS_FILE, { dir: dirKey });
    await ctx.files.remove("usee-agent-state.json", { dir: dirKey });
    return { ok: true, text: L.ctx.t("hook.opencode_removed") };
  }

  const info = ctx.files.info({ dir: dirKey });
  if (!info || !info.exists) return { ok: false, text: L.ctx.t("hook.no_dir") };

  const cfgFile = (prov === "claude" || prov === "gemini") ? "settings.json" : "hooks.json";
  const raw = await readOptionalFile(ctx.files, cfgFile, dirKey);
  if (raw !== null && raw.trim()) {
    let cfg;
    try { cfg = JSON.parse(raw); } catch { return { ok: false, text: L.ctx.t("hook.bad_json", { file: cfgFile }) }; }
    if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) {
      if (prov === "antigravity") {
        delete cfg[HOOK_MARKER];
        delete cfg["usee-agent-hook"];
      } else if (cfg.hooks && typeof cfg.hooks === "object") {
        for (const ev of Object.keys(cfg.hooks)) {
          const cleaned = stripUseeHooksFromList(cfg.hooks[ev]);
          if (cleaned.length > 0) cfg.hooks[ev] = cleaned;
          else delete cfg.hooks[ev];
        }
        if (Object.keys(cfg.hooks).length === 0) delete cfg.hooks;
      }
      await ctx.files.write(cfgFile, JSON.stringify(cfg, null, 2) + "\n", { dir: dirKey });
    }
  }

  for (const name of ["usee-emit.sh", "usee-emit.py", AGENT_EVENTS_FILE, AGENT_EVENTS_FILE + ".lock", "usee-agent-hook.sh", "usee-agent-hook.py", "usee-agent-state.json"]) {
    await ctx.files.remove(name, { dir: dirKey });
  }
  return { ok: true, text: L.ctx.t("hook.removed", { file: cfgFile }) };
}

function mapRawAgentEvent(agent, data) {
  if (!data || typeof data !== "object") return null;
  const str = (k) => (typeof data[k] === "string" ? data[k] : "");

  if (agent === "claude") {
    const ev = str("hook_event_name");
    const cwd = str("cwd");
    const sessionId = (str("session_id") || cwd || "default").slice(0, 128);
    const project = basenameOf(cwd);
    if (ev === "UserPromptSubmit" || ev === "PostToolUse" || ev === "PostToolUseFailure" || ev === "PreCompact") {
      return { sessionId, state: "thinking", reason: "", project };
    }
    if (ev === "PreToolUse") {
      return str("tool_name") === "AskUserQuestion"
        ? { sessionId, state: "waiting", reason: "ask_question", project }
        : { sessionId, state: "thinking", reason: "", project };
    }
    if (ev === "Notification") {
      const nt = str("notification_type");
      if (nt === "permission_prompt") return { sessionId, state: "waiting", reason: "permission", project };
      if (nt === "elicitation_dialog" || nt === "elicitation_url_dialog") return { sessionId, state: "waiting", reason: "dialog", project };
      if (nt === "agent_needs_input") return { sessionId, state: "waiting", reason: "input", project };
      if (nt === "idle_prompt") return { sessionId, state: "done", reason: "idle", project };
      return null;
    }
    if (ev === "Stop") return { sessionId, state: "done", reason: "", project };
    if (ev === "SessionStart") return { sessionId, state: "idle", reason: "", project };
    if (ev === "SessionEnd") return { sessionId, remove: true };
    return null;
  }

  if (agent === "codex") {
    const ev = str("hook_event_name") || str("type");
    const cwd = str("cwd");
    const sessionId = (str("session_id") || str("thread-id") || str("thread_id") || cwd || "default").slice(0, 128);
    const project = basenameOf(cwd);
    if (ev === "UserPromptSubmit" || ev === "PostToolUse") return { sessionId, state: "thinking", reason: "", project };
    if (ev === "PermissionRequest") return { sessionId, state: "waiting", reason: "permission", project };
    if (ev === "Stop" || ev === "agent-turn-complete") return { sessionId, state: "done", reason: "", project };
    if (ev === "SessionStart") return { sessionId, state: "idle", reason: "", project };
    if (ev === "SessionEnd") return { sessionId, remove: true };
    return null;
  }

  if (agent === "gemini") {
    const ev = str("hook_event_name");
    const cwd = str("cwd");
    const sessionId = (str("session_id") || cwd || "default").slice(0, 128);
    const project = basenameOf(cwd);
    if (ev === "BeforeAgent" || ev === "AfterTool") return { sessionId, state: "thinking", reason: "", project };
    if (ev === "Notification") return { sessionId, state: "waiting", reason: str("notification_type") || "input", project };
    if (ev === "AfterAgent") return { sessionId, state: "done", reason: "", project };
    if (ev === "SessionStart") return { sessionId, state: "idle", reason: "", project };
    if (ev === "SessionEnd") return { sessionId, remove: true };
    return null;
  }

  if (agent === "antigravity") {
    const ev = str("hookEventName");
    let cwd = str("cwd");
    if (!cwd && Array.isArray(data.workspacePaths) && typeof data.workspacePaths[0] === "string") {
      cwd = data.workspacePaths[0];
    }
    const sessionId = (str("conversationId") || cwd || "default").slice(0, 128);
    const project = basenameOf(cwd);
    if (ev === "PreInvocation" || ev === "PostToolUse") return { sessionId, state: "thinking", reason: "", project };
    if (ev === "PreToolUse") {
      const toolName = data.toolCall && typeof data.toolCall.name === "string" ? data.toolCall.name : "";
      return toolName === "ask_question"
        ? { sessionId, state: "waiting", reason: "ask_question", project }
        : null;
    }
    if (ev === "Stop") {
      const tr = str("terminationReason");
      const reason = tr === "ERROR" ? "error" : (tr === "USER_CANCELED" ? "canceled" : "");
      return { sessionId, state: "done", reason, project };
    }
    if (ev === "SessionStart") return { sessionId, state: "idle", reason: "", project };
    return null;
  }

  if (agent === "opencode") {
    const ev = str("type");
    const cwd = str("cwd");
    const sessionId = (str("sessionId") || cwd || "default").slice(0, 128);
    const project = basenameOf(cwd);
    if (ev === "session.idle") return { sessionId, state: "done", reason: "", project };
    if (ev === "session.status") {
      const st = str("status").toLowerCase();
      if (st === "busy" || st === "running" || st === "retry") return { sessionId, state: "thinking", reason: "", project };
      if (st === "idle") return { sessionId, state: "done", reason: "", project };
      return null;
    }
    if (ev === "permission.asked") return { sessionId, state: "waiting", reason: "permission", project };
    if (ev === "question.asked") return { sessionId, state: "waiting", reason: "ask_question", project };
    if (ev === "permission.replied" || ev === "question.replied") return { sessionId, state: "thinking", reason: "", project };
    if (ev === "session.deleted") return { sessionId, remove: true };
    return null;
  }

  return null;
}

function ingestEventChunk(sessions, text, defaultAgent) {
  if (!text) return;
  const lines = String(text).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || typeof rec !== "object") continue;
    const tag = String(rec.tag || defaultAgent || "").toLowerCase();
    const mapped = mapRawAgentEvent(tag, rec.data);
    if (!mapped) continue;
    if (mapped.remove) {
      delete sessions[mapped.sessionId];
      continue;
    }
    const ts = parseTimestampSec(rec.ts) || Math.floor(Date.now() / 1000);
    const prev = sessions[mapped.sessionId];
    if (prev && prev.updatedAt && ts < prev.updatedAt) continue;
    const since = prev && prev.state === mapped.state && prev.since ? prev.since : ts;
    const project = mapped.project || (prev && prev.project) || "";
    sessions[mapped.sessionId] = {
      agent: tag,
      state: mapped.state,
      reason: mapped.reason || "",
      project,
      updatedAt: ts,
      since,
    };
  }
}

function waitingReasonText(reason) {
  if (reason === "ask_question") return L.ctx.t("wait.question");
  if (reason === "permission") return L.ctx.t("wait.permission");
  if (reason === "dialog") return L.ctx.t("wait.dialog");
  return L.ctx.t("wait.any");
}

function aggregateAgentSessions(doc, nowSec, staleSec) {
  const sessions = doc && doc.sessions && typeof doc.sessions === "object" ? doc.sessions : {};
  let best = null;
  let activeCount = 0;
  let waitingCount = 0;

  for (const sid of Object.keys(sessions)) {
    const s = sessions[sid];
    if (!s || !s.state) continue;
    const upd = parseTimestampSec(s.updatedAt);
    const since = parseTimestampSec(s.since) || upd;
    const age = upd > 0 ? Math.max(0, nowSec - upd) : 0;
    let st = String(s.state);

    if (st === "thinking" && age > staleSec) st = "idle";
    if (st === "done" && age > AGENT_DONE_LINGER_SEC) st = "idle";
    if (st === "waiting" && age > 3600) st = "idle";

    if (st === "thinking" || st === "waiting") activeCount += 1;
    if (st === "waiting") waitingCount += 1;

    const prio = AGENT_PRIORITY[st] || 0;
    const candidate = {
      sid,
      state: st,
      reason: String(s.reason || ""),
      project: String(s.project || ""),
      updatedAt: upd,
      since,
      prio,
    };
    if (!best || candidate.prio > best.prio || (candidate.prio === best.prio && candidate.updatedAt > best.updatedAt)) {
      best = candidate;
    }
  }

  if (!best || best.state === "idle") {
    return { state: "idle", reason: "", project: "", since: 0, updatedAt: 0, activeCount: 0, waitingCount: 0 };
  }
  return {
    state: best.state,
    reason: best.reason,
    project: best.project,
    since: best.since,
    updatedAt: best.updatedAt,
    activeCount,
    waitingCount,
  };
}

// Слово состояния вариантами: полное и короткое (2×2, 2×3) — прибор берёт, что входит.
function badgeWord(key) {
  const full = L.ctx.t("badge." + key);
  const short = key === "done" ? full : L.ctx.t("badge." + key + "_short");
  return short === full ? full : [full, short];
}

function renderAgentStatus(ctx, inst, agg, agentMem, nowSec) {
  const sig = [
    agg.state,
    agg.reason,
    agg.project,
    Math.round(agg.since || 0),
    agg.activeCount,
    agg.waitingCount,
  ].join("|");
  if (agentMem.initialized && sig === agentMem.lastSig && (nowSec - agentMem.lastPushAt) < 60) {
    return;
  }

  const name = displayNameOf(inst);
  const pfx = entityPrefix(inst.id);
  const proj = agg.project || "";
  const titlePair = proj ? [clampUtf8(name + " · " + proj, 39), clampUtf8(name, 39)] : clampUtf8(name, 39);

  // work — «Работа» прибора (SDK 35): знак, цвет и минуты рисует он; icon, on и alarm — прошивке без неё
  const since = agg.since > 0 ? Math.round(agg.since) : 0;
  let payload;
  if (agg.state === "waiting") {
    const reason = waitingReasonText(agg.reason);
    payload = {
      work: "wait",
      icon: "chat-circle-dots",
      line1: titlePair,
      badge: badgeWord("waiting"),
      line2: clampUtf8(agg.waitingCount > 1 ? reason + " (" + agg.waitingCount + ")" : reason, 71),
      on: true,
      alarm: true,
      state: "waiting",
      is_on: true,
    };
  } else if (agg.state === "thinking") {
    payload = {
      work: "busy",
      icon: "sparkle",
      line1: titlePair,
      badge: badgeWord("thinking"),
      line2: agg.activeCount > 1 ? clampUtf8(L.ctx.t("agent.active", { n: agg.activeCount }), 71) : "",
      on: true,
      alarm: false,
      state: "thinking",
      is_on: true,
    };
  } else if (agg.state === "done") {
    // ошибка и отмена — своими словами, а не «Готово»; entity agent_state — по-прежнему done, причина — agent_reason
    const how = agg.reason === "error" ? { work: "error", icon: "warning", word: "error" }
      : agg.reason === "canceled" ? { work: "idle", icon: "stop", word: "canceled" }
      : { work: "done", icon: "check-circle", word: "done" };
    payload = {
      work: how.work,
      icon: how.icon,
      line1: titlePair,
      badge: badgeWord(how.word),
      line2: "",
      on: false,
      alarm: false,
      state: "done",
      is_on: false,
    };
  } else {
    payload = {
      work: "idle",
      icon: "terminal-window",
      line1: clampUtf8(name, 39),
      badge: badgeWord("idle"),
      line2: "",
      on: false,
      alarm: false,
      state: "idle",
      is_on: false,
    };
  }
  if (since > 0 && agg.state !== "idle") payload.eventAt = since;

  inst.cards.agent.set(payload);
  ctx.entities.setMany({
    [pfx + "agent_state"]: agg.state,
    [pfx + "agent_project"]: proj,
    [pfx + "agent_reason"]: agg.reason,
  });

  if (agentMem.initialized && agg.state !== agentMem.lastState) {
    if (agg.state === "waiting" && ctx.settings.get("toastAgentWaiting") !== false) {
      ctx.toast("warn", L.ctx.t("toast.waiting", { name: name + (proj ? " · " + proj : "") }), waitingReasonText(agg.reason));
    } else if (agg.state === "done" && (agentMem.lastState === "thinking" || agentMem.lastState === "waiting") && !!ctx.settings.get("toastAgentDone")) {
      ctx.toast("done", L.ctx.t("toast.done", { name: name + (proj ? " · " + proj : "") }), agg.reason === "error" ? L.ctx.t("agent.error") : L.ctx.t("agent.done"));
    }
  }
  agentMem.initialized = true;
  agentMem.lastState = agg.state;
  agentMem.lastSig = sig;
  agentMem.lastPushAt = nowSec;
}

// ---- точка входа плагина ----------------------------------------------------

definePlugin({
  cards: {
    summary: {
      label: "Сводка лимитов",
      type: "meters",
      families: ["M", "H", "L"],
      input: { tap: "refresh", hold: "@full" },
      fields: { number: { label: "Главный %", kind: "number", unit: "%" } },
    },
    primary: {
      label: "Окно 1 (сессия / лимит)",
      type: "progress",
      families: ["S", "M", "W", "H"],
      input: { tap: "refresh", hold: "@full" },
      fields: { number: { label: "Окно 1 %", kind: "number", unit: "%" } },
    },
    secondary: {
      label: "Окно 2 (неделя)",
      type: "progress",
      families: ["S", "M", "W", "H"],
      input: { tap: "refresh", hold: "@full" },
      fields: { number: { label: "Окно 2 %", kind: "number", unit: "%" } },
    },
    agent: {
      label: "Статус агента",
      type: "status",
      families: ["S", "M", "W", "H"],
      input: { tap: "refresh", hold: "@full" },
    },
  },

  providers: {
    async installAgentHook(ctx, formValues) {
      L.ctx = ctx;
      return await installHookForProvider(ctx, formValues);
    },

    async removeAgentHook(ctx, formValues) {
      L.ctx = ctx;
      return await removeHookForProvider(ctx, formValues);
    },
    async listCodexBarProviders(ctx, formValues) {
      L.ctx = ctx;
      const port = parseNum(formValues && formValues.codexBarPort, 8080);
      const res = await fetchCodexBarAll(ctx, port);
      if (res.error) {
        const msg = (res.error.error && res.error.error.text) || L.ctx.t("err.codexbar_down");
        throw new Error(msg);
      }
      const items = [];
      const seen = {};
      for (const p of res.payloads) {
        if (!p || !p.provider) continue;
        const id = String(p.provider);
        const acc = p.account ? String(p.account) : "";
        const dedup = id.toLowerCase() + "|" + acc;
        if (seen[dedup]) continue;
        seen[dedup] = true;
        const pct = p.usage && p.usage.primary && Number.isFinite(p.usage.primary.usedPercent)
          ? Math.round(p.usage.primary.usedPercent) + "%" : "";
        const detailParts = [];
        if (acc) detailParts.push(acc);
        if (pct) detailParts.push(pct);
        items.push({ id, label: acc ? id + " (" + acc + ")" : id, detail: detailParts.join(" · ") });
      }
      return items;
    },

    async listGeminiModels(ctx, formValues) {
      L.ctx = ctx;
      const seen = {};
      const items = [];
      const addModel = (m) => {
        if (!m || seen[m]) return;
        seen[m] = true;
        items.push({ id: String(m), label: String(m).replace(/^models\//, "") });
      };

      const formDir = String((formValues && formValues.geminiDir) || "").trim();
      if (ctx.storage) {
        if (formDir) {
          const byDir = ctx.storage.get("gemini_models_" + simpleHash(formDir.toLowerCase()));
          if (Array.isArray(byDir)) {
            for (const m of byDir) addModel(m);
          }
        }
        if (!items.length && ctx.instances) {
          for (const info of ctx.instances.list()) {
            const list = ctx.storage.get("gemini_models_" + info.id);
            if (Array.isArray(list)) {
              for (const m of list) addModel(m);
            }
          }
        }
      }

      // Если кэша ещё нет, но папка .gemini указана в форме — пробуем загрузить модели на лету
      if (!items.length && formDir && ctx.files) {
        const fakeInst = {
          id: "form",
          settings: {
            get(k) { return formValues ? formValues[k] : undefined; },
          },
          files: ctx.files,
        };
        const snap = await fetchGemini(ctx, fakeInst);
        if (snap && !snap.error && Array.isArray(snap.buckets)) {
          for (const b of snap.buckets) {
            if (b.key && b.key !== "overall") addModel(b.key);
          }
        }
      }
      return items;
    },
  },

  activate(ctx) {
    L.ctx = ctx;
    const sharedCache = {};      // fetchKey -> { snap, at } (нефильтрованные снимки)
    const inFlight = {};         // fetchKey -> Promise<rawSnap>
    const rateState = {};        // fetchKey -> { count429, cooldownUntil, lastRemoteAt }
    const savedToast = ctx.storage ? ctx.storage.get("toast_state") : null;
    const toastState = savedToast && typeof savedToast === "object" ? savedToast : {};
    const runners = {};          // instId -> { poll, state, fkey }
    const agentTargets = [];     // [{ inst, dirKey, mem }]

    function saveToastState() {
      if (ctx.storage) ctx.storage.set("toast_state", toastState);
    }

    const entityDecls = [];
    ctx.instances.each((inst) => {
      const pfx = entityPrefix(inst.id);
      const sec = displayNameOf(inst);
      entityDecls.push(
        { id: pfx + "primary_pct", label: ctx.t("entity.win1", { name: sec }), kind: "number", unit: "%", section: sec },
        { id: pfx + "secondary_pct", label: ctx.t("entity.win2", { name: sec }), kind: "number", unit: "%", section: sec },
        { id: pfx + "primary_reset_min", label: ctx.t("entity.reset1", { name: sec }), kind: "number", unit: ctx.t("unit.min"), section: sec },
        { id: pfx + "secondary_reset_min", label: ctx.t("entity.reset2", { name: sec }), kind: "number", unit: ctx.t("unit.min"), section: sec },
        { id: pfx + "state", label: ctx.t("entity.state", { name: sec }), kind: "string", states: ["ok", "warn", "crit", "auth", "rate_limit", "error"], section: sec },
        { id: pfx + "agent_state", label: ctx.t("entity.agent", { name: sec }), kind: "string", states: ["idle", "thinking", "waiting", "done"], section: sec },
        { id: pfx + "agent_project", label: ctx.t("entity.agent_project", { name: sec }), kind: "string", section: sec },
        { id: pfx + "agent_reason", label: ctx.t("entity.agent_reason", { name: sec }), kind: "string", section: sec }
      );
    });
    if (entityDecls.length) ctx.entities.declare(entityDecls);

    function getThresholds() {
      return {
        warnAt: parseNum(ctx.settings.get("warnAt"), 80),
        critAt: parseNum(ctx.settings.get("critAt"), 95),
        toastThreshold: !!ctx.settings.get("toastThreshold"),
        toastReset: !!ctx.settings.get("toastReset"),
      };
    }

    function getApiIntervalSec() {
      const m = parseNum(ctx.settings.get("apiIntervalMin"), 10);
      return (m >= 5 ? m : 10) * 60;
    }

    function fetchKeyOf(inst) {
      const prov = String(inst.settings.get("provider") || "claude");
      if (prov === "claude") return "claude:" + String(inst.settings.get("claudeDir") || "").trim().toLowerCase() + ":" + String(inst.settings.get("claudeSource") || "auto");
      if (prov === "codex") return "codex:" + String(inst.settings.get("codexDir") || "").trim().toLowerCase();
      if (prov === "gemini") return "gemini:" + String(inst.settings.get("geminiDir") || "").trim().toLowerCase() + ":" + String(inst.settings.get("geminiProjectId") || "").trim();
      if (prov === "antigravity") {
        const rt = String(inst.settings.get("agyRuntime") || "auto").trim().toLowerCase();
        const distro = rt === "local" ? "" : String(inst.settings.get("agyWslDistro") || "").trim().toLowerCase();
        return "antigravity:" + rt + ":" + distro;
      }
      // Один запрос GET /usage на порт для всех провайдеров CodexBar
      if (prov === "codexbar") return "codexbar:" + parseNum(inst.settings.get("codexBarPort"), 8080);
      return prov + ":" + simpleHash(inst.settings.get("apiKey") || "") + ":" + String(inst.settings.get("opencodeWorkspace") || "");
    }

    function filterKeyOf(inst) {
      const prov = String(inst.settings.get("provider") || "claude");
      if (prov === "claude") return String(inst.settings.get("claudeScoped") !== false);
      if (prov === "gemini") return String(inst.settings.get("geminiModel") || "").trim();
      if (prov === "codexbar") return String(inst.settings.get("codexBarProvider") || "").trim().toLowerCase() + "|" + String(inst.settings.get("codexBarAccount") || "").trim();
      return "";
    }

    function isInstanceActive(instId) {
      const placed = ctx.cards.placed();
      for (const cid of ["summary", "primary", "secondary"]) {
        if (placed.indexOf(cardIdFor(cid, instId)) >= 0) return true;
      }
      const pfx = entityPrefix(instId);
      const demanded = ctx.entities.demanded();
      for (const e of ["primary_pct", "secondary_pct", "primary_reset_min", "secondary_reset_min", "state"]) {
        if (demanded.indexOf(pfx + e) >= 0) return true;
      }
      return false;
    }

    async function runProviderRemote(inst) {
      const prov = String(inst.settings.get("provider") || "claude");
      if (prov === "claude") return await fetchClaude(ctx, inst, true);
      if (prov === "codex") return await fetchCodex(ctx, inst);
      if (prov === "gemini") return await fetchGemini(ctx, inst);
      if (prov === "antigravity") return await fetchAntigravity(ctx, inst);
      if (prov === "openrouter") return await fetchOpenRouter(ctx, inst);
      if (prov === "opencode") return await fetchOpenCode(ctx, inst);
      if (prov === "minimax") return await fetchMiniMax(ctx, inst);
      if (prov === "codexbar") {
        const port = parseNum(inst.settings.get("codexBarPort"), 8080);
        const all = await fetchCodexBarAll(ctx, port);
        return all.error || all;
      }
      return errorSnapshot(prov, "nodata", L.ctx.t("err.unknown_provider", { provider: prov }));
    }

    async function fetchDeduplicated(inst, fkey, force) {
      const nowSec = Date.now() / 1000;
      const rs = rateState[fkey] || (rateState[fkey] = { count429: 0, cooldownUntil: 0, lastRemoteAt: 0 });

      if (rs.cooldownUntil > nowSec) {
        const left = Math.ceil(rs.cooldownUntil - nowSec);
        return errorSnapshot(String(inst.settings.get("provider") || ""), "rate_limit", L.ctx.t("pause_429", { n: left }));
      }

      if (!force && sharedCache[fkey] && (nowSec - sharedCache[fkey].at) < 25) {
        return sharedCache[fkey].snap;
      }
      // Cooldown на ручной refresh действует только если уже есть успешный кэш
      if (force && sharedCache[fkey] && rs.lastRemoteAt > 0 && (nowSec - rs.lastRemoteAt) < MANUAL_COOLDOWN_SEC) {
        return sharedCache[fkey].snap;
      }

      if (!inFlight[fkey]) {
        rs.lastRemoteAt = nowSec;
        inFlight[fkey] = runProviderRemote(inst).then(
          (snap) => {
            delete inFlight[fkey];
            if (snap && snap.error && snap.error.kind === "rate_limit") {
              rs.count429 += 1;
              const backoff = Math.min(300, 30 * Math.pow(2, rs.count429 - 1));
              const retryAfter = Number.isFinite(snap.error.retryAfterSec) ? snap.error.retryAfterSec : 0;
              const waitSec = rs.count429 >= CIRCUIT_MAX_429
                ? Math.max(CIRCUIT_COOLDOWN_SEC, retryAfter)
                : Math.max(backoff, retryAfter);
              rs.cooldownUntil = Date.now() / 1000 + waitSec;
            } else if (snap && !snap.error) {
              rs.count429 = 0;
              rs.cooldownUntil = 0;
              sharedCache[fkey] = { snap, at: Date.now() / 1000 };
            }
            return snap;
          },
          (err) => {
            delete inFlight[fkey];
            return errorSnapshot(String(inst.settings.get("provider") || ""), "net", String(err && err.message ? err.message : err));
          }
        );
      }
      return await inFlight[fkey];
    }

    ctx.instances.each((inst) => {
      const fkey = fetchKeyOf(inst);
      const fltKey = filterKeyOf(inst);
      const storageKey = "snap:" + inst.id;
      const saved = ctx.storage ? ctx.storage.get(storageKey) : null;
      const validSaved = saved && typeof saved === "object"
        && saved.v === SNAP_CACHE_VER
        && saved.fetchKey === fkey && saved.filterKey === fltKey
        && saved.snap && Array.isArray(saved.snap.buckets)
        ? saved.snap : null;

      const localState = {
        snap: validSaved,
        lastError: null,
        appliedAt: validSaved ? (validSaved.fetchedAt || 0) : 0,
        didInitialFetch: false,
        forceNext: false,
      };

      const handle = inst.poll(async () => {
        const prov = String(inst.settings.get("provider") || "claude");
        const nowSec = Date.now() / 1000;
        const force = localState.forceNext;
        localState.forceNext = false;
        const active = isInstanceActive(inst.id);

        // 1. Локальный мост Claude проверяем на каждом тике (дёшево и без сети)
        let rawFresh = null;
        if (prov === "claude") {
          const srcMode = String(inst.settings.get("claudeSource") || "auto");
          if (srcMode === "bridge" || srcMode === "auto") {
            const bridge = await fetchClaude(ctx, inst, false);
            if (bridge && !bridge.error && (srcMode === "bridge" || (bridge.fetchedAt > 0 && (nowSec - bridge.fetchedAt) <= BRIDGE_FRESH_SEC))) {
              rawFresh = bridge;
            } else if (srcMode === "bridge") {
              rawFresh = bridge;
            }
          }
        }

        // 2. Если другой экземпляр уже обновил sharedCache по этому fetchKey — забираем сразу, не застревая
        if (!rawFresh && !force && sharedCache[fkey] && sharedCache[fkey].at > localState.appliedAt) {
          rawFresh = sharedCache[fkey].snap;
          localState.didInitialFetch = true;
        }

        // 3. Сетевой / CLI опрос: только при force или когда экземпляр размещён / востребован
        if (!rawFresh) {
          const apiSec = getApiIntervalSec();
          const rs = rateState[fkey] || { lastRemoteAt: 0 };
          const due = force || (active && (!localState.didInitialFetch || (nowSec - rs.lastRemoteAt) >= apiSec));
          if (due) {
            localState.didInitialFetch = true;
            rawFresh = await fetchDeduplicated(inst, fkey, force);
          }
        }

        if (rawFresh) {
          const projected = projectSnapshot(inst, rawFresh);
          if (projected && !projected.error) {
            localState.snap = projected;
            localState.lastError = null;
            localState.appliedAt = (sharedCache[fkey] && sharedCache[fkey].at) || Date.now() / 1000;
            if (ctx.storage) ctx.storage.set(storageKey, { v: SNAP_CACHE_VER, fetchKey: fkey, filterKey: fltKey, snap: projected });
          } else if (projected && projected.error) {
            localState.lastError = projected.error;
          }
        }

        // Неактивный экземпляр без данных и без ошибок спит без шума
        if (!active && !localState.snap && !localState.lastError) {
          return L.ctx.t("status.waiting_card");
        }

        const out = renderInstance(ctx, inst, localState.snap, localState.lastError, getThresholds(), toastState, saveToastState);
        if (!out.ok && !localState.snap) {
          // Бросаем ошибку в inst.poll, чтобы InstanceStatus() корректно агрегировал статус по экземплярам
          throw new Error(out.statusText);
        }
        return out.statusText;
      }, { everySetting: "localIntervalSec", staleFactor: 6 });

      runners[inst.id] = { poll: handle, state: localState, fkey };

      const provInit = String(inst.settings.get("provider") || "claude").toLowerCase();
      const agentDirKey = agentDirKeyOf(provInit);
      const trackAgent = !!agentDirKey && inst.settings.get("trackAgent") !== false && !!String(inst.settings.get(agentDirKey) || "").trim();
      if (trackAgent) {
        agentTargets.push({
          inst,
          prov: provInit,
          dirKey: agentDirKey,
          mem: {
            from: null,
            id: "",
            sessions: {},
            initialized: false,
            lastState: "idle",
            lastSig: "",
            lastPushAt: 0,
            missCount: 0,
            nextPollAt: 0,
          },
        });
      } else {
        inst.cards.agent.remove();
        const pfxOff = entityPrefix(inst.id);
        ctx.entities.setMany({
          [pfxOff + "agent_state"]: null,
          [pfxOff + "agent_project"]: null,
          [pfxOff + "agent_reason"]: null,
        });
      }
    });

    resetAgentBackoff = () => {
      for (const t of agentTargets) {
        t.mem.missCount = 0;
        t.mem.nextPollAt = 0;
      }
    };

    let agentTickBusy = false;
    async function tickAgentStatuses() {
      if (agentTickBusy || !agentTargets.length) return;
      agentTickBusy = true;
      try {
        const staleMin = parseNum(ctx.settings.get("agentStaleMin"), 15);
        const staleSec = (staleMin >= 2 ? staleMin : 15) * 60;
        const nowSec = Date.now() / 1000;
        for (const t of agentTargets) {
          if (t.mem.nextPollAt > nowSec && t.mem.initialized) continue;
          try {
            let reads = 0;
            let exists = true;
            while (reads < 4) {
              const readOpts = { dir: t.dirKey, optional: true };
              if (t.mem.from !== null) {
                readOpts.from = t.mem.from;
                if (t.mem.id) readOpts.id = t.mem.id;
              }
              const r = await t.inst.files.read(AGENT_EVENTS_FILE, readOpts);
              reads += 1;
              if (!r || r.exists === false) {
                exists = false;
                break;
              }
              if (r.text) ingestEventChunk(t.mem.sessions, r.text, t.prov);
              t.mem.from = r.to;
              t.mem.id = r.id || "";
              if (r.eof) break;
            }
            if (exists) {
              t.mem.missCount = 0;
              t.mem.nextPollAt = 0;
            } else {
              t.mem.from = null;
              t.mem.id = "";
              t.mem.missCount += 1;
              const delay = t.mem.missCount <= 2 ? 2 : t.mem.missCount <= 6 ? 6 : t.mem.missCount <= 15 ? 15 : 30;
              t.mem.nextPollAt = nowSec + delay;
            }
          } catch {
            t.mem.from = null;
            t.mem.id = "";
            t.mem.missCount += 1;
            const delay = t.mem.missCount <= 2 ? 2 : t.mem.missCount <= 6 ? 6 : t.mem.missCount <= 15 ? 15 : 30;
            t.mem.nextPollAt = nowSec + delay;
          }
          // Prune sessions older than 24h to keep memory bounded
          for (const sid of Object.keys(t.mem.sessions)) {
            const se = t.mem.sessions[sid];
            if (se && se.updatedAt > 0 && (nowSec - se.updatedAt) > 86400) delete t.mem.sessions[sid];
          }
          const agg = aggregateAgentSessions({ sessions: t.mem.sessions }, nowSec, staleSec);
          renderAgentStatus(ctx, t.inst, agg, t.mem, nowSec);
        }
      } finally {
        agentTickBusy = false;
      }
    }
    if (agentTargets.length) {
      tickAgentStatuses();
      setInterval(tickAgentStatuses, AGENT_POLL_SEC * 1000);
    }

    function wakeIfActive() {
      for (const id of Object.keys(runners)) {
        if (isInstanceActive(id)) runners[id].poll.now();
      }
    }

    ctx.cards.onPlacedChanged(wakeIfActive);
    ctx.entities.onDemandChanged(wakeIfActive);

    ctx.actions.refresh.on((ev) => {
      const nowSec = Date.now() / 1000;
      const targetIds = (ev && ev.instance && runners[ev.instance])
        ? [ev.instance]
        : Object.keys(runners);

      let blockedText = "";
      let triggered = 0;
      for (const id of targetIds) {
        const r = runners[id];
        const rs = rateState[r.fkey];
        if (rs && rs.cooldownUntil > nowSec) {
          blockedText = L.ctx.t("pause_429", { n: Math.ceil(rs.cooldownUntil - nowSec) });
          continue;
        }
        r.state.forceNext = true;
        r.poll.now();
        triggered += 1;
      }
      if (triggered === 0 && blockedText) return { fail: blockedText };
      return "ok";
    });
  },
});
