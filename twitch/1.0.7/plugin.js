// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />
// Мониторинг стримов Twitch для Usee (SDK 28). «Сводка» — «Значение»: зрители крупно, «в эфире», изменение за час,
// линия зрителей за час.
// Карточки: статус эфира (status), динамика зрителей (spark), сводка (message).

const GQL_ENDPOINT = "https://gql.twitch.tv/gql";
const GQL_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const GQL_HEADERS = {
  "Client-Id": GQL_CLIENT_ID,
  "Content-Type": "application/json",
};

const POPULAR_STREAMERS = [
  { id: "shroud", name: "shroud" },
  { id: "tarik", name: "tarik" },
  { id: "xqcow", name: "xQc" },
  { id: "ibai", name: "ibai" },
  { id: "zxcursed", name: "zxcursed" },
  { id: "bratishkinoff", name: "bratishkinoff" },
  { id: "silvername", name: "SilverName" },
  { id: "stray228", name: "Stray228" },
  { id: "nix", name: "Nix" },
  { id: "evelone192", name: "Evelone192" },
  { id: "dota2ti", name: "dota2ti" },
  { id: "esl_csgo", name: "ESLCS" },
];

function cleanChannel(raw) {
  if (!raw) return "";
  let s = String(raw).trim();
  s = s.replace(/^(https?:\/\/)?([a-z0-9_]+\.)?twitch\.tv\//i, "");
  s = s.replace(/^@/, "");
  s = s.split("/")[0].split("?")[0].trim().toLowerCase();
  return s;
}

function formatViewers(n) {
  if (typeof n !== "number" || isNaN(n) || n <= 0) return "0";
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 10000) return Math.round(n / 1000) + "k";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(Math.round(n));
}

// Зрители для «Значения»: тысячи по правилу языка прибора («14 532», «14,532»; SDK 31 — ctx.fmt)
function groupDigits(ctx, n) {
  return ctx.fmt.number(Math.round(n), 0);
}

// Время в эфире часами и минутами («2:15») — длительность, не время суток: ctx.fmt.time здесь не к месту
function uptimeClock(u) {
  return `${u.hours}:${u.mins < 10 ? "0" : ""}${u.mins}`;
}

// Изменение зрителей от самой ранней точки окна (до часа): «▲ 8 % за час» / «+8 %»; окно короче 5 минут или нет
// изменения — нет
function viewersDelta(ctx, points, now, viewers) {
  if (points.length < 2) return null;
  const first = points[0];
  const ageMin = Math.round((now - first.t) / 60000);
  if (ageMin < 5 || first.v <= 0) return null;
  const pct = Math.round(((viewers - first.v) / first.v) * 100);
  if (pct === 0) return null;
  const n = Math.abs(pct);
  const period = ageMin >= 55 ? ctx.t("delta.hour") : ctx.t("delta.min", { n: ageMin });
  return {
    variants: [`${pct > 0 ? "▲" : "▼"} ${n}\u00a0% ${period}`, `${pct > 0 ? "+" : "\u2212"}${n}\u00a0%`],
    mood: pct > 0 ? "good" : "bad",
  };
}

function calcUptime(createdAt) {
  if (!createdAt) return { hours: 0, mins: 0, sec: 0, text: "" };
  const startMs = Date.parse(createdAt);
  if (isNaN(startMs)) return { hours: 0, mins: 0, sec: 0, text: "" };
  const sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  return { hours, mins, sec, text: uptimeClock({ hours, mins }) };
}

const g_encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
function utf8Bytes(str) {
  if (!str) return 0;
  if (g_encoder) return g_encoder.encode(str).length;
  return encodeURIComponent(str).replace(/%[A-F\d]{2}/g, "U").length;
}

function truncateUtf8(str, maxBytes) {
  if (!str) return "";
  let s = String(str).trim();
  if (utf8Bytes(s) <= maxBytes) return s;
  const ell = "…";
  const targetBytes = maxBytes - utf8Bytes(ell);
  if (targetBytes <= 0) return ell;
  let chars = Array.from(s);
  if (chars.length > targetBytes) chars = chars.slice(0, targetBytes);
  while (chars.length > 0 && utf8Bytes(chars.join("")) > targetBytes) {
    chars.pop();
  }
  return chars.join("").trim() + ell;
}

