// OBS Studio на приборе Usee: эфир, сцена, метры OBS и микрофон.
//
// obs-websocket встроен в OBS 30.2+: Tools → WebSocket Server Settings → «Enable
// WebSocket Server» (порт 4455, пароль — по желанию). Плагин смотрит и — с 1.5.10 (SDK 13,
// ввод с прибора) — по жесту на карточке управляет: запись, пауза записи, эфир, микрофон.
// Это ДЕЙСТВИЯ в общем списке агента («obs.record»…); по умолчанию касание карточки
// «эфир» — запись, удержание — пауза записи, касание «микрофона» — выключить или включить
// его. Эфир ни к чему не привязан: начать трансляцию нечаянным касанием — слишком дорого,
// человек привяжет сам. Других запросов на запись (настройки) нет.
//
// 1.6.0 (SDK 16): действия объявлены в manifest.json — значок, короткое имя, вид
// (запись, пауза, эфир, микрофон — переключатели: кнопка сразу показывает обратное),
// «эфир» опасный — на приборе только удержанием с кольцом. Новое действие «переключить
// сцену» с параметром «Сцена OBS» (подсказки — из списка сцен OBS): у каждой кнопки своя
// сцена, горит та, что сейчас в эфире.
//
// 1.5.0 (SDK 11): опрос спит, пока OBS не запущен (permissions.apps, whileApp) — не
// стучимся в закрытый порт раз в секунду; закрылся OBS — карточки снимаются сразу; OBS
// запущен, но молчит — значит, выключен WebSocket-сервер, это говорится прямо. Тексты —
// вариантами: ёмкость полей прибора знает хост (своя таблица байтов снята).
//
// Протокол (на проводе ключи одинаковы в obs-websocket 5.x и 6.x):
//   op 0 Hello → op 1 Identify → op 2 Identified;
//   op 6 Request / op 7 RequestResponse; op 5 Event.
// Категории событий включает битовая маска в Identify — отдельной подписки нет.

const SUB_EVENTS = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 6);   // General|Config|Scenes|Inputs|Outputs
const CONNECT_MS = 6000, REQUEST_MS = 4000, BACKOFF_MAX_SEC = 30;
const CURVE_POINTS = 90;                 // HISTORY_SIZE прошивки: столько точек держит кривая spark
// Опрос раз в секунду зашит (1.4.0): таймер записи идёт локально, состояние приходит событиями,
// опрос нужен метрам и кривой кадров — выбирать тут человеку нечего (как в poe2-farm 0.5.1).
const POLL_SEC = 1;
const OUT = "OBS_WEBSOCKET_OUTPUT_";


function b64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

// obs-websocket: secret = base64(sha256(password + salt)), затем
// authentication = base64(sha256(secret + challenge)).
async function authString(password, salt, challenge) {
  const enc = new TextEncoder();
  const sha = async text => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  const secret = b64(await sha(password + salt));
  return b64(await sha(secret + challenge));
}

function clock(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const two = n => (n < 10 ? "0" + n : "" + n);
  return h ? h + ":" + two(m) + ":" + two(s) : two(m) + ":" + two(s);
}

// SDK 31: слова и десятичный знак — на языке прибора (ctx.t, locales/<язык>.json); помощникам вне activate ctx кладёт L
const L = { ctx: null };

function fixed(n, digits) { return n.toFixed(digits).replace(".", L.ctx.t("num.decimal")); }

// Заполнение бара — целым процентом: дробь (0,01% скипнутых) уезжала бы на прибор
// длинным float, а бар от неё не меняется.
function bar(pct) { return Math.max(0, Math.min(100, Math.round(pct))); }

function gigas(mb) {
  const g = mb / 1024;
  return L.ctx.t("unit.gb", { n: fixed(g, g >= 10 ? 0 : 1) });
}

// Вторичные значения строк метров — ВАРИАНТАМИ от точного к короткому: ёмкость поля
// прибора (sec — 11 байт) знает хост и берёт первый, что влезает (SDK 11). Прежде здесь
// жила своя таблица байтов буферов прошивки и своя обрезка.
function memSec(mb) {
  return [L.ctx.t("unit.mb", { n: fixed(mb, 0) }), L.ctx.t("unit.gb", { n: fixed(mb / 1024, 1) }), L.ctx.t("unit.gb_tight", { n: fixed(mb / 1024, 0) })];
}
function skippedSec(n) {
  return [L.ctx.t("unit.frames", { n }), L.ctx.t("unit.frames", { n: fixed(n / 1000, 1) }), L.ctx.t("unit.k", { n: Math.round(n / 1000) }), String(n)];
}
function bitSec(kbps) { return [L.ctx.t("unit.mbit", { n: Math.round(kbps / 1000) }), fixed(kbps / 1000, 1), String(Math.round(kbps))]; }

// kind входа OBS технический — человеку важно, микрофон это или звук системы.
const KIND_LABEL = {
  wasapi_input_capture: ["kind.mic", "WASAPI"],
  coreaudio_input_capture: ["kind.mic", "CoreAudio"],
  pulse_input_capture: ["kind.mic", "PulseAudio"],
  jack_input_capture: ["kind.mic", "JACK"],
  wasapi_output_capture: ["kind.system", "WASAPI"],
  coreaudio_output_capture: ["kind.system", "CoreAudio"],
  pulse_output_capture: ["kind.system", "PulseAudio"],
};

