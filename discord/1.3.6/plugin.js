// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />
// Discord для Usee (SDK 38) — голосовой канал карточкой: кто в канале и кто говорит (мгновенно, patch immediate), ваш микрофон —
// касанием, громкость каждого, звук и выход — в раскрытой. Подключение: discord-ipc-0..9, HANDSHAKE → READY → AUTHENTICATE /
// AUTHORIZE (PKCE S256).

const OP_HANDSHAKE = 0, OP_FRAME = 1, OP_CLOSE = 2, OP_PING = 3, OP_PONG = 4;
const CLIENT_ID = "1523669931957293056";
const READ = ["rpc", "rpc.voice.read"], WRITE = "rpc.voice.write";   // смотреть; WRITE — управлять
const REDIRECT_URI = "http://localhost";
const RECONNECT_MS = 5000;
const KEEPALIVE_MS = 10000;
const STALE_SEC = 20;
const PEOPLE_MAX = 99;        // людей в карточке, без вас (хост больше не берёт)
const FACE = 82;              // сторона крупного лица прибора
const FACES_MAX = 64;         // картинок у хоста на плагин
const CHANNEL_EVENTS = ["SPEAKING_START", "SPEAKING_STOP", "VOICE_STATE_CREATE", "VOICE_STATE_UPDATE", "VOICE_STATE_DELETE"];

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