async function fetchGql(channels) {
  if (!channels || channels.length === 0) return {};
  const query = `query($login: String!) {
    user(login: $login) {
      id
      login
      displayName
      stream {
        id
        title
        viewersCount
        createdAt
        game { name }
      }
      lastBroadcast {
        title
        startedAt
      }
    }
  }`;

  const payload = channels.map(login => ({
    query,
    variables: { login }
  }));

  const r = await fetch(GQL_ENDPOINT, {
    method: "POST",
    headers: GQL_HEADERS,
    body: JSON.stringify(payload.length === 1 ? payload[0] : payload),
  });

  if (!r.ok) throw new Error("Twitch GQL HTTP " + r.status);
  const data = await r.json();

  const results = {};
  const items = Array.isArray(data) ? data : [data];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const u = item && item.data && item.data.user;
    const requested = channels[i];
    if (u) {
      results[u.login.toLowerCase()] = u;
      if (requested && requested !== u.login.toLowerCase()) {
        results[requested] = u;
      }
    } else if (requested) {
      results[requested] = null;
    }
  }

  return results;
}

let cachedHelixToken = null;
let helixTokenExpiresAt = 0;

// SDK 31: getHelixToken живёт вне activate — ctx (для ctx.t) кладёт сюда activate
const L = { ctx: null };

async function getHelixToken(clientId, clientSecret) {
  const now = Date.now();
  if (cachedHelixToken && now < helixTokenExpiresAt - 60000) {
    return cachedHelixToken;
  }
  const url = `https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`;
  const r = await fetch(url, { method: "POST" });
  if (!r.ok) throw new Error("Helix OAuth HTTP " + r.status);
  const data = await r.json();
  if (!data || !data.access_token) throw new Error(L.ctx.t("err.no_token"));
  cachedHelixToken = data.access_token;
  helixTokenExpiresAt = now + (data.expires_in || 3600) * 1000;
  return cachedHelixToken;
}

async function fetchHelix(channels, clientId, clientSecret) {
  const token = await getHelixToken(clientId, clientSecret);
  const headers = {
    "Client-Id": clientId,
    "Authorization": "Bearer " + token,
  };

  const usersUrl = "https://api.twitch.tv/helix/users?" + channels.map(c => `login=${encodeURIComponent(c)}`).join("&");
  const streamsUrl = "https://api.twitch.tv/helix/streams?" + channels.map(c => `user_login=${encodeURIComponent(c)}`).join("&");

  const [usersRes, streamsRes] = await Promise.all([
    fetch(usersUrl, { headers }),
    fetch(streamsUrl, { headers })
  ]);

  if (!usersRes.ok) throw new Error("Helix Users HTTP " + usersRes.status);
  if (!streamsRes.ok) throw new Error("Helix Streams HTTP " + streamsRes.status);

  const usersJson = await usersRes.json();
  const streamsJson = await streamsRes.json();

  const usersList = (usersJson && Array.isArray(usersJson.data)) ? usersJson.data : [];
  const streamsList = (streamsJson && Array.isArray(streamsJson.data)) ? streamsJson.data : [];

  const streamsByLogin = {};
  for (const s of streamsList) {
    if (s && s.user_login) {
      streamsByLogin[s.user_login.toLowerCase()] = s;
    }
  }

  const results = {};
  for (const u of usersList) {
    const login = u.login.toLowerCase();
    const st = streamsByLogin[login];
    results[login] = {
      id: u.id,
      login: u.login,
      displayName: u.display_name || u.login,
      stream: st ? {
        id: st.id,
        title: st.title || "",
        viewersCount: st.viewer_count || 0,
        createdAt: st.started_at,
        game: { name: st.game_name || "" },
      } : null,
      lastBroadcast: null,
    };
  }

  for (const ch of channels) {
    if (!(ch in results)) results[ch] = null;
  }

  return results;
}