// Снимок входов OBS: тот же список разбирает карточка, тот же отдаёт редактор
// настроек. Держим на уровне модуля — провайдер вызывается вне activate.
let obsInputs = null;

function listInputs(ctx) {
  if (!obsInputs) return [];
  const kind = (i) => KIND_LABEL[i.kind] ? ctx.t(KIND_LABEL[i.kind][0], { api: KIND_LABEL[i.kind][1] }) : (i.kind || ctx.t("kind.input"));
  return obsInputs.map(i => ({
    id: i.name,
    label: i.name,
    detail: (i.special ? ctx.t("kind.special") : "") + kind(i),
  }));
}

// Сцены OBS (SDK 16, действие «переключить сцену»): тот же снимок отдаёт подсказки поля «Сцена OBS» у кнопки.
let obsScenes = null;

function listScenes(ctx, form) {
  const q = String((form && form.scene) || "").trim().toLowerCase();
  return (obsScenes || [])
    .filter(n => !q || n.toLowerCase().indexOf(q) >= 0)
    .map(n => ({ id: n, label: n }));
}

// Действия (SDK 16) объявлены в manifest.json — тип, значок, вид, «эфир» опасный (удержанием), у «сцены» — параметр.
definePlugin({
  cards: {
    obs: {
      label: "OBS · эфир", type: "status", input: { tap: "record", hold: "record_pause" },
      fields: {
        state: { label: "Состояние OBS", kind: "string" },
        is_on: { label: "Запись или эфир идут", kind: "bool" },
        number: { label: "Длительность эфира или записи, сек", kind: "number" },
      },
    },
    fps: {
      label: "OBS · кадры", type: "spark",
      fields: { number: { label: "Кадров в секунду", kind: "number", unit: "к/с" } },
    },
    stats: { label: "OBS · метры", type: "meters" },
    mic: {
      label: "OBS · микрофон", type: "status", input: { tap: "mic" },
      fields: {
        state: { label: "Микрофон", kind: "string" },
        is_on: { label: "Микрофон включён", kind: "bool" },
        // Положение фейдера входа в OBS, а не живой уровень сигнала (метры OBS шлёт событием
        // InputVolumeMeters 20 раз в секунду — не для прибора).
        number: { label: "Громкость входа в OBS, дБ", kind: "number" },
      },
    },
  },

  providers: { listInputs, listScenes },   // подсказки: «Вход микрофона» в настройках, «Сцена OBS» у кнопки

  activate(ctx) {
    L.ctx = ctx;
    const micWant = String(ctx.settings.get("micInput") || "").trim();

    // ---- соединение ----
    let sock = null, up = false, backoffSec = 0, retryAt = 0, lastErr = "";
    // OBS не запущен (до Hello никто не ответил) — обычное состояние, а не ошибка плагина:
    // статус спокойный, карточек нет. Ошибка — когда OBS ответил, но войти не вышло.
    let notRunning = false;
    const reqs = new Map();

    // ---- что известно об OBS ----
    let has = null;                                   // availableRequests из GetVersion
    let rec = null, stream = null, stats = null;      // {active, paused, ms, at}
    let scene = "", studio = false, profile = "", collection = "";
    let micMuted = null, micDb = null, micMissing = false;
    let inputs = null, specials = null, micName = "";
    let fps = null, fpsTarget = null, fpsTargetTried = false;
    let bitKbps = null, bitPrev = null;
    let tallyKey = "", tallyAt = 0;

    function endpoint() {
      const host = String(ctx.settings.get("host") || "127.0.0.1").trim();
      const port = Number(ctx.settings.get("port") || 4455) || 4455;
      return "ws://" + host + ":" + port;
    }

    // availableRequests OBS отдаёт сам — на них и ориентируемся: то, чего в этой
    // версии нет, не спрашиваем вовсе (5.5.6 и 6.x отличаются набором).
    function hasRequest(name) { return has === null || has.indexOf(name) >= 0; }

    function sendRequest(type, data) {
      return new Promise((resolve, reject) => {
        if (!sock) { reject(new Error(ctx.t("err.no_link"))); return; }
        const id = crypto.randomUUID();
        const timer = ctx.timers.setTimeout(() => {
          reqs.delete(id);
          reject(new Error(ctx.t("err.no_answer", { type, n: REQUEST_MS / 1000 })));
        }, REQUEST_MS);
        reqs.set(id, { resolve, reject, timer });
        const msg = { op: 6, d: { requestType: type, requestId: id } };
        if (data) msg.d.requestData = data;
        sock.send(JSON.stringify(msg));
      });
    }

    function dropSocket(s, why) {
      if (sock !== s) return;                   // опоздал старым сокетом
      sock = null; up = false; lastErr = "OBS: " + why;
      try { s.close(); } catch (_) {}
      for (const id of Array.from(reqs.keys())) {
        const r = reqs.get(id);
        reqs.delete(id);
        ctx.timers.clear(r.timer);
        r.reject(new Error(ctx.t("err.lost", { why })));
      }
    }

    async function identify(s, hello) {
      const d = { rpcVersion: Number(hello.rpcVersion) || 1, eventSubscriptions: SUB_EVENTS };
      const auth = hello.authentication;
      if (auth && auth.salt && auth.challenge) {
        const pass = String(ctx.settings.get("password") || "");
        if (!pass) throw new Error(ctx.t("err.password"));
        d.authentication = await authString(pass, auth.salt, auth.challenge);
      }
      s.send(JSON.stringify({ op: 1, d }));
    }

    function connect() {
      return new Promise((resolve, reject) => {
        let s;
        try { s = ctx.net.ws(endpoint()); } catch (e) { reject(e); return; }
        let settled = false;
        let hello = false;
        const fail = why => {
          if (settled) return;
          settled = true;
          ctx.timers.clear(timer);
          try { s.close(); } catch (e) { /* уже закрыт */ }
          const err = new Error("OBS: " + why);
          err.notRunning = !hello;
          reject(err);
        };
        const timer = ctx.timers.setTimeout(() => fail(ctx.t("err.silent", { endpoint: endpoint(), n: CONNECT_MS / 1000 })), CONNECT_MS);

        s.on("message", text => {
          let m;
          try { m = JSON.parse(text); } catch (e) { return; }
          const d = (m && m.d) || {};
          if (m.op === 0) { hello = true; identify(s, d).catch(err => fail(String((err && err.message) || err))); return; }
          if (m.op === 2) {
            if (settled) return;
            settled = true;
            ctx.timers.clear(timer);
            sock = s; up = true; backoffSec = 0; lastErr = "";
            resolve();
            return;
          }
          if (settled) dispatch(m);
        });
        s.on("close", why => { dropSocket(s, why || ctx.t("err.closed")); fail(why || ctx.t("err.closed")); });
        s.on("error", why => { dropSocket(s, why); fail(why); });
      });
    }

    function dispatch(m) {
      const d = (m && m.d) || {};
      if (m.op === 7) {
        const p = reqs.get(d.requestId);
        if (!p) return;
        reqs.delete(d.requestId);
        ctx.timers.clear(p.timer);
        const st = d.requestStatus || {};
        if (st.result === false) p.reject(new Error("OBS: " + (d.requestType || "?") + " — " + (st.comment || ctx.t("err.code", { code: st.code }))));
        else p.resolve(d.responseData || {});
        return;
      }
      if (m.op === 5) onEvent(String(d.eventType || ""), d.eventData || {});
    }

    // ---- карточки ----

    // Длительность вывода: OBS отдаёт счётчик на момент ответа, дальше он идёт
    // локально — иначе счётчик прыгал бы разами по интервалу опроса.
    function elapsed(out) {
      if (!out || !out.active) return null;
      return out.paused ? out.ms : out.ms + (Date.now() - out.at);
    }

    // Строка таймера целиком — и рендер, и секундный тик считают её одинаково.
    // Таймер сам по себе, без префикса: «кто именно идёт» говорит бейдж над ним.
    function tally() {
      const recOn = !!(rec && rec.active), liveOn = !!(stream && stream.active);
      // Если идут и запись, и эфир, таймер — про эфир: он же и бейдж «LIVE».
      const main = elapsed(liveOn ? stream : recOn ? rec : null);
      return { recOn: recOn, liveOn: liveOn, main: main,
               line1: liveOn ? ctx.t("line.live") : recOn ? ctx.t("line.rec") : "OBS" };
    }

    // Метка (прибор 4.x): у идущего вывода — сколько идёт; тревога (плита цветом тревоги, как «Запись · Идёт» кита) —
    // эфир или запись выводят, по ней с порога видно, что OBS что-то пишет. Пауза и студия — без тревоги: вывода нет.
    function badgeOf(recOn, liveOn, main) {
      if (liveOn && stream.reconnecting) return { text: ctx.t("badge.reconnect"), alarm: true };
      if (recOn && !liveOn && rec.paused) return { text: ctx.t("badge.pause"), alarm: false };
      if (liveOn || recOn) return { text: main != null ? clock(main) : (liveOn ? "LIVE" : "REC"), alarm: true };
      if (studio) return { text: ctx.t("badge.studio"), alarm: false };
      return { text: ctx.t("badge.ready"), alarm: false };
    }

    // Какие карточки плагина опубликованы прямо сейчас. Патч по неопубликованной
    // — ошибка хоста, а remove() по снятой — шум в логе, поэтому и то, и другое
    // делаем только по этому флагу.
    const shown = { obs: false, fps: false, stats: false, mic: false };
    const lastSig = {};

    // Демпфер payload: одинаковый payload не шлём каждый такт, но не реже раза
    // в 5 секунд обновляем карточку (heartbeat), иначе хост сочтёт её устаревшей
    // (stalenessSec: 15..30 с) и снимет с экрана в простое (D-108).
    const HEARTBEAT_MS = 5000;
    const CARD_OPTS = { stalenessSec: 30 };

    function fresh(id, payload) {
      const sig = JSON.stringify(payload);
      const now = Date.now();
      const last = lastSig[id];
      if (!last || last.sig !== sig || now - last.at >= HEARTBEAT_MS) {
        lastSig[id] = { sig, at: now };
        return true;
      }
      return false;
    }

    function dropCard(id) {
      if (!shown[id]) return;
      ctx.cards[id].remove();
      shown[id] = false;
      delete lastSig[id];           // карточка может вернуться — её надо послать заново
    }

    // Счётчик записи/эфира живёт и между опросами: тикаем каждую секунду, только
    // когда запись или эфир действительно идут. Лишний кадр отсекает fresh.
    ctx.timers.setInterval(() => {
      if (shown.obs && ((rec && rec.active) || (stream && stream.active))) {
        render(true);
      }
    }, 1000);

    // Событие может прийти раньше первого опроса (сменили сцену в ту же секунду,
    // что подключились), поэтому первая публикация — всегда set.
    function render(immediate) {
      const t = tally();
      const recOn = t.recOn, liveOn = t.liveOn;
      const main = t.main;

      // Offline — «Нет связи»: «Студия» из прошлого соединения не должна переживать потерю связи.
      const bd = up ? badgeOf(recOn, liveOn, main) : { text: ctx.t("badge.no_link"), alarm: false };

      // Прибор 4.x: название — что идёт (эфир, запись, OBS), метка — сколько идёт или состояние, подробность (W) — сцена.
      const payload = {
        icon: liveOn ? "broadcast" : recOn ? (rec.paused ? "pause" : "record") : (studio ? "pause" : "video-camera"),
        line1: t.line1,
        line2: !up ? ctx.t("line.no_link") : (scene || ctx.t("line.no_scene")),
        badge: bd.text,
        on: recOn || liveOn,
        alarm: bd.alarm,
        eventAt: (tallyKey && tallyAt) ? tallyAt : 0,
        detail: (profile || collection)
          ? [[profile, collection].filter(Boolean).join(" · "), profile, collection].filter(Boolean)
          : "",
        state: !up ? "offline" : liveOn ? "live" : recOn ? "recording" : "idle",
        is_on: recOn || liveOn,
        number: main != null ? Math.floor(main / 1000) : 0,
      };

      if (!fresh("obs", payload)) return;
      if (immediate && shown.obs) ctx.cards.obs.patch(payload, { immediate: true });
      else { ctx.cards.obs.set(payload, CARD_OPTS); shown.obs = true; }
    }

    function row(label, label16, pct, sec) {
      // Пустые поля не отправляем вовсе: строка без `sec` рисует бар и число,
      // а `sec: null` — то же самое, но мусором в payload.
      const r = { label: label, pct: pct, label16: label16 };
      if (sec) r.sec = sec;
      return r;
    }

    function renderStats() {
      if (!stats) { dropCard("stats"); return; }
      const rows = [];
      const cpu = Number(stats.cpuUsage);
      if (Number.isFinite(cpu)) {
        rows.push(row("CPU", "OBS CPU", bar(cpu),
          Number.isFinite(Number(stats.memoryUsage)) ? memSec(Number(stats.memoryUsage)) : null));
      }
      const skipped = Number(stats.outputSkippedFrames), total = Number(stats.outputTotalFrames);
      if (Number.isFinite(skipped) && Number.isFinite(total) && total > 0) {
        rows.push(row(ctx.t("row.skip"), ctx.t("row.skip16"), bar((skipped / total) * 100), skippedSec(skipped)));
      }
      const live = stream && stream.active;
      const cong = live ? stream.congestion : null;
      if (cong !== null && cong !== undefined && Number.isFinite(cong)) {
        rows.push(row(ctx.t("row.net"), ctx.t("row.net16"), bar(cong * 100), bitKbps != null ? bitSec(bitKbps) : null));
      }
      if (!rows.length) { dropCard("stats"); return; }
      const parts = [];
      const free = Number(stats.availableDiskSpace);
      if (Number.isFinite(free)) parts.push(ctx.t("footer.disk", { size: gigas(free) }));
      if (bitKbps != null && live) parts.push(ctx.t("unit.mbps", { n: fixed(bitKbps / 1000, 1) }));
      const p = { rows: rows.slice(0, 4),
                  footer: parts.length ? [parts.join(" · "), parts[0]] : undefined };
      if (!fresh("stats", p)) return;
      ctx.cards.stats.set(p, CARD_OPTS);
      shown.stats = true;
    }

    function renderMic(immediate) {
      if (micMissing || !micName || micMuted === null) { dropCard("mic"); return; }
      const payload = {
        // Прибор 4.x: название — «Микрофон», метка — громкость входа или «Выключен», подробность (W) — имя входа: чтобы
        // было видно, О КАКОМ микрофоне карточка. Своих имён плагин не выдумывает: как OBS назвал вход, так и подписано.
        icon: micMuted ? "microphone-slash" : "microphone",
        line1: ctx.t("mic"),
        line2: micName,
        badge: micMuted ? ctx.t("mic.off") : (micDb !== null ? ctx.t("unit.db", { n: micDb <= -99 ? "−∞" : fixed(micDb, 1) }) : ctx.t("mic.on")),
        on: !micMuted,
        state: micMuted ? "muted" : "on",
        is_on: !micMuted,
      };
      if (micDb !== null) payload.number = micDb;
      if (!fresh("mic", payload)) return;
      if (immediate && shown.mic) ctx.cards.mic.patch(payload, { immediate: true });
      else { ctx.cards.mic.set(payload, CARD_OPTS); shown.mic = true; }
    }

    function renderFps() {
      if (fps === null || !Number.isFinite(fps)) { dropCard("fps"); return; }
      const n = Math.round(fps);
      const p = { label: ctx.t("fps.label"), number: n, unit: ctx.t("unit.fps"),
                  windowSec: CURVE_POINTS * POLL_SEC,
                  state: String(n) };
      if (fresh("fps", p)) { ctx.cards.fps.set(p, CARD_OPTS); shown.fps = true; }
      // Точка ряда — само значение (байт): масштаб кривой прошивка подбирает сама,
      // поэтому 240 к/с в ряд влезает, а 300 — уже нет; такой тик остаётся без точки.
      // Ряд едет и когда карточка не менялась: кривая без новых точек стоит.
      if (n <= 255) ctx.cards.fps.history(n);
    }

    function renderOffline() {
      render(false);
      dropCard("fps");
      dropCard("stats");
      dropCard("mic");
    }

    // Смена tally (запись/эфир) — момент, который карточка подписывает «N МИН НАЗАД».
    function tallyFlip() {
      const key = (rec && rec.active ? "r" : "") + (stream && stream.active ? "l" : "");
      if (key !== tallyKey) { tallyKey = key; tallyAt = Math.floor(Date.now() / 1000); }
    }

    function outState(prev, active, state) {
      const on = !!active;
      return {
        active: on,
        paused: state === OUT + "PAUSED",
        reconnecting: state === OUT + "RECONNECTING",
        congestion: prev ? prev.congestion : null,   // события его не носят — держим последний замер
        ms: prev && prev.active === on ? (elapsed(prev) || 0) : 0,
        at: Date.now(),
      };
    }

    function onEvent(type, d) {
      if (type === "RecordStateChanged") {
        rec = outState(rec, d.outputActive, d.outputState);
        tallyFlip(); render(true);
        return;
      }
      if (type === "StreamStateChanged") {
        stream = outState(stream, d.outputActive, d.outputState);
        tallyFlip();
        if (!stream.active) { bitKbps = null; bitPrev = null; }
        render(true);
        return;
      }
      if (type === "CurrentProgramSceneChanged") {
        if (d.sceneName) scene = String(d.sceneName);
        render(true);
        syncActions();                      // кнопка сцены загорается сразу, не ждёт тика
        return;
      }
      if (type === "SceneListChanged" || type === "SceneCreated" || type === "SceneRemoved" || type === "SceneNameChanged") {
        readScenes();
        return;
      }
      if (type === "StudioModeStateChanged") { studio = !!d.studioModeEnabled; render(true); return; }
      if (type === "CurrentProfileChanged") { profile = String(d.profileName || ""); render(true); return; }
      if (type === "CurrentSceneCollectionChanged") { collection = String(d.sceneCollectionName || ""); render(true); return; }
      if (type === "InputMuteStateChanged" && String(d.inputName || "") === micName) {
        micMuted = !!d.inputMuted;
        renderMic(true);
      }
      if (type === "InputVolumeChanged" && String(d.inputName || "") === micName) {
        const v = Number(d.inputVolumeDb);
        if (d.inputVolumeDb !== undefined && (Number.isFinite(v) || v === -Infinity)) {
          micDb = v === -Infinity ? -100 : v;
          renderMic(true);
        }
      }
      if (type === "InputCreated" || type === "InputRemoved" || type === "InputNameChanged") {
        readInputs();
      }
    }

    // Сцены OBS — подсказкам поля кнопки и проверке «есть ли такая сцена»: раз на подключение и по событиям списка.
    async function readScenes() {
      if (!hasRequest("GetSceneList")) return;
      const l = await sendRequest("GetSceneList").catch(() => null);
      if (!l || !Array.isArray(l.scenes)) return;
      // OBS отдаёт список снизу вверх — человеку привычнее порядок окна «Сцены»
      obsScenes = l.scenes.map(x => String(x.sceneName || "")).filter(n => n !== "").reverse();
      syncActions();
    }

    // ---- какой вход OBS считает микрофоном ----
    // Имена входов придумывает пользователь, поэтому порядок такой: явная настройка →
    // спец. вход Mic/Aux (его называет сам OBS) → единственный вход захвата. По
    // «похожести» имени не гадаем: угаданный микрофон хуже честного «не понятно».
    async function readInputs() {
      if (!hasRequest("GetInputList")) return;
      const l = await sendRequest("GetInputList").catch(() => null);
      inputs = l && Array.isArray(l.inputs)
        ? l.inputs
            .map(i => ({ name: String(i.inputName || ""), kind: String(i.inputKind || "") }))
            .filter(i => i.name !== "")
        : null;
      specials = hasRequest("GetSpecialInputs")
        ? await sendRequest("GetSpecialInputs").catch(() => null)
        : null;
      if (!inputs) { ctx.log.warn("OBS не вернул список входов"); return; }
      obsInputs = inputs.map(i => ({ name: i.name, kind: i.kind, special: specialRole(i.name) !== "" }));
      pickMic();
      ctx.log.info("входы OBS: " + inputs.map(i => i.name + " [" + (KIND_LABEL[i.kind] || i.kind) + "]").join(", "));
    }

    function specialRole(name) {        // имя → роль спец. входа OBS ('' — не спец)
      if (!specials) return "";
      for (const role of ["mic1", "mic2", "mic3", "mic4", "desktop1", "desktop2"]) {
        if (specials[role] && String(specials[role]) === name) return role;
      }
      return "";
    }

    function pickMic() {
      if (!inputs) return;
      if (micWant) { micName = micWant; return; }
      const sp = specials && specials.mic1 ? String(specials.mic1) : "";
      const cap = inputs.filter(i => /input_capture$/.test(i.kind));
      if (sp && inputs.some(i => i.name === sp)) micName = sp;
      else if (cap.length === 1) micName = cap[0].name;
      else micName = "";
    }

    // Выбранный вход на месте? Если в OBS его переименовали или входов захвата
    // несколько и спец-входа нет — карточку не рисуем и говорим, почему.
    function micCheck() {
      if (!inputs) { micMissing = false; return; }
      if (micName && inputs.some(i => i.name === micName)) { micMissing = false; return; }
      if (!micMissing) {
        micMissing = true;
        ctx.log.warn(micWant
          ? "в OBS нет входа «" + micWant + "»; входы: " + inputs.map(i => i.name).join(", ")
          : "не понятно, какой вход микрофон (" + inputs.map(i => i.name).join(", ")
            + ") — укажи имя в настройках, там подсказки");
      }
    }

    // Редко меняющееся: версии, режим студия, профиль, коллекция, список входов,
    // целевой FPS. Ошибки не роняют тик — чего нет в этой версии OBS, того нет и
    // на карточке.
    async function probe() {
      const v = await sendRequest("GetVersion").catch(() => null);
      if (v) {
        has = Array.isArray(v.availableRequests) ? v.availableRequests : null;
        if (v.obsWebSocketVersion) ctx.log.info("obs-websocket " + v.obsWebSocketVersion +
          (v.obsVersion ? ", OBS " + v.obsVersion : "") + (v.platform ? " на " + v.platform : ""));
      }
      if (hasRequest("GetStudioModeEnabled")) {
        const sm = await sendRequest("GetStudioModeEnabled").catch(() => null);
        if (sm) studio = !!sm.studioModeEnabled;
      }
      if (hasRequest("GetProfileList")) {
        const p = await sendRequest("GetProfileList").catch(() => null);
        if (p) profile = String(p.currentProfileName || "");
      }
      if (hasRequest("GetSceneCollectionList")) {
        const c = await sendRequest("GetSceneCollectionList").catch(() => null);
        if (c) collection = String(c.currentSceneCollectionName || "");
      }
      // Входы читаем и когда карточки микрофона нет: тем же снимком кормится
      // редактор настроек (подсказки), и читается он раз на подключение.
      await readInputs();
      await readScenes();
      if (!fpsTargetTried) {
        fpsTargetTried = true;
        const den = await probeParam("fps_den"), num = await probeParam("fps_num");
        if (num !== null && den !== null && den > 0) {
          const t = num / den;
          if (t >= 1 && t <= 240) fpsTarget = t;
        }
      }
    }

    async function probeParam(name) {
      if (!hasRequest("GetProfileParameter")) return null;
      const r = await sendRequest("GetProfileParameter", { parameterCategory: "Video", parameterName: name })
        .catch(() => null);
      const v = Number(r && (r.parameterValue !== undefined ? r.parameterValue : r.defaultParameterValue));
      return r && Number.isFinite(v) ? v : null;
    }

    const idleText = () => ctx.t("status.idle", { endpoint: endpoint() });

    // Запущен ли OBS, видно только у СВОЕГО ПК: OBS на другом адресе процессом здесь не
    // числится — для него опрос не спит, как прежде.
    const host = String(ctx.settings.get("host") || "127.0.0.1").trim().toLowerCase();
    const local = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    const obsRunning = () => !local || ctx.apps.running();

    // OBS закрылся — карточки уходят сразу (опрос уснёт до его запуска); запустился —
    // подключаемся сразу, без накопленной отсрочки.
    ctx.apps.onChange(() => {
      if (!local) return;
      if (ctx.apps.running()) { backoffSec = 0; retryAt = 0; return; }
      if (sock) dropSocket(sock, ctx.t("why.closed"));
      notRunning = true;
      rec = stream = stats = null; micMuted = null; bitKbps = null; fps = null;
      for (const id of ["obs", "fps", "stats", "mic"]) dropCard(id);
    });

    // ---- действия (SDK 13): жест на карточке прибора ----
    // Доступно только то, что OBS сейчас примет: без соединения — ничего (прибор не нажмёт
    // карточку), пауза — пока идёт запись, микрофон — когда вход найден. Ответ — ничего:
    // откликом служит карточка (OBS шлёт событие, карточка перерисуется); ошибка OBS — ⚠.
    // SDK 14: недоступное — с причиной словами (её покажет кнопка сцены и плитка шторки), и живое состояние: запись и
    // эфир горят тревогой с таймером, пауза и микрофон — по факту. Шлём каждый тик опроса (раз в секунду): таймер идёт.
    function syncActions() {
      const why = notRunning ? ctx.t("why.not_running") : up ? "" : ctx.t("why.no_link");
      const recOn = !!(rec && rec.active), liveOn = !!(stream && stream.active);
      ctx.actions.record.enable(up && hasRequest("ToggleRecord"), why || ctx.t("why.no_record"));
      ctx.actions.record_pause.enable(up && recOn && hasRequest("ToggleRecordPause"), why || (recOn ? ctx.t("why.no_pause") : ctx.t("why.not_recording")));
      ctx.actions.stream.enable(up && hasRequest("ToggleStream"), why || ctx.t("why.no_stream"));
      ctx.actions.mic.enable(up && !!micName && !micMissing && hasRequest("ToggleInputMute"), why || ctx.t("why.no_mic"));
      ctx.actions.scene.enable(up && hasRequest("SetCurrentProgramScene"), why || ctx.t("why.no_scenes"));
      if (!up) {
        for (const a of ["record", "record_pause", "stream", "mic"]) ctx.actions[a].state(null);
        for (const p of ctx.actions.scene.placed()) ctx.actions.scene.state(null, p);
        return;
      }
      // «Сцена» (SDK 16): у каждой кнопки своя сцена — горит та, что сейчас в эфире; сцены нет в OBS — кнопка тусклая.
      for (const p of ctx.actions.scene.placed()) {
        const name = String(p.scene || "");
        const known = !obsScenes || obsScenes.indexOf(name) >= 0;
        ctx.actions.scene.enable(known, ctx.t("why.no_scene", { name }), p);
        ctx.actions.scene.state(name === scene ? { on: true, text: ctx.t("state.now"), glyph: "monitor" } : { on: false, text: name }, p);
      }
      ctx.actions.record.state(recOn
        ? { on: true, alarm: true, text: rec.paused ? ctx.t("badge.pause") : ctx.t("state.going"), detail: clock(elapsed(rec)) + " · OBS", glyph: "record" }
        : { on: false, text: ctx.t("state.not_going"), glyph: "record" });
      ctx.actions.record_pause.state(recOn ? { on: !!rec.paused, text: rec.paused ? ctx.t("badge.pause") : ctx.t("state.going") } : null);
      ctx.actions.stream.state(liveOn
        ? { on: true, alarm: true, text: ctx.t("state.live"), detail: clock(elapsed(stream)) + " · OBS", glyph: "broadcast" }
        : { on: false, text: ctx.t("state.not_live"), glyph: "broadcast" });
      ctx.actions.mic.state(micMuted === null ? null
        : { on: !micMuted, text: micMuted ? ctx.t("mic.off") : ctx.t("mic.on"), glyph: micMuted ? "microphone-slash" : "microphone" });
    }
    // SDK 17: «включить» / «выключить» (ev.desired) — явным запросом, без гонки с состоянием; нет поля — переключить
    ctx.actions.record.on(async (ev) => {
      await sendRequest(ev.desired === "on" ? "StartRecord" : ev.desired === "off" ? "StopRecord" : "ToggleRecord");
    });
    ctx.actions.record_pause.on(async (ev) => {          // «включено» — пауза записи
      await sendRequest(ev.desired === "on" ? "PauseRecord" : ev.desired === "off" ? "ResumeRecord" : "ToggleRecordPause");
    });
    ctx.actions.stream.on(async (ev) => {
      await sendRequest(ev.desired === "on" ? "StartStream" : ev.desired === "off" ? "StopStream" : "ToggleStream");
    });
    ctx.actions.mic.on(async (ev) => {                   // «включено» — микрофон слышен
      if (!micName) return { fail: ctx.t("why.no_mic") };
      if (ev.desired) await sendRequest("SetInputMute", { inputName: micName, inputMuted: ev.desired === "off" });
      else await sendRequest("ToggleInputMute", { inputName: micName });
    });
    ctx.actions.scene.on(async (ev) => {
      const name = String(ev.params.scene || "");
      if (obsScenes && obsScenes.indexOf(name) < 0) return { fail: ctx.t("why.no_scene", { name }) };
      await sendRequest("SetCurrentProgramScene", { sceneName: name });
    });
    ctx.actions.scene.onPlacedChanged(syncActions);   // поставили кнопку новой сцены — её состояние сразу
    syncActions();

    ctx.poll(async () => {
      syncActions();
      if (!up) {
        if (Date.now() < retryAt) {
          if (notRunning) return idleText();
          throw new Error(lastErr || ctx.t("err.no_link"));
        }
        try {
          await connect();
          notRunning = false;
          await probe();
          rec = stream = stats = null;
          micMuted = null; micDb = null; bitKbps = null; bitPrev = null; tallyKey = ""; tallyAt = 0;
        } catch (e) {
          lastErr = String((e && e.message) || e);
          backoffSec = Math.min(BACKOFF_MAX_SEC, backoffSec ? backoffSec * 2 : 2);
          retryAt = Date.now() + backoffSec * 1000;
          rec = stream = stats = null; micMuted = null; bitKbps = null; fps = null;
          // Без Hello при ЗАПУЩЕННОМ OBS — это не «не запущен», а выключенный сервер.
          notRunning = !!(e && e.notRunning) && (!local || !obsRunning());
          if (e && e.notRunning && !notRunning)
            lastErr = ctx.t("err.ws_off");
          if (notRunning) {
            // Нечего показывать: карточки уходят, место на панели достаётся остальным.
            for (const id of ["obs", "fps", "stats", "mic"]) dropCard(id);
            return idleText();
          }
          renderOffline();
          throw new Error(lastErr);
        }
      }

      if (ctx.cards.placed().indexOf("mic") >= 0) micCheck();
      syncActions();
      const needMic = !micMissing && ctx.cards.placed().indexOf("mic") >= 0 && !!micName;

      // Каждый тик — только то, что живёт на экране. Запросы идут параллельно,
      // а метка времени at фиксируется прямо по приходу ответа OBS — чтобы задержка
      // одного запроса не сдвигала таймер эфира в elapsed (D-108).
      const got = await Promise.all([
        sendRequest("GetStats").catch(() => null),
        hasRequest("GetRecordStatus")
          ? sendRequest("GetRecordStatus").then(r => ({ r, at: Date.now() })).catch(() => null)
          : Promise.resolve(null),
        hasRequest("GetStreamStatus")
          ? sendRequest("GetStreamStatus").then(r => ({ r, at: Date.now() })).catch(() => null)
          : Promise.resolve(null),
        hasRequest("GetCurrentProgramScene") ? sendRequest("GetCurrentProgramScene").catch(() => null) : Promise.resolve(null),
        needMic && hasRequest("GetInputMute") ? sendRequest("GetInputMute", { inputName: micName }).catch(() => null) : Promise.resolve(null),
        needMic && hasRequest("GetInputVolume") ? sendRequest("GetInputVolume", { inputName: micName }).catch(() => null) : Promise.resolve(null),
      ]);
      const st = got[0], recItem = got[1], strItem = got[2], scR = got[3], m = got[4], vol = got[5];
      if (st === null && recItem === null && strItem === null && scR === null) {
        dropSocket(sock, ctx.t("why.requests_fail"));
        throw new Error(ctx.t("err.no_replies"));
      }

      if (st) stats = st;
      if (recItem && recItem.r) {
        const recR = recItem.r;
        rec = { active: !!recR.outputActive, paused: !!recR.outputPaused,
                reconnecting: false, ms: Number(recR.outputDuration) || 0, at: recItem.at };
      }
      if (strItem && strItem.r) {
        const strR = strItem.r;
        stream = { active: !!strR.outputActive, paused: false, reconnecting: !!strR.outputReconnecting,
                   congestion: Number.isFinite(Number(strR.outputCongestion)) ? Number(strR.outputCongestion) : null,
                   ms: Number(strR.outputDuration) || 0, at: strItem.at };
        // Битрейт — дельта счётчика отправленных байт: самого битрейта в GetStreamStatus нет.
        const bytes = Number(strR.outputBytes);
        const on = stream.active && Number.isFinite(bytes);
        if (on && bitPrev !== null && Date.now() > bitPrev.at && bytes >= bitPrev.bytes) {
          const inst = ((bytes - bitPrev.bytes) * 8) / 1000 / ((Date.now() - bitPrev.at) / 1000);   // кбит/с
          bitKbps = bitKbps === null ? inst : bitKbps * 0.6 + inst * 0.4;
        }
        bitPrev = on ? { bytes, at: strItem.at } : null;
        if (!stream.active) bitKbps = null;
      }
      if (scR && scR.sceneName) scene = String(scR.sceneName);
      if (st && Number.isFinite(Number(st.activeFps))) fps = Number(st.activeFps);
      tallyFlip();
      render(true);
      renderStats();

      if (needMic) {
        if (m && m.inputMuted !== undefined) micMuted = !!m.inputMuted;
        if (vol && vol.inputVolumeDb !== undefined) {
          const v = Number(vol.inputVolumeDb);
          if (Number.isFinite(v) || v === -Infinity) micDb = v === -Infinity ? -100 : v;
        }
      }
      renderMic(true);

      // Кривая кадров нужна только когда карточка в раскладке: точка ряда — это
      // значение, и копить ряд ради карточки, которую никто не смотрит, незачем.
      if (fps !== null && ctx.cards.placed().indexOf("fps") >= 0) renderFps();
      else dropCard("fps");

      const recOn = !!(rec && rec.active), liveOn = !!(stream && stream.active);
      return "OBS · " + (recOn ? "REC " + clock(elapsed(rec)) : liveOn ? "LIVE " + clock(elapsed(stream)) : ctx.t("status.waiting")) +
        (scene ? " · " + scene : "") + (fpsTarget ? ctx.t("status.target", { n: fixed(fpsTarget, 0) }) : "");
    }, { everySec: POLL_SEC, whileApp: local });
  },
});
