// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />
// Discord для Usee (SDK 11) — голосовой канал как карточка: ростер, «кто говорит»
// (мгновенно, через patch immediate), аватарки, рамка при локальном говорении.
// Подключение: discord-ipc-0..9, HANDSHAKE → READY → AUTHENTICATE / AUTHORIZE (PKCE S256).

const OP_HANDSHAKE = 0, OP_FRAME = 1, OP_CLOSE = 2;
const CLIENT_ID = "1523669931957293056";
const SCOPES = ["rpc", "rpc.voice.read"];
const REDIRECT_URI = "http://localhost";
const RECONNECT_MS = 5000;
const KEEPALIVE_MS = 10000;   // re-upsert пока в войсе (staleness 20 с)
const STALE_SEC = 20;
const AVATAR_CACHE_MAX = 64;
const SEATS = 8;              // мест на карточке, без вас
const HOLD_MS = 1000;         // пауза внутри фразы: человек ещё «говорит», карточка не прыгает

// ---- фрейминг: [op:4 LE][len:4 LE][utf8 json] ----

function writeU32LE(a, at, v) {
  a[at] = v & 255; a[at + 1] = (v >> 8) & 255; a[at + 2] = (v >> 16) & 255; a[at + 3] = (v >> 24) & 255;
}
function readU32LE(a, at) {
  return (a[at] | (a[at + 1] << 8) | (a[at + 2] << 16) | (a[at + 3] << 24)) >>> 0;
}

// Нативные кодировщики в среде SDK, с фолбэком для чистых тестов без polyfill-ов
const textEnc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const textDec = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

function utf8Encode(s) {
  if (textEnc) return textEnc.encode(s);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return Uint8Array.from(out);
}

function utf8Decode(a) {
  if (textDec) return textDec.decode(a);
  let s = "";
  for (let i = 0; i < a.length; ) {
    const b = a[i];
    let cp;
    if (b < 0x80) { cp = b; i += 1; }
    else if (b < 0xe0) { cp = ((b & 31) << 6) | (a[i + 1] & 63); i += 2; }
    else if (b < 0xf0) { cp = ((b & 15) << 12) | ((a[i + 1] & 63) << 6) | (a[i + 2] & 63); i += 3; }
    else { cp = ((b & 7) << 18) | ((a[i + 1] & 63) << 12) | ((a[i + 2] & 63) << 6) | (a[i + 3] & 63); i += 4; }
    s += String.fromCodePoint(cp);
  }
  return s;
}

// ---- имя, которое прибор умеет нарисовать ----

// Буквы шрифтов прибора (tools/gen_font.py): латиница с диакритикой, кириллица, цифры и знаки. Остального там нет: вместо
// «王秀英» под лицом было бы пусто.
const DRAWABLE = /^[\u0020-\u007E\u00A1-\u017F\u0401\u0404\u0406\u0407\u0410-\u044F\u0451\u0454\u0456\u0457\u0490\u0491\u2013\u2014\u2018-\u201E\u2026\u2116]$/;
const LETTER = /[0-9A-Za-z\u00C0-\u017F\u0400-\u0491]/;
const KIN = /[\u0180-\u02AF\u0370-\u052F\u1E00-\u1FFF]/;                 // родня латиницы и кириллицы: выпадет — в слове дыра
const ORNAMENT = /[\u0300-\u036F\u2000-\u2BFF\u3000-\u303F\uFE00-\uFE0F]|[\uD83C-\uD83E][\uDC00-\uDFFF]/;   // знаки и смайлы: выпадут — не потеря

function fold(s, form) {
  try { return s.normalize(form); } catch (_) { return s; }
}

// Строка по кодовым точкам. Не Array.from: он у хоста режет по начертаниям — буква со знаками над ней приходит одним куском.
const points = s => s.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[^]/g) || [];