// Какая картинка у человека без своей (embed/avatars/N.png). id не влезает в обычное число — BigInt.
function plainAvatar(user) {
  const old = Number(user.discriminator || 0);             // логин прежнего вида, «имя#1234»
  return old ? old % 5 : /^\d+$/.test(user.id) ? Number((BigInt(user.id) >> 22n) % 6n) : 0;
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

// Разговор с Discord по одному каналу: call — команда и обещание ответа, onEvent — события, onClose — закрыли не мы.
function talk(p, onEvent, onClose) {
  let waits = {}, n = 0, open = true;
  function end(why) {
    if (!open) return;
    open = false;
    const left = waits;
    waits = {};
    onClose(why);
    for (const k of Object.keys(left)) left[k].no(why);
  }
  const rx = frameReader((op, body) => {
    if (!open || !body || typeof body !== "object") return;
    if (op === OP_CLOSE) { try { p.close(); } catch (_) { } end(body.message || "CLOSE"); return; }
    if (op === OP_PING) { p.write(encodeFrame(OP_PONG, body)); return; }
    if (op !== OP_FRAME) return;
    const { cmd, evt, nonce, data } = body, w = nonce ? waits[nonce] : null;
    if (w) {
      delete waits[nonce];
      if (evt === "ERROR") w.no((data && data.message) || "ERROR"); else w.ok(data || {});
    } else if (cmd === "DISPATCH" && evt) onEvent(evt, data || {});
  });
  p.on("data", rx);
  p.on("close", end);
  p.write(encodeFrame(OP_HANDSHAKE, { v: 1, client_id: CLIENT_ID }));
  return {
    call: (cmd, args, evt) => new Promise((ok, no) => {
      if (!open) { no("closed"); return; }
      const nonce = "n" + (++n);
      waits[nonce] = { ok, no };
      p.write(encodeFrame(OP_FRAME, evt ? { cmd, args, evt, nonce } : { cmd, args, nonce }));
    }),
    close() { open = false; waits = {}; try { p.close(); } catch (_) { } },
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
      input: { tap: "mic", hold: "@full" },
      controls: { mic: "mic", sound: "sound", leave: "leave", level: "volume" },
    },
  },

  activate(ctx) {
    const t = ctx.t;
    let line = null;             // разговор с Discord (talk); null — не подключены
    let place = 0;               // номер его канала: discord-ipc-N
    let ready = false;           // вошли
    let canWrite = false;        // Discord разрешил управлять (WRITE)
    let asking = null;           // второй разговор: в Discord открыто окно с вопросом
    let reconnectTimer = -1;

    let selfId = null;
    let own = null;              // ваши микрофон и звук { mute, deaf }; null — Discord ещё не сказал
    let channelId = null;
    let channelName = "";
    let server = "";
    let order = [];              // id людей в порядке входа, вы — среди них
    const members = {};          // id → { name, speaking, selfMute, selfDeaf, srvMute, srvDeaf, hushed, volume, want, face }
    const servers = {};          // id сервера → имя буквами прибора
    const faces = {};            // картинка → "wait" | её данные

    const quiet = () => { };
    const isAppRunning = () => !ctx.apps || ctx.apps.running();

    // ---- подключение: каналы по одному, не блокируя очередь ----

    function connect(n) {
      if (line) return;
      if (n > 9) {
        ctx.status.set("warn", t("status.not_running"));
        scheduleReconnect();
        return;
      }
      let p;
      try { p = ctx.pipe.connect("discord-ipc-" + n); }
      catch (_) { ctx.timers.setTimeout(() => connect(n + 1), 30); return; }
      place = n;
      const it = line = talk(p, (evt, d) => { if (it === line) onEvent(evt, d); }, why => { if (it === line) lost(why); });
    }

    function scheduleReconnect(ms) {
      if (reconnectTimer !== -1) return;
      // Discord точно закрыт — каналы каждые 5 с не перебираем
      reconnectTimer = ctx.timers.setTimeout(() => { reconnectTimer = -1; connect(0); }, ms || (isAppRunning() ? RECONNECT_MS : 15000));
    }

    // Разговор окончен: карточки нет, кнопки недоступны.
    function drop() {
      hangUp();
      publish();
      buttons();
    }
    function hangUp() {
      if (line) line.close();
      line = null;
      ready = false;
      leaveChannel();
    }

    function lost(why) {
      ctx.log.info("канал закрыт: " + why);
      ctx.status.set("warn", t("status.reconnecting"));
      drop();
      scheduleReconnect();
    }

    if (ctx.apps) {
      ctx.apps.onChange((name, running) => {
        if (running && !line) {
          if (reconnectTimer !== -1) { ctx.timers.clear(reconnectTimer); reconnectTimer = -1; }
          connect(0);
        } else if (!running && line && !isAppRunning()) {
          drop();
          ctx.status.set("warn", t("status.closed"));
        }
      });
    }

    // ---- вход: сохранённый ключ → AUTHENTICATE; нет его — окно в Discord (AUTHORIZE) и обмен ----

    async function login(it) {
      let key, who = null;
      try { key = await savedKey(); }
      catch (e) {                                          // обмен не дошёл (сеть): ключ жив, окно Discord ни к чему
        if (it !== line) return;
        drop();
        ctx.status.set("warn", t("status.exchange", { why: e }));
        scheduleReconnect(60000);
        return;
      }
      try {
        if (key) who = await it.call("AUTHENTICATE", { access_token: key }).catch(e => { ctx.log.warn("AUTHENTICATE: " + e); });
        if (!who && it === line) {
          ctx.storage.set("asked", true);
          key = await ask(it, READ.concat(WRITE)).catch(e => {
            if (/scope/i.test(String(e))) return ask(it, READ);      // управлять этому приложению Discord не даёт
            throw e;
          });
          who = await it.call("AUTHENTICATE", { access_token: key });
        }
      } catch (e) {
        if (it === line) ctx.status.set("error", t("status.auth_denied", { why: e }));
        return;
      }
      if (it !== line) return;
      ready = true;
      canWrite = (who.scopes || []).includes(WRITE);
      ctx.status.set("ok", t(canWrite ? "status.connected" : "status.read_only"));
      it.call("SUBSCRIBE", {}, "VOICE_CHANNEL_SELECT").catch(quiet);
      it.call("SUBSCRIBE", {}, "VOICE_SETTINGS_UPDATE").catch(quiet);
      it.call("GET_VOICE_SETTINGS", {}).then(setOwn).catch(quiet);
      readChannel();
      buttons();
      if (!canWrite && ctx.storage.get("asked") !== true) askMore();
    }

    // Право управлять у подключённых до этой версии: спрашивает второй разговор, первый тем временем показывает карточку. Сам —
    // один раз; дальше — только касанием микрофона.
    function askMore() {
      if (asking) return;
      let p;
      try { p = ctx.pipe.connect("discord-ipc-" + place); } catch (e) { ctx.log.warn("второй канал: " + e); return; }
      const end = () => { if (asking !== q) return; asking = null; q.close(); };
      const q = asking = talk(p, evt => {
        if (evt !== "READY") return;
        ctx.storage.set("asked", true);
        ctx.toast("notice", "Discord", t("toast.ask"));
        ask(q, READ.concat(WRITE)).then(() => { end(); hangUp(); connect(place); }, e => { ctx.log.warn("управлять не разрешено: " + e); end(); });
      }, end);
    }

    // PKCE S256 — code_challenge = b64url(sha256(verifier)), обмен без client_secret.
    async function ask(it, scopes) {
      let verifier = "";
      const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", rand = new Uint8Array(64);
      crypto.getRandomValues(rand);
      for (let i = 0; i < 64; i++) verifier += chars[rand[i] % chars.length];
      const r = await it.call("AUTHORIZE", {
        client_id: CLIENT_ID, scopes, code_challenge: base64Url(sha256(verifier)), code_challenge_method: "S256",
      });
      if (!r.code) throw t("status.no_code");
      return exchange({ grant_type: "authorization_code", code: r.code, redirect_uri: REDIRECT_URI, code_verifier: verifier });
    }

    // Ключ, который ещё действует, или новый взамен истёкшего; null — такого нет, нужно спрашивать.
    async function savedKey() {
      const access = ctx.secrets.get("access"), refresh = ctx.secrets.get("refresh");
      if (access && Number(ctx.secrets.get("expiresAt") || 0) > Date.now() + 60000) return access;
      if (!refresh) return null;
      try { return await exchange({ grant_type: "refresh_token", refresh_token: refresh }); }
      catch (e) { if (/^HTTP 4/.test(String(e))) return null; throw e; }
    }

    // POST на discord.com/api/oauth2/token (public client). Ключи → ctx.secrets.
    async function exchange(form) {
      form.client_id = CLIENT_ID;
      const r = await ctx.net.fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: Object.keys(form).map(k => k + "=" + encodeURIComponent(form[k])).join("&"),
      });
      if (!r.ok) throw "HTTP " + r.status + " " + String(r.text).slice(0, 120);
      const j = r.json();
      if (!j || !j.access_token) throw t("status.no_token");
      ctx.secrets.set("access", String(j.access_token));
      if (j.refresh_token) ctx.secrets.set("refresh", String(j.refresh_token));
      ctx.secrets.set("expiresAt", String(Date.now() + (Number(j.expires_in) || 3600) * 1000));
      return String(j.access_token);
    }

    // ---- канал и люди ----

    const readChannel = () => { line.call("GET_SELECTED_VOICE_CHANNEL", {}).then(enterChannel).catch(quiet); };

    function enterChannel(d) {
      leaveChannel();
      if (typeof d.id === "string") {
        channelId = d.id;
        channelName = d.name ? String(d.name) : "";
        for (const vs of d.voice_states || []) putPerson(vs);
        for (const evt of CHANNEL_EVENTS) line.call("SUBSCRIBE", { channel_id: channelId }, evt).catch(quiet);
        nameServer(d.guild_id);
        ctx.log.info("в канале " + (channelName || channelId) + ": " + order.length);
      }
      publish();
      buttons();
    }

    function leaveChannel() {
      // не отписаться — вошедший в прежний канал появился бы на карточке нового
      if (channelId && line) for (const evt of CHANNEL_EVENTS) line.call("UNSUBSCRIBE", { channel_id: channelId }, evt).catch(quiet);
      channelId = null;
      channelName = server = "";
      order = [];
      for (const k of Object.keys(members)) delete members[k];
    }

    // Имя сервера Discord отдаёт отдельно; у звонка его нет.
    function nameServer(id) {
      server = id ? servers[id] || "" : "";
      if (!id || server) return;
      const asked = channelId;
      line.call("GET_GUILD", { guild_id: String(id) }).then(g => {
        servers[id] = drawable(g.name);
        if (asked === channelId) { server = servers[id]; flash(); }
      }).catch(quiet);
    }

    function onEvent(evt, d) {
      const id = String(d.user_id || (d.user && d.user.id) || "");
      switch (evt) {
        case "READY":
          selfId = id;
          login(line);
          return;
        case "VOICE_SETTINGS_UPDATE":
          setOwn(d);
          return;
        case "VOICE_CHANNEL_SELECT":
          if (d.channel_id) readChannel(); else enterChannel({});
          return;
        case "SPEAKING_START":
        case "SPEAKING_STOP": {
          const m = members[id], speaking = evt === "SPEAKING_START";
          if (!m || m.speaking === speaking) return;
          m.speaking = speaking;
          flash();
          return;
        }
        case "VOICE_STATE_CREATE": {
          const joined = id && !members[id] && id !== selfId;
          putPerson(d);
          if (joined && ctx.settings.get("notifyJoin") === true)
            ctx.toast("notice", "Discord", t("toast.joined", { who: members[id].name, channel: channelName || t("toast.voice_channel") }));
          publish();
          return;
        }
        case "VOICE_STATE_UPDATE":                          // микрофон, звук, ник — и громкость человека у вас
          putPerson(d);
          flash();
          return;
        case "VOICE_STATE_DELETE":
          delete members[id];
          order = order.filter(x => x !== id);
          publish();
      }
    }

    function putPerson(vs) {
      if (!vs || !vs.user || !vs.user.id) return;
      const id = String(vs.user.id), st = vs.voice_state || {};
      if (!members[id]) { members[id] = { speaking: false, want: "", face: "" }; order.push(id); }
      const m = members[id];
      m.name = nameOf(vs);
      m.selfDeaf = !!st.self_deaf;                          // без звука микрофон тоже выключен
      m.selfMute = !!st.self_mute || m.selfDeaf;
      m.srvDeaf = !!st.deaf;
      m.srvMute = !!st.mute || m.srvDeaf;
      m.hushed = vs.mute === true;                          // заглушён у вас: слышно его ноль
      m.volume = typeof vs.volume === "number" ? Math.round(vs.volume) : 100;
      putFace(m, vs.user);
    }

    // ---- лицо: Discord CDN → картинка → cards.icon ----

    function putFace(m, user) {
      const hash = user.avatar ? String(user.avatar) : "", n = plainAvatar(user);
      const pic = hash ? user.id + "/" + hash : "default/" + n;      // сменили аватар — другая картинка
      if (m.want === pic) return;
      m.want = pic;
      if (faces[pic]) { showFace(pic); return; }
      const kept = Object.keys(faces);
      if (kept.length >= FACES_MAX) delete faces[kept[0]];
      faces[pic] = "wait";
      ctx.images.toIcon("https://cdn.discordapp.com/" + (hash ? "avatars/" + pic + ".png?size=128" : "embed/avatars/" + n + ".png"), FACE)
        .then(icon => { faces[pic] = icon; showFace(pic); publish(); })
        .catch(e => {
          delete faces[pic];                               // следующий кадр о человеке попробует снова
          for (const k of Object.keys(members)) if (members[k].want === pic) members[k].want = "";
          ctx.log.warn("аватар " + pic + ": " + e);
        });
    }

    // Картинку хост мог забыть (их у него немного) — отдаём заново каждому, кто с ней пришёл.
    function showFace(pic) {
      if (faces[pic] === "wait" || !ctx.cards.icon(pic, faces[pic])) return;
      for (const k of Object.keys(members)) if (members[k].want === pic) members[k].face = pic;
    }

    // ---- ваши микрофон и звук, действия ----

    function setOwn(d) {
      const deaf = !!d.deaf;
      own = { deaf, mute: !!d.mute || deaf };
      buttons();
      flash();
    }

    // Как у вас сейчас: ваши настройки, а поверх них — запрет сервера.
    function mine() {
      const m = members[selfId] || {}, o = own || { mute: !!m.selfMute, deaf: !!m.selfDeaf };
      return { mute: o.mute || !!m.srvMute, deaf: o.deaf || !!m.srvDeaf, off: o };
    }

    async function setVoice(args) {
      const d = await line.call("SET_VOICE_SETTINGS", args);
      setOwn(Object.assign({}, own, args, d));
    }

    ctx.actions.mic.on(async ev => {                        // «включено» — вас слышно
      if (!canWrite) { askMore(); return { fail: t("why.ask") }; }
      const now = mine(), on = ev.desired ? ev.desired === "on" : now.off.mute;
      await setVoice(on ? (now.off.deaf ? { mute: false, deaf: false } : { mute: false }) : { mute: true });   // как кнопка в Discord
      if (on && mine().mute) return { fail: t("why.server_mute") };
    });
    ctx.actions.sound.on(async ev => {                      // «включено» — слышно вам
      const on = ev.desired ? ev.desired === "on" : mine().off.deaf;
      await setVoice({ deaf: !on });
    });
    ctx.actions.leave.on(async () => { await line.call("SELECT_VOICE_CHANNEL", { channel_id: null }); });
    ctx.actions.volume.on(async ev => {
      const m = members[ev.member];
      if (!m) return { fail: t("why.left") };
      const args = { user_id: ev.member, volume: ev.volume };
      if (m.hushed && ev.volume > 0) args.mute = false;
      await line.call("SET_USER_VOICE_SETTINGS", args);
      m.volume = ev.volume;
      if (args.mute === false) m.hushed = false;
      flash();
    });

    function buttons() {
      const why = ready ? t("why.no_right") : t("status.not_running"), may = ready && canWrite;
      ctx.actions.mic.enable(ready, why);                    // без права касание его попросит
      ctx.actions.sound.enable(may, why);
      ctx.actions.leave.enable(may && !!channelId, may ? t("why.no_channel") : why);
      ctx.actions.volume.enable(may && !!channelId, may ? t("why.no_channel") : why);
      const v = ready && (own || channelId) ? mine() : null;
      ctx.actions.mic.state(v && { on: !v.mute, text: t(v.mute ? "mic.off" : "mic.on"), glyph: v.mute ? "microphone-slash" : "microphone" });
      ctx.actions.sound.state(v && { on: !v.deaf, text: t(v.deaf ? "mic.off" : "mic.on"), glyph: v.deaf ? "speaker-slash" : "headphones" });
    }

    // ---- карточка: кто крупно и где остальные, решает агент (SDK 38) ----

    function fields() {
      const others = order.filter(id => id !== selfId), me = members[selfId], now = mine();
      const f = {
        server, label: drawable(channelName) || channelName || t("card.call"),
        members: others.slice(0, PEOPLE_MAX).map(id => {
          const m = members[id];
          return { id, iconId: m.face, name: m.name, speaking: m.speaking, mute: m.selfMute || m.srvMute, volume: m.hushed ? 0 : m.volume };
        }),
        overflow: Math.max(0, others.length - PEOPLE_MAX),
      };
      if (me) f.self = { iconId: me.face, mono: me.name, speaking: me.speaking, mute: now.mute, deaf: now.deaf };
      return f;
    }

    // мгновенно: пробуждение прибора сразу
    function flash() {
      if (channelId && order.length) ctx.cards.voice.patch(fields(), { immediate: true });
    }

    function publish() {
      if (channelId && order.length) ctx.cards.voice.set(fields(), { stalenessSec: STALE_SEC });
      else ctx.cards.voice.remove();
    }

    ctx.timers.setInterval(() => { if (channelId) publish(); }, KEEPALIVE_MS);   // в тихом канале карточка не стареет

    // Настройка читается там, где нужна. Перезапуск вместо подписки закрыл бы канал, а с ним Discord вернул бы прежние микрофон
    // и громкости.
    ctx.settings.onChange(quiet);

    buttons();
    connect(0);
  },
});