definePlugin({
  cards: {
    stream: { label: "Стрим (stream)", type: "status" },
    viewers: { label: "Зрители (viewers)", type: "spark" },
    card: { label: "Сводка (value)", type: "value" },
  },

  providers: {
    async searchChannel(ctx, form) {
      const q = cleanChannel(form && form.channel);
      if (q.length < 2) {
        return POPULAR_STREAMERS.map(s => ({
          id: s.id,
          label: s.name,
          detail: "Twitch",
        }));
      }

      try {
        const query = `query($q: String!) {
          searchSuggestions(queryFragment: $q) {
            edges { node { text } }
          }
        }`;
        const r = await fetch(GQL_ENDPOINT, {
          method: "POST",
          headers: GQL_HEADERS,
          body: JSON.stringify({ query, variables: { q } })
        });
        if (r.ok) {
          const res = await r.json();
          const edges = res && res.data && res.data.searchSuggestions && res.data.searchSuggestions.edges;
          if (Array.isArray(edges) && edges.length > 0) {
            return edges.map(e => ({
              id: e.node.text,
              label: e.node.text,
              detail: "Twitch",
            }));
          }
        }
      } catch (err) {
        ctx.log.warn("Twitch search error: " + err);
      }

      return POPULAR_STREAMERS
        .filter(s => s.id.includes(q) || s.name.toLowerCase().includes(q))
        .map(s => ({ id: s.id, label: s.name, detail: "Twitch" }));
    }
  },

  activate(ctx) {
    L.ctx = ctx;
    const clientId = String(ctx.settings.get("clientId") || "").trim();
    const clientSecret = String(ctx.settings.get("clientSecret") || "").trim();
    const useHelix = Boolean(clientId && clientSecret);
    const intervalSec = Math.max(10, Math.min(300, Number(ctx.settings.get("intervalSec")) || 30));

    // Сбор активных каналов и объявление сущностей для шины данных
    const activeInstances = [];
    const entities = [];

    ctx.instances.each(inst => {
      activeInstances.push(inst);
      const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
      const chName = inst.name || inst.settings.get("channel") || inst.id;
      const suffix = chName ? ` (${chName})` : "";

      entities.push(
        { id: `${prefix}online`, label: ctx.t("entity.online") + suffix, kind: "bool" },
        { id: `${prefix}viewers`, label: ctx.t("entity.viewers") + suffix, kind: "number", unit: ctx.t("unit.viewers") },
        { id: `${prefix}game`, label: ctx.t("entity.game") + suffix, kind: "string" },
        { id: `${prefix}title`, label: ctx.t("entity.title") + suffix, kind: "string" },
        { id: `${prefix}uptime_sec`, label: ctx.t("entity.uptime_sec") + suffix, kind: "number", unit: ctx.t("unit.s") }
      );
    });

    ctx.entities.declare(entities);

    // Локальная история зрителей для кривой spark (до 90 точек)
    const viewerHistories = {};
    /** @type {Record<string, {t: number, v: number}[]>} зрители за последний час — «Сводке» */
    const hourHistories = {};

    // Кэшированный пакетный опрос каналов
    let cachedResults = null;
    let lastFetchAt = 0;
    let pendingFetch = null;

    async function fetchAllChannels() {
      const now = Date.now();
      if (cachedResults && (now - lastFetchAt < (intervalSec / 2) * 1000)) {
        return cachedResults;
      }
      if (pendingFetch) return pendingFetch;

      pendingFetch = (async () => {
        try {
          const channels = Array.from(new Set(
            activeInstances
              .map(i => cleanChannel(i.settings.get("channel")))
              .filter(Boolean)
          ));

          if (channels.length === 0) {
            cachedResults = {};
            lastFetchAt = Date.now();
            return cachedResults;
          }

          const res = useHelix
            ? await fetchHelix(channels, clientId, clientSecret)
            : await fetchGql(channels);

          cachedResults = res;
          lastFetchAt = Date.now();
          return res;
        } catch (err) {
          ctx.log.warn("Twitch fetch error: " + err);
          if (cachedResults) return cachedResults;
          throw err;
        } finally {
          pendingFetch = null;
        }
      })();

      return pendingFetch;
    }

    ctx.instances.each(inst => {
      inst.poll(async () => {
        const rawChannel = inst.settings.get("channel");
        const channel = cleanChannel(rawChannel);

        if (!channel) {
          inst.cards.stream.remove();
          inst.cards.viewers.remove();
          inst.cards.card.remove();
          throw new Error(ctx.t("err.no_channel"));
        }

        const allResults = await fetchAllChannels();
        const user = allResults[channel];

        if (!user) {
          inst.cards.stream.remove();
          inst.cards.viewers.remove();
          inst.cards.card.remove();
          throw new Error(ctx.t("err.channel_not_found", { channel }));
        }

        const displayName = user.displayName || channel;
        const stream = user.stream;
        const isOnline = Boolean(stream);

        const viewers = isOnline ? (stream.viewersCount || 0) : 0;
        const game = isOnline ? ((stream.game && stream.game.name) || "") : "";
        const title = isOnline ? (stream.title || "") : ((user.lastBroadcast && user.lastBroadcast.title) || "");
        const uptime = isOnline ? calcUptime(stream.createdAt) : { hours: 0, mins: 0, sec: 0, text: "" };

        // 1. Карточка STREAM (status)
        if (isOnline) {
          const startMs = Date.parse(stream.createdAt);
          const eventAt = !isNaN(startMs) ? Math.floor(startMs / 1000) : undefined;
          // «Состояние v2» (разбор 06.12, решение 4): название — канал; фишки — «в эфире» красной точкой, зрители, время
          // эфира; подробность (большие размеры) — игра и название стрима. Плита не горит: эфир видно по фишке.
          inst.cards.stream.set({
            icon: "record",
            line1: truncateUtf8(displayName, 39),
            chips: [
              // S (09.12, слово фишки 28): у фишки с точкой 3 знака — «Эфир» затухал, «Вкл» — пара к «Офф»
              { dot: true, tone: "alarm", text: [ctx.t("chip.live"), ctx.t("chip.live_short"), ctx.t("chip.live_s")] },
              { icon: "users-three", text: [ctx.t("chip.viewers", { n: groupDigits(ctx, viewers) }), formatViewers(viewers)] },
              { icon: "timer", text: uptimeClock(uptime) },
            ],
            line2: truncateUtf8(game, 71),
            eventAt,
            detail: truncateUtf8(title || displayName, 39),
          });
        } else {
          inst.cards.stream.set({
            icon: "pause",
            line1: truncateUtf8(displayName, 39),
            chips: [{ dot: true, tone: "dim", text: [ctx.t("chip.offline"), ctx.t("chip.offline_short")] }],   // S: 3–4 знака у фишки с точкой
            line2: truncateUtf8(title ? ctx.t("was", { title }) : ctx.t("channel_offline"), 71),
          });
        }

        // 2. Карточка VIEWERS (spark)
        let sparkNum = viewers;
        let sparkUnit = "";
        if (viewers >= 1000000) {
          sparkNum = Math.min(32767, Math.round(viewers / 1000000));
          sparkUnit = "M";
        } else if (viewers >= 1000) {
          sparkNum = Math.min(32767, Math.round(viewers / 1000));
          sparkUnit = "k";
        }
        inst.cards.viewers.set({
          label: truncateUtf8(displayName.toUpperCase(), 19),
          number: sparkNum,
          unit: sparkUnit,
          windowSec: isOnline ? 3600 : 0,
        });

        // Обновление кривой истории зрителей
        let hist = viewerHistories[inst.id];
        if (!hist) {
          hist = [];
          viewerHistories[inst.id] = hist;
        }
        hist.push(viewers);
        if (hist.length > 90) hist.shift();

        const minV = Math.min(...hist);
        const maxV = Math.max(...hist);
        const rangeV = maxV - minV;
        const pt = isOnline
          ? (rangeV > 0 ? Math.max(0, Math.min(255, Math.round(((viewers - minV) / rangeV) * 255))) : 128)
          : 0;
        inst.cards.viewers.history(pt);

        // 3. Карточка CARD (value): зрители крупно, «в эфире» — точкой, время эфира — второй подписью, изменение за час
        // цветом (рост — к добру), линия зрителей за час. Оффлайн — прочерк и «оффлайн».
        const now = Date.now();
        let hour = hourHistories[inst.id] || [];
        if (isOnline) {
          hour.push({ t: now, v: viewers });
          hour = hour.filter(p => now - p.t <= 3600 * 1000);
        } else {
          hour = [];
        }
        hourHistories[inst.id] = hour;
        const dv = isOnline ? viewersDelta(ctx, hour, now, viewers) : null;
        inst.cards.card.set({
          label: displayName,
          sub: isOnline ? uptimeClock(uptime) : ctx.t("offline"),
          text: isOnline ? groupDigits(ctx, viewers) : undefined,
          unit: ctx.t("unit.viewers"),
          live: isOnline,
          delta: dv ? dv.variants : undefined,
          mood: dv ? dv.mood : undefined,
          history: hour.length >= 2 ? hour.map(p => p.v) : undefined,
        });

        // Обновление сущностей шины данных
        const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
        ctx.entities.setMany({
          [`${prefix}online`]: isOnline,
          [`${prefix}viewers`]: viewers,
          [`${prefix}game`]: game,
          [`${prefix}title`]: title,
          [`${prefix}uptime_sec`]: uptime.sec,
        });

        return isOnline
          ? `${displayName}: LIVE (${formatViewers(viewers)})`
          : `${displayName}: ${ctx.t("offline")}`;
      }, { everySec: intervalSec });
    });
  }
});