// Знак обычными буквами: «𝕯» → «D», «ặ» → «a»; нечем — "".
function plain(ch) {
  const same = points(fold(ch, "NFKC")), base = points(fold(ch, "NFD"))[0];
  if (same.every(c => DRAWABLE.test(c)) && (same.length === 1 || !ORNAMENT.test(ch))) return same.join("");
  return DRAWABLE.test(base) ? base : "";
}

// Имя буквами прибора: «𝕯𝖆𝖗𝖐» → «Dark», «Đặng» → «Đang», «🦊 Fox» → «Fox»; не нарисовать — "". Без таблиц Юникода (Linux без
// ICU) строка остаётся как есть, и такие имена уступают логину.
function drawable(raw) {
  const whole = points(String(raw || "")).filter(ch => !/^[\uD800-\uDFFF]$/.test(ch)).join("");
  let out = "", lost = 0;
  for (const ch of points(fold(whole, "NFC"))) {
    const c = /\s/.test(ch) ? " " : DRAWABLE.test(ch) ? ch : plain(ch);
    if (c) out += c;
    else if (KIN.test(ch)) return "";
    else if (!ORNAMENT.test(ch)) lost++;
  }
  out = out.replace(/ +/g, " ").trim();
  const letters = points(out).filter(ch => LETTER.test(ch)).length;
  return letters > 0 && letters >= lost ? out : "";
}

// Как звать человека: ник на сервере → имя в Discord → логин; первое, что нарисуется. Логин у Discord — латиница.
function nameOf(vs) {
  const all = [vs.nick, vs.user.global_name, vs.user.username].filter(x => x).map(String);
  return all.map(drawable).find(x => x) || all[0] || String(vs.user.id);
}

// ---- SHA-256 (чистый JS — для PKCE S256 и PluginDiscordCryptoTests) ----

function sha256(ascii) {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const bytes = [];
  for (let i = 0; i < ascii.length; i++) bytes.push(ascii.charCodeAt(i) & 0xff);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i--) bytes.push(Math.floor(bitLen / Math.pow(2, i * 8)) & 0xff);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Array(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++)
      w[i] = (bytes[off + 4 * i] << 24) | (bytes[off + 4 * i + 1] << 16) |
             (bytes[off + 4 * i + 2] << 8) | bytes[off + 4 * i + 3];
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  const out = [];
  for (const x of [h0, h1, h2, h3, h4, h5, h6, h7])
    out.push((x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255);
  return out;
}

function base64Url(bytes) {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = i + 1 < bytes.length ? bytes[i + 1] : 0, b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    s += abc[b0 >> 2] + abc[((b0 & 3) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) s += abc[((b1 & 15) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) s += abc[b2 & 63];
  }
  return s;
}

function encodeFrame(op, body) {
  const payload = utf8Encode(JSON.stringify(body));
  const out = new Uint8Array(8 + payload.length);
  writeU32LE(out, 0, op);
  writeU32LE(out, 4, payload.length);
  out.set(payload, 8);
  return out;
}

function frameReader(onFrame) {
  let buf = new Uint8Array(0);
  return chunk => {
    const next = new Uint8Array(buf.length + chunk.length);
    next.set(buf, 0);
    next.set(chunk, buf.length);
    buf = next;
    for (;;) {
      if (buf.length < 8) return;
      const op = readU32LE(buf, 0);
      const len = readU32LE(buf, 4);
      if (buf.length < 8 + len) return;
      const body = utf8Decode(buf.subarray(8, 8 + len));
      buf = buf.slice(8 + len);
      let parsed = null;
      try { parsed = JSON.parse(body); } catch (_) { continue; }
      onFrame(op, parsed);
    }
  };
}

definePlugin({
  cards: {
    voice: {
      label: "Discord — голосовой канал",
      type: "voice",
      fields: {
        "members.count":         { label: "Участники", kind: "number" },
        "members.any(speaking)": { label: "Кто-то говорит", kind: "bool", ha: { device_class: "sound" } },
      },
    },
  },

  activate(ctx) {
    // ---- состояние войса ----
    let pipe = null;
    let selfId = null;
    let channelId = null;
    let channelName = "";
    let order = [];              // userIds в порядке входа
    let seats = [];              // чьи лица на карточке (до SEATS), по порядку мест
    const members = {};          // id → {name, hash, speaking, until, spoke, iconKey|null}
    let holdTimer = -1;
    const pending = {};          // nonce → колбэк ответа
    const avatars = {};          // "id/hash" → "pending" | iconKey | "fail"
    let nonceN = 0;
    let generation = 0;
    let reconnectTimer = -1;
    let stopped = false;

    const isAppRunning = () => !ctx.apps || ctx.apps.running();

    // ---- подключение: кандидаты по одному, не блокируя очередь ----

    function connect(candidate) {
      if (stopped || pipe) return;
      if (candidate > 9) {
        ctx.status.set("warn", ctx.t("status.not_running"));
        scheduleReconnect();
        return;
      }
      let p;
      try { p = ctx.pipe.connect("discord-ipc-" + candidate); }
      catch (e) {
        ctx.timers.setTimeout(() => connect(candidate + 1), 30);
        return;
      }
      session(p);
    }

    function scheduleReconnect() {
      if (stopped || reconnectTimer !== -1) return;
      // Если Discord точно закрыт в системе, не сканируем пайпы каждые 5 с
      const delay = isAppRunning() ? RECONNECT_MS : 15000;
      reconnectTimer = ctx.timers.setTimeout(() => {
        reconnectTimer = -1;
        connect(0);
      }, delay);
    }

    // Реакция на запуск / закрытие процесса Discord (SDK 11)
    if (ctx.apps) {
      ctx.apps.onChange((name, running) => {
        if (running && !pipe) {
          if (reconnectTimer !== -1) {
            ctx.timers.clear(reconnectTimer);
            reconnectTimer = -1;
          }
          connect(0);
        } else if (!running && pipe && !isAppRunning()) {
          try { pipe.close(); } catch { }
          pipe = null;
          cleanupCall();
          publish();
          ctx.status.set("warn", ctx.t("status.closed"));
        }
      });
    }

    function session(p) {
      const gen = ++generation;
      pipe = p;
      const rx = frameReader((op, body) => { if (gen === generation) onFrame(op, body); });
      p.on("data", chunk => rx(chunk));
      p.on("close", why => {
        if (gen !== generation) return;
        ctx.log.info("пайп закрыт: " + why);
        ctx.status.set("warn", ctx.t("status.reconnecting"));
        cleanupCall();
        publish();
        pipe = null;
        for (const k of Object.keys(pending)) delete pending[k];
        scheduleReconnect();
      });
      p.write(encodeFrame(OP_HANDSHAKE, { v: 1, client_id: CLIENT_ID }));
    }

    function send(cmd, args, evt, cb) {
      if (!pipe) return;
      const nonce = "n" + (++nonceN);
      if (cb) pending[nonce] = cb;
      const body = evt ? { cmd, args, evt, nonce } : { cmd, args, nonce };
      pipe.write(encodeFrame(OP_FRAME, body));
    }

    function onFrame(op, body) {
      if (op === OP_CLOSE) { try { pipe && pipe.close(); } catch { } return; }
      if (op !== OP_FRAME) return;
      if (!body || typeof body !== "object") return;
      const { cmd, evt, nonce, data } = body;

      if (nonce && pending[nonce]) {
        const cb = pending[nonce];
        delete pending[nonce];
        cb(evt === "ERROR" ? (data && data.message) || "ERROR" : null, data);
        return;
      }
      if (cmd === "DISPATCH" && evt === "READY") {
        selfId = data && data.user ? String(data.user.id) : null;
        authenticate();
        return;
      }
      if (cmd === "DISPATCH" && evt) dispatchEvent(evt, data || {});
    }

    // ---- OAuth: кэш в ctx.secrets → AUTHENTICATE; иначе AUTHORIZE+обмен ----

    function authenticate() {
      const access = ctx.secrets.get("access");
      const expiresAt = Number(ctx.secrets.get("expiresAt") || 0);
      if (access && expiresAt > Date.now() + 60000) {
        send("AUTHENTICATE", { access_token: access }, null, err => {
          if (err) { ctx.log.warn("AUTHENTICATE: " + err); authorizeFlow(); }
          else subscribeVoice();
        });
        return;
      }
      const refresh = ctx.secrets.get("refresh");
      if (refresh) {
        exchange({ grant_type: "refresh_token", refresh_token: refresh })
          .then(token => send("AUTHENTICATE", { access_token: token }, null, err => {
            if (err) authorizeFlow(); else subscribeVoice();
          }))
          .catch(() => authorizeFlow());
        return;
      }
      authorizeFlow();
    }

    function authorizeFlow() {
      // PKCE S256 — code_challenge = b64url(sha256(verifier)), обмен без client_secret.
      let verifier = "";
      const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      if (typeof crypto !== "undefined" && crypto.getRandomValues) {
        const rand = new Uint8Array(64);
        crypto.getRandomValues(rand);
        for (let i = 0; i < 64; i++) verifier += chars[rand[i] % chars.length];
      } else {
        for (let i = 0; i < 64; i++) verifier += chars[Math.floor(Math.random() * chars.length)];
      }

      send("AUTHORIZE", {
        client_id: CLIENT_ID, scopes: SCOPES,
        code_challenge: base64Url(sha256(verifier)),
        code_challenge_method: "S256",
      }, null, (err, data) => {
        if (err || !data || !data.code) {
          ctx.status.set("error", ctx.t("status.auth_denied", { why: err || ctx.t("status.no_code") }));
          return;
        }
        exchangeCode(data.code, verifier);
      });
    }

    function exchangeCode(code, verifier) {
      const form = { grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, code_verifier: verifier };
      exchange(form)
        .then(token => send("AUTHENTICATE", { access_token: token }, null, err => {
          if (err) ctx.status.set("error", "AUTHENTICATE: " + err);
          else subscribeVoice();
        }))
        .catch(e => ctx.status.set("error", ctx.t("status.exchange", { why: e })));
    }

    // POST на discord.com/api/oauth2/token (public client). Токены → ctx.secrets.
    function exchange(form) {
      form.client_id = CLIENT_ID;
      const body = Object.keys(form)
        .map(k => k + "=" + encodeURIComponent(form[k]))
        .join("&");
      return ctx.net.fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      }).then(r => {
        if (!r.ok) throw "HTTP " + r.status + " " + String(r.text).slice(0, 120);
        const j = r.json();
        if (!j || !j.access_token) throw ctx.t("status.no_token");
        ctx.secrets.set("access", String(j.access_token));
        if (j.refresh_token) ctx.secrets.set("refresh", String(j.refresh_token));
        ctx.secrets.set("expiresAt", String(Date.now() + (Number(j.expires_in) || 3600) * 1000));
        return String(j.access_token);
      });
    }

    // ---- войс: подписки, ростер, события ----

    function subscribeVoice() {
      ctx.status.set("ok", ctx.t("status.connected"));
      send("SUBSCRIBE", {}, "VOICE_CHANNEL_SELECT", () => { });
      send("GET_SELECTED_VOICE_CHANNEL", {}, null, (err, data) => {
        if (!err) enterChannel(data);
      });
    }

    function enterChannel(data) {
      cleanupCall();
      const id = data && typeof data.id === "string" ? data.id : null;
      if (!id) { publish(); return; }
      channelId = id;
      channelName = data.name ? String(data.name) : "";
      if (Array.isArray(data.voice_states))
        for (const vs of data.voice_states) upsertVoiceState(vs);
      for (const evt of ["SPEAKING_START", "SPEAKING_STOP",
                         "VOICE_STATE_CREATE", "VOICE_STATE_UPDATE", "VOICE_STATE_DELETE"])
        send("SUBSCRIBE", { channel_id: id }, evt, () => { });
      publish();
      ctx.log.info("в канале " + (channelName || id) + ": " + order.length);
    }

    function dispatchEvent(evt, d) {
      switch (evt) {
        case "VOICE_CHANNEL_SELECT":
          if (d.channel_id) send("GET_SELECTED_VOICE_CHANNEL", {}, null, (err, data) => { if (!err) enterChannel(data); });
          else { cleanupCall(); publish(); }
          return;
        case "SPEAKING_START":
        case "SPEAKING_STOP": {
          const id = d.user_id ? String(d.user_id) : "";
          const m = members[id];
          if (!m) return;
          if (evt === "SPEAKING_START") startTalk(id, m); else stopTalk(m);
          return;
        }
        case "VOICE_STATE_CREATE": {
          const uid = d.user && d.user.id ? String(d.user.id) : "";
          const isJoin = uid && !members[uid] && uid !== selfId;
          upsertVoiceState(d);
          if (isJoin && ctx.settings.get("notifyJoin") === true) {
            const m = members[uid];
            const who = (m && m.name) || uid;
            ctx.toast("notice", "Discord", ctx.t("toast.joined", { who, channel: channelName || ctx.t("toast.voice_channel") }));
          }
          publish();
          return;
        }
        case "VOICE_STATE_UPDATE":
          upsertVoiceState(d);
          publish();
          return;
        case "VOICE_STATE_DELETE": {
          const id = d.user && d.user.id ? String(d.user.id) : "";
          delete members[id];
          order = order.filter(x => x !== id);
          publish();
          return;
        }
      }
    }

    function upsertVoiceState(vs) {
      if (!vs || !vs.user || !vs.user.id) return;
      const id = String(vs.user.id);
      const hash = vs.user.avatar ? String(vs.user.avatar) : null;
      if (!members[id]) { members[id] = { speaking: false, until: 0, spoke: 0, iconKey: null }; order.push(id); }
      members[id].name = nameOf(vs);
      members[id].hash = hash;
      // микрофон выключен — сам, сервером или вместе со звуком (прибор рисует перечёркнутый значок, SDK: mute)
      const st = vs.voice_state || {};
      members[id].mute = !!(st.self_mute || st.mute || st.self_deaf || st.deaf);
      queueAvatar(id, hash, defaultAvatarIndex(vs.user));
    }

    function cleanupCall() {
      channelId = null;
      channelName = "";
      order = [];
      seats = [];
      if (holdTimer !== -1) { ctx.timers.clear(holdTimer); holdTimer = -1; }
      for (const k of Object.keys(members)) delete members[k];
    }

    // ---- кто говорит ----

    // Говорит — или замолчал меньше HOLD_MS назад и никто другой не заговорил.
    const talks = m => m.speaking || m.until > Date.now();

    function startTalk(id, m) {
      let changed = !talks(m);
      m.speaking = true;
      m.spoke = Date.now();
      for (const k of Object.keys(members)) {       // прежнего больше не держим
        const o = members[k];
        if (!o.speaking && talks(o)) changed = true;
        o.until = 0;
      }
      if (holdTimer !== -1) { ctx.timers.clear(holdTimer); holdTimer = -1; }
      if (seat(id)) changed = true;
      if (changed) flash();
    }

    function stopTalk(m) {
      if (!m.speaking) return;
      m.speaking = false;
      m.spoke = Date.now();
      // уже говорит другой — держать нечего
      if (Object.keys(members).some(k => members[k].speaking)) { m.until = 0; flash(); return; }
      m.until = m.spoke + HOLD_MS;
      if (holdTimer !== -1) ctx.timers.clear(holdTimer);
      holdTimer = ctx.timers.setTimeout(() => { holdTimer = -1; for (const k of Object.keys(members)) members[k].until = 0; flash(); }, HOLD_MS);
    }

    // мгновенно: patch и пробуждение сразу
    function flash() {
      if (!channelId) return;
      if (ctx.cards.voice) ctx.cards.voice.patch(voiceFields(), { immediate: true });
      else ctx.cards.patch("voice", voiceFields(), { immediate: true });
    }

    // Места на карточке — по порядку входа в канал.
    function fillSeats() {
      seats = seats.filter(id => members[id] && id !== selfId);
      for (const id of order) if (seats.length < SEATS && id !== selfId && !seats.includes(id)) seats.push(id);
    }

    // Заговорил тот, кому места не хватило: он садится на место того, кто дольше всех молчит, прочие не двигаются.
    function seat(id) {
      fillSeats();
      if (id === selfId || seats.includes(id)) return false;
      let at = -1;
      seats.forEach((k, i) => { if (!talks(members[k]) && (at < 0 || members[k].spoke < members[seats[at]].spoke)) at = i; });
      if (at < 0) return false;
      seats[at] = id;
      return true;
    }

    // ---- карточка ----

    function voiceFields() {
      fillSeats();
      const others = order.filter(id => id !== selfId).length;
      const f = {
        label: drawable(channelName) || channelName,
        members: seats.map(id => {
          const m = members[id];
          return { iconId: m.iconKey || "", mono: m.name, speaking: talks(m), mute: !!m.mute };
        }),
        overflow: Math.max(0, others - seats.length),
      };
      const me = selfId ? members[selfId] : null;
      if (me) f.self = { iconId: me.iconKey || "", mono: me.name, speaking: talks(me), mute: !!me.mute };
      return f;
    }

    function publish() {
      if (!channelId || order.length === 0) {
        if (ctx.cards.voice) ctx.cards.voice.remove();
        else ctx.cards.remove("voice");
        return;
      }
      const payload = Object.assign({ type: "voice" }, voiceFields());
      if (ctx.cards.voice) ctx.cards.voice.set(payload, { stalenessSec: STALE_SEC });
      else ctx.cards.upsert("voice", payload, { stalenessSec: STALE_SEC });
    }

    // ---- аватарки: cdn → toIcon (хост-пул) → cards.icon; кэш по id/hash ----

    function defaultAvatarIndex(user) {
      const d = Number(user.discriminator || 0);
      if (d) return d % 5;
      const id = Number(String(user.id || "0").slice(0, 12));
      return Math.abs(Math.floor(id / 4194304)) % 6;
    }

    function queueAvatar(userId, hash, defIdx) {
      const key = userId + "/" + (hash || "default");
      if (avatars[key] && avatars[key] !== "fail") {
        if (typeof avatars[key] === "string" && avatars[key] !== "pending")
          members[userId].iconKey = avatars[key];
        return;
      }
      const existingKeys = Object.keys(avatars);
      if (existingKeys.length >= AVATAR_CACHE_MAX) {
        delete avatars[existingKeys[0]];
      }
      avatars[key] = "pending";
      const url = hash
        ? "https://cdn.discordapp.com/avatars/" + userId + "/" + hash + ".png?size=64"
        : "https://cdn.discordapp.com/embed/avatars/" + defIdx + ".png";
      ctx.images.toIcon(url, 48)
        .then(icon => {
          const iconKey = "u" + userId;
          if (!ctx.cards.icon(iconKey, icon)) { avatars[key] = "fail"; return; }
          avatars[key] = iconKey;
          if (members[userId]) { members[userId].iconKey = iconKey; publish(); }
        })
        .catch(e => { avatars[key] = "fail"; ctx.log.warn("аватар " + userId + ": " + e); });
    }

    // keepalive: карточка не должна протухать в тихом войсе (staleness 20 с)
    ctx.timers.setInterval(() => { if (channelId) publish(); }, KEEPALIVE_MS);

    ctx.settings.onChange(() => {
      generation++;
      if (reconnectTimer !== -1) {
        ctx.timers.clear(reconnectTimer);
        reconnectTimer = -1;
      }
      if (pipe) { try { pipe.close(); } catch { } pipe = null; }
      cleanupCall();
      publish();
      connect(0);
    });

    connect(0);
  },

  deactivate() {
    // пайпы/таймеры принудительно закрывает хост
  },
});
