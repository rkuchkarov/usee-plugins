// Home Assistant для Usee — плагин с паритетом встроенного HASource:
// WebSocket-подписка на состояния сущностей, карточки gauge/meters/status по
// биндингам, тосты из событий usee_notify, «—» при недоступности с 20-секундным
// удержанием последнего значения, heartbeat + реконнект с бэкоффом.
//
// Авторизация: long-lived токен (настройка token) ИЛИ вход через браузер (настройка
// auth): хост кладёт туда credential {"refresh","verifier","clientId"}. Refresh
// обменивается на короткий access через POST /auth/token; client_id обязан быть тем
// же, с каким хост проводил вход, — берём его из credential, а не из константы.
// Провайдер без PKCE (home-assistant) вернёт пустой verifier — он тут и не нужен.
//
// 1.8.0 (SDK 16): действия с параметром «сущность» — человек ставит их кнопкой в сцену, в шторку или на жест карточки:
// переключить, включить, выключить (свет, розетки, вентиляторы, шторы…) и запустить (сцена, сценарий, кнопка). Кнопка
// горит, когда её сущность включена, тускнеет, когда HA её не видит; состояние — той же подпиской, что и карточки.

const DASH = "—";
const BLIP_HOLD_MS = 20000;   // «unavailable» короче этого держит последнее значение
const PING_MS = 10000;        // heartbeat (HA молчит на тихой подписке)
const RX_TIMEOUT_MS = 20000;  // нет входящих дольше — связь мертва → реконнект
const RECONNECT_MIN = 2000;
const RECONNECT_MAX = 60000;
const STALE_SEC = 30;         // карточка без обновлений уходит с панели
const TOKEN_REFRESH_MS = 20 * 60 * 1000;   // OAuth access_token в HA живёт ~30 мин — обновляем заранее для /api/image_proxy
const TOKEN_RETRY_MS = 60 * 1000;          // при разовом сбое сети повторяем через минуту, не дожидаясь протухания токена
// Ширина снимка камеры (`/api/camera_proxy/<id>?width=`). Без неё интеграция вправе отдать мелкий кадр: «Электронный
// город» даёт 300×168, и на месте 6×4 (452×298) это растяжение в полтора раза. Самое большое место прибора — экран
// 480×480; «заполнить» его кадром 16:9 — ширина не меньше 854, отсюда 960. Интеграция, которая не умеет снимок под
// ширину, отдаст свой как есть — агент всё равно ужмёт его под место.
const CAMERA_SNAPSHOT_WIDTH = 960;

// Живое видео камеры (SDK 26) — через WebRTC Camera (AlexxIT/WebRTC) на сервере HA: её WebSocket `/api/webrtc/ws` отдаёт
// поток go2rtc. Камеры домофонов шлют H.264, а прибору нужен JPEG: источник оборачивается в
// `ffmpeg:<источник>#video=mjpeg#width=STREAM_WIDTH` — go2rtc перекодирует (Pi 4: ~1,3 ядра, пока поток смотрят), хост
// принимает кадры после {"type":"mjpeg"} и шлёт на прибор самый свежий (~5 в секунду по проводу 113 КБ/с).
// Доступ — ссылкой `webrtc.create_link`: своя случайная на источник, живёт STREAM_LINK_TTL_SEC и продлевается, пока плагин
// на связи с HA. Ссылка открывает только свой поток; подписанный путь /api/webrtc/ws открыл бы любой источник go2rtc.
// Продление — раз в 4 минуты, не чаще: каждый вызов службы — событие в шине HA (и в базе, если регистратор их пишет).
// Подготовка (stream.prime) — вторая ссылка, на саму сущность камеры. Хост открывает её перед КАЖДЫМ подключением к потоку
// и сразу закрывает: WebRTC Camera при этом спрашивает у HA источник камеры (stream_source), а elektronny_gorod на этот
// вопрос берёт у оператора свежую ссылку — прежняя годится на один сеанс (без подготовки второе подключение получает от
// go2rtc «DESCRIBE failed: 404», проверено 07.12). go2rtc при подготовке запросов не получает — поток она не открывает.
const STREAM_WIDTH = 640;
const STREAM_LINK_TTL_SEC = 600;
const STREAM_LINK_REFRESH_MS = 4 * 60 * 1000;
const STREAM_HELLO = JSON.stringify({ type: "mjpeg" });

// Видео включается само: имя потока go2rtc камеры плагин узнаёт по реестру HA (config/entity_registry/get), если
// интеграция публикует камеру под известным именем. Вписывать поток руками — только для прочих камер.
// «Электронный город»: unique_id `elektronny_gorod_camera_<номер>`, поток `eg_<номер>` (так в самой интеграции).
const GO2RTC_NAMES = {
  elektronny_gorod: (uid) => { const m = /^elektronny_gorod_camera_(\d+)$/.exec(uid); return m ? "eg_" + m[1] : ""; },
};

const ON_STATES = ["on", "true", "open", "home", "yes", "1", "detected", "active", "playing", "heat", "cool", "locked", "above_horizon"];

// ---- хелперы, общие для activate и providers (SDK v1.1) ----

function urlsOf(ctx) {
  let u = String(ctx.settings.get("url") || "").trim().replace(/\/+$/, "");
  if (!u) return null;
  u = u.replace(/\/api\/websocket$/i, "").replace(/\/+$/, "");
  if (!u) return null;
  if (u.startsWith("ws://") || u.startsWith("wss://")) {
    const http = "http" + u.slice(2);
    return { ws: u + "/api/websocket", http };
  }
  if (!u.startsWith("http://") && !u.startsWith("https://")) u = "http://" + u;
  return { ws: "ws" + u.slice(4) + "/api/websocket", http: u };
}

// Значение oauth-настройки — credential от хоста (JSON). Голое слово — refresh-токен
// входа до SDK 9 (агент 1.5.0 и плагин 1.7.0 и раньше клали его так, client_id был
// loopback-адресом хоста): без этого обновление молча разлогинивало (ревью 04.11.2026).
const LEGACY_CLIENT_ID = "http://localhost:8127/";
function oauthCred(ctx) {
  const raw = String(ctx.settings.get("auth") || "").trim();
  if (!raw) return null;
  if (raw.charAt(0) !== "{") return { refresh: raw, clientId: LEGACY_CLIENT_ID, verifier: "" };
  try {
    const j = JSON.parse(raw);
    if (!j || !j.refresh) return null;
    return { refresh: String(j.refresh), clientId: String(j.clientId || ""), verifier: j.verifier ? String(j.verifier) : "" };
  } catch (e) { return null; }
}

function accessTokenOf(ctx) {
  const longLived = String(ctx.settings.get("token") || "").trim();
  if (longLived) return Promise.resolve(longLived);
  const cred = oauthCred(ctx);
  const u = urlsOf(ctx);
  if (!cred || !u) return Promise.resolve(null);
  let form = "grant_type=refresh_token&refresh_token=" + encodeURIComponent(cred.refresh) +
             "&client_id=" + encodeURIComponent(cred.clientId);
  if (cred.verifier) form += "&code_verifier=" + encodeURIComponent(cred.verifier);
  return ctx.net.fetch(u.http + "/auth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  }).then(r => {
    if (!r.ok) {
      ctx.log.warn("обмен refresh-токена: HTTP " + r.status + " " + String(r.text).slice(0, 160));
      return null;
    }
    const j = r.json();
    return j && j.access_token ? String(j.access_token) : null;
  }).catch(e => { ctx.log.warn("обмен refresh-токена: " + e); return null; });
}

// Короткая WS-сессия для providers: auth → get_states → close. Резолвится
// массивом сырых состояний HA (то, что раньше делал хостовый HaEntities.Fetch).
function fetchStatesShort(ctx) {
  return accessTokenOf(ctx).then(access => new Promise((resolve, reject) => {
    if (!access) { reject(ctx.t("err.no_access")); return; }
    const u = urlsOf(ctx);
    if (!u) { reject(ctx.t("err.no_url")); return; }
    let sock;
    try { sock = ctx.net.ws(u.ws); }
    catch (e) { reject(String(e)); return; }
    let done = false;
    let cmdId = 0;
    const timer = ctx.timers.setTimeout(() => finish(null, ctx.t("err.timeout")), 4500);
    function finish(states, err) {
      if (done) return;
      done = true;
      ctx.timers.clear(timer);
      try { sock.close(); } catch { }
      if (states) resolve(states); else reject(err || ctx.t("err.generic"));
    }
    sock.on("message", text => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.type === "auth_required") sock.send(JSON.stringify({ type: "auth", access_token: access }));
      else if (msg.type === "auth_invalid") finish(null, ctx.t("err.token_rejected"));
      else if (msg.type === "auth_ok") sock.send(JSON.stringify({ id: ++cmdId, type: "get_states" }));
      else if (msg.type === "result") {
        if (msg.success === false) finish(null, (msg.error && msg.error.message) || ctx.t("err.request"));
        else finish(Array.isArray(msg.result) ? msg.result : []);
      }
    });
    sock.on("error", e => finish(null, String(e)));
    sock.on("close", why => finish(null, why ? String(why) : ctx.t("err.closed")));
  }));
}

// ---- действия (SDK 16): что переключается и что запускается ----
// Домен → службы «переключить / включить / выключить» (у штор — открыть и закрыть). У замка «включить» = запереть,
// «выключить» = отпереть: LOCKED — это «включено» (BOOL_ON.lock), и человек подписывает кнопку своим словом
// («Открыть»). Климат не здесь: у него режимов больше двух.
// shortcut: у домена `lock` службы `toggle` в Home Assistant нет (services.yaml знает только lock / open / unlock),
// поэтому позицию «переключить» для замка разрешает сам serviceFor — по состоянию из той же подписки.
// shortcut: attributes.supported_features в подписку не приходит, так что «умеет ли этот замок запираться» неизвестно:
// у замка домофона lock.lock отказывает по воле интеграции. Службу lock.open не зовём — её нет у замков домофонов.
const SWITCHABLE = {
  light: ["toggle", "turn_on", "turn_off"], switch: ["toggle", "turn_on", "turn_off"],
  input_boolean: ["toggle", "turn_on", "turn_off"], fan: ["toggle", "turn_on", "turn_off"],
  automation: ["toggle", "turn_on", "turn_off"], siren: ["toggle", "turn_on", "turn_off"],
  humidifier: ["toggle", "turn_on", "turn_off"], media_player: ["toggle", "turn_on", "turn_off"],
  cover: ["toggle", "open_cover", "close_cover"],
  lock: ["toggle", "lock", "unlock"],
};
// Что запускается одним касанием: сцена, сценарий, кнопка, вспомогательная кнопка.
const RUNNABLE = { scene: "turn_on", script: "turn_on", button: "press", input_button: "press" };

function domainOf(id) { const d = String(id).indexOf("."); return d > 0 ? String(id).slice(0, d).toLowerCase() : ""; }

// ---- управление с прибора (SDK 37): карточка «Регулятор» ----
// Домен → чем управлять: read(атрибуты, состояние) — границы и шаг (control) и как сейчас (on, level, now); null — уровня у этой
// сущности нет (розеточная лампа, штора без положения). set — служба и её данные; on и off — службы включения.
// Биты — attributes.supported_features в самом Home Assistant (…EntityFeature).
const has = (a, bit) => ((Number(a.supported_features) || 0) & bit) === bit;
const num = v => (typeof v === "number" && isFinite(v) ? v : null);
const POWER = { on: "turn_on", off: "turn_off" };

// Цель с термометром или гигрометром: климат, бойлер, увлажнитель. Нижний край — тоже цель, а не «выключено».
function target(a, state, key, lo, hi, step, unit, now, toggle) {
  const min = num(lo), max = num(hi);
  if (min === null || max === null) return null;
  return { control: { min, max, step: num(step) || (unit === "%" ? 1 : max > 60 ? 1 : 0.5), unit, toggle, buttons: true, offAtMin: false },
           on: state !== "off", level: num(a[key]), now: num(now) };
}
// Положение: штора и кран.
const place = (a, bit) => (has(a, bit) ? { control: {}, on: num(a.current_position) > 0, level: num(a.current_position) } : null);
const number = (a, state) => ({
  control: { min: num(a.min) ?? 0, max: num(a.max) ?? 100, step: num(a.step) || 1, unit: String(a.unit_of_measurement || ""),
             toggle: false, buttons: true, offAtMin: false },
  on: true, level: num(Number(state)),
});

const LEVELS = {
  light: {
    read: (a, state) => (a.supported_color_modes || []).some(m => m !== "onoff" && m !== "unknown")
      ? { control: {}, on: state === "on", level: num(a.brightness) === null ? null : Math.max(1, Math.round(a.brightness / 2.55)) } : null,
    set: v => ["turn_on", { brightness_pct: v }], ...POWER,
  },
  fan: {
    // ступени скорости: у трёхскоростного шаг 33,3 — целыми, HA сам берёт ближайшую ступень
    read: (a, state) => has(a, 1)
      ? { control: { step: Math.max(1, Math.floor(num(a.percentage_step) || 1)) }, on: state === "on", level: num(a.percentage) } : null,
    set: v => ["set_percentage", { percentage: v }], ...POWER,
  },
  cover: { read: a => place(a, 4), set: v => ["set_cover_position", { position: v }], on: "open_cover", off: "close_cover" },
  valve: { read: a => place(a, 4), set: v => ["set_valve_position", { position: v }], on: "open_valve", off: "close_valve" },
  climate: {
    read: (a, state) => has(a, 1)
      ? target(a, state, "temperature", a.min_temp, a.max_temp, a.target_temp_step, "°C", a.current_temperature, has(a, 128 | 256)) : null,
    set: v => ["set_temperature", { temperature: v }], ...POWER,
  },
  water_heater: {
    read: (a, state) => has(a, 1)
      ? target(a, state, "temperature", a.min_temp, a.max_temp, a.target_temp_step, "°C", a.current_temperature, has(a, 8)) : null,
    set: v => ["set_temperature", { temperature: v }], ...POWER,
  },
  humidifier: {
    read: (a, state) => target(a, state, "humidity", a.min_humidity ?? 0, a.max_humidity ?? 100, a.target_humidity_step, "%", a.current_humidity, true),
    set: v => ["set_humidity", { humidity: v }], ...POWER,
  },
  // громкость: касание — питание, а где его нет — звук: тогда и нижний край — «без звука»
  media_player: {
    read: (a, state) => {
      if (!has(a, 4)) return null;
      const power = has(a, 128 | 256), mute = !power && has(a, 8);
      return { control: { toggle: power || mute, offAtMin: mute }, mute,
               on: power ? state !== "off" && state !== "standby" : !(mute && a.is_volume_muted === true),
               level: num(a.volume_level) === null ? null : Math.round(a.volume_level * 100) };
    },
    set: v => ["volume_set", { volume_level: v / 100 }], ...POWER,
  },
  number: { read: number, set: v => ["set_value", { value: v }] },
  input_number: { read: number, set: v => ["set_value", { value: v }] },
};

// Служба Home Assistant для просьбы прибора: [служба, данные].
function serviceOf(domain, level, on, was) {
  const d = LEVELS[domain];
  if (level != null) return d.set(level);
  if (was.mute) return ["volume_mute", { is_volume_muted: !on }];
  return [on ? d.on : d.off];
}

// Подсказки поля «сущность» у кнопки: короткая сессия, отбор по домену. Список — весь: набранное (id или имя) — вперёд,
// остальное следом; ищет и листает его окно Usee (с 1.42.0). До 1.12.7 список кончался на двадцатой строке.
function findEntities(ctx, form, domains) {
  const q = String((form && form.entity) || "").trim().toLowerCase();
  const far = it => !q || it.id.toLowerCase().indexOf(q) >= 0 || it.label.toLowerCase().indexOf(q) >= 0 ? 0 : 1;
  return fetchStatesShort(ctx).then(states => states
    .filter(st => st && st.entity_id && domains.indexOf(domainOf(st.entity_id)) >= 0)
    .map(st => {
      const a = st.attributes || {};
      return { id: String(st.entity_id), label: a.friendly_name ? String(a.friendly_name) : String(st.entity_id),
               detail: String(st.state ?? "") };
    })
    .sort((x, y) => far(x) - far(y) || x.label.localeCompare(y.label)));
}

let curStop = null;

definePlugin({
  // Вызываемые экспорты (SDK v1.1): опции пикеров поставляет сам плагин —
  // хостовый UI остаётся генериком. Работают от значений ФОРМЫ (хост на время
  // вызова подменяет settings), т.е. и до первого сохранения настроек.
  providers: {
    listEntities(ctx) {
      return fetchStatesShort(ctx).then(states => states
        .filter(st => st && st.entity_id)
        .map(st => {
          const a = st.attributes || {};
          const unit = a.unit_of_measurement ? String(a.unit_of_measurement) : undefined;
          const s = String(st.state ?? "");
          const detail = s && s !== "unavailable" && s !== "unknown"
            ? s + (unit ? " " + unit : "") : undefined;
          return {
            id: String(st.entity_id),
            label: a.friendly_name ? String(a.friendly_name) : String(st.entity_id),
            detail, unit,
          };
        }));
    },
    checkConnection(ctx) {
      return fetchStatesShort(ctx)
        .then(s => ({ ok: true, text: ctx.t("check.ok", { count: s.length }) }))
        .catch(e => ({ ok: false, text: String(e) }));
    },
    // SDK 16: подсказки поля «сущность» у кнопок действий
    findSwitchable(ctx, form) { return findEntities(ctx, form, Object.keys(SWITCHABLE)); },
    findRunnable(ctx, form) { return findEntities(ctx, form, Object.keys(RUNNABLE)); },
  },

  activate(ctx) {
    const states = {};      // entity_id → {state, friendly, unit}
    const badSince = {};    // entity_id → ts первого «unavailable» (blip-hold)
    let sock = null;
    let stopped = false;
    let authenticated = false;
    let currentAccessToken = null;
    let cmdId = 0;
    let lastRx = 0;
    let backoff = RECONNECT_MIN;
    let reconnectTimer = -1;
    let pingTimer = -1;
    let tokenRefreshTimer = -1;
    let generation = 0;     // инвалидация колбеков старых сокетов
    const streamLinks = {}; // источник go2rtc → { id, ok, prime }: ok — ссылка WebRTC Camera заведена в этом подключении
                            // к HA; prime — { id, entity, ok } ссылка подготовки на камеру (null — привязка не к камере)
    let linkTimer = -1;
    let linkSaid = "";      // последняя причина, по которой ссылка не заводится (в журнал — раз)
    const autoStreams = {}; // камера → имя потока go2rtc по реестру HA: "" — интеграция не публикует; null — спрашиваем
    let regSaid = "";       // последняя причина, по которой реестр не ответил (в журнал — раз)

    function clearTokenRefresh() {
      if (tokenRefreshTimer !== -1) { ctx.timers.clear(tokenRefreshTimer); tokenRefreshTimer = -1; }
    }

    function scheduleTokenRefresh(gen, delayMs) {
      clearTokenRefresh();
      if (stopped || !authenticated || gen !== generation) return;
      if (String(ctx.settings.get("token") || "").trim() || !oauthCred(ctx)) return;
      tokenRefreshTimer = ctx.timers.setTimeout(() => {
        tokenRefreshTimer = -1;
        if (stopped || !authenticated || gen !== generation) return;
        accessToken().then(fresh => {
          if (stopped || !authenticated || gen !== generation) return;
          if (fresh) {
            currentAccessToken = fresh;
            publish();
            scheduleTokenRefresh(gen, TOKEN_REFRESH_MS);
          } else {
            scheduleTokenRefresh(gen, TOKEN_RETRY_MS);
          }
        });
      }, delayMs);
    }

    function startTokenRefresh(gen) {
      scheduleTokenRefresh(gen, TOKEN_REFRESH_MS);
    }

    curStop = () => {
      stopped = true;
      authenticated = false;
      const s = sock; sock = null;
      if (s) { try { s.close(); } catch { } }
      if (reconnectTimer !== -1) { ctx.timers.clear(reconnectTimer); reconnectTimer = -1; }
      if (pingTimer !== -1) { ctx.timers.clear(pingTimer); pingTimer = -1; }
      clearTokenRefresh();
      stopLinks();
    };

    // ---- настройки ----

    function bindings() {
      const raw = ctx.settings.get("bindings");
      const list = Array.isArray(raw) ? raw : [];
      return list
        .map(b => ({
          entities: String(b.entities || "").split(",").map(s => s.trim()).filter(s => s),
          card: b.card || "auto",
          label: b.label || null, unit: b.unit || null,
          min: numOrNull(b.min), max: numOrNull(b.max),
          title: b.title || null,
          badgeOn: (b.badgeOn != null && String(b.badgeOn).trim()) || null,
          badgeOff: (b.badgeOff != null && String(b.badgeOff).trim()) || null,
          fit: b.fit === "contain" ? "contain" : "cover",
          refreshSec: numOrNull(b.refreshSec) ?? 0,
          stream: String(b.stream == null ? "" : b.stream).trim(),
          video: b.video !== false && String(b.video).toLowerCase() !== "false",
          band: numOrNull(b.band) ?? 4, order: numOrNull(b.order) ?? 1,
          enabled: b.enabled !== false,
        }))
        .filter(b => b.entities.length > 0);
    }

    function numOrNull(v) {
      const n = Number(v);
      return typeof v === "number" || (typeof v === "string" && v !== "" && isFinite(n)) ? n : null;
    }

    // Сущности, чьи состояния нужны: ОБЪЕДИНЕНИЕ двух потребителей.
    //
    //  · биндинги карточек — старый путь, пока карточки объявляются здесь;
    //  · спрос агента (`ctx.entities.demanded()`) — привязки конфига: слоты
    //    своих карточек, условия показа и триггеры сцен.
    //
    // Второе появилось вместе с развязкой и раньше не существовало вовсе:
    // подписка шла только по СВОЕМУ списку настроек, из-за чего на живом
    // конфиге было подписано девять сущностей при пяти, на которые
    // действительно ссылались привязки.
    //
    // Объявление (declare) сюда НЕ входит: объявлять можно всё, что знает
    // сервер, — это строка в каталоге и ничего не стоит. Подписка стоит
    // трафика, и потому идёт только по потребителям.
    function wanted() {
      const set = {};
      for (const b of bindings()) {
        if (!b.enabled) continue;
        for (const e of b.entities) set[e.toLowerCase()] = true;
      }
      for (const id of ctx.entities.demanded()) set[String(id).toLowerCase()] = true;
      // SDK 16: сущности кнопок действий — их состояние кнопка показывает живым
      for (const p of placedEntities()) set[p] = true;
      return Object.keys(set);
    }

    // ---- действия (SDK 16): кнопки сцены, плитки шторки и жесты карточек ----
    const ACTIONS = ["toggle", "turn_on", "turn_off", "run"];

    // Сущности всех мест всех действий (без повторов).
    function placedEntities() {
      const set = {};
      for (const a of ACTIONS)
        for (const p of ctx.actions[a].placed()) if (p.entity) set[String(p.entity).toLowerCase()] = true;
      return Object.keys(set);
    }

    // Служба HA для действия и сущности; null — эта сущность так не умеет.
    // «Переключить» для замка — службой toggle быть не может: её в HA нет. Берём вторую по состоянию замка;
    // незнакомое и переходное состояние — отпереть, на кнопке двери это то, что человек и хочет сделать.
    function lockToggle(entity) {
      const s = String(states[entity] && states[entity].state || "").trim().toLowerCase();
      return s === "unlocked" || s === "open" ? "lock" : "unlock";
    }
    function serviceFor(action, entity) {
      const d = domainOf(entity);
      if (action === "run") return RUNNABLE[d] ? { domain: d, service: RUNNABLE[d] } : null;
      const svc = SWITCHABLE[d];
      if (!svc) return null;
      const service = svc[ACTIONS.indexOf(action)];
      return { domain: d, service: d === "lock" && service === "toggle" ? lockToggle(entity) : service };
    }

    // Запрос со своим ответом: id → ожидающий. Ответ HA — сообщение result с тем же id.
    const pending = {};
    const CALL_MS = 4500;
    function request(msg, waitMs = CALL_MS) {
      return new Promise((resolve, reject) => {
        if (!sock || !authenticated) { reject(new Error(ctx.t("err.no_link"))); return; }
        const id = ++cmdId;
        const timer = ctx.timers.setTimeout(() => { delete pending[id]; reject(new Error(ctx.t("err.no_answer"))); }, waitMs);
        pending[id] = { resolve, reject, timer };
        try {
          sock.send(JSON.stringify(Object.assign({ id }, msg)));
        } catch (e) {
          ctx.timers.clear(timer);
          delete pending[id];
          reject(new Error(String(e)));
        }
      });
    }
    function callService(domain, service, entity, data) {
      return request({ type: "call_service", domain, service, service_data: data, target: { entity_id: entity } });
    }

    // ---- живое видео (WebRTC Camera) ----

    // Источник go2rtc привязки: имя потока (`eg_7740308`) или адрес (`rtsp://…`) — с перекодированием в MJPEG; уже
    // готовый (`ffmpeg:…`, `…#video=…`) — как есть.
    function streamSourceOf(raw) {
      const s = String(raw || "").trim();
      if (!s) return "";
      return /^ffmpeg:/i.test(s) || /#video=/i.test(s) ? s : "ffmpeg:" + s + "#video=mjpeg#width=" + STREAM_WIDTH;
    }

    // Завести или продлить ссылку WebRTC Camera (data: { url } — поток, { entity } — подготовка). true — ссылка только что
    // стала рабочей (карточку перерисовать). Разовый сбой продления поток не рвёт: прежняя живёт ещё STREAM_LINK_TTL_SEC.
    function createLink(link, data) {
      return request({
        type: "call_service", domain: "webrtc", service: "create_link",
        service_data: Object.assign({ link_id: link.id, open_limit: 0, time_to_live: STREAM_LINK_TTL_SEC }, data),
      }).then(() => {
        if (linkSaid) { ctx.log.info("видео: ссылки WebRTC Camera заводятся"); linkSaid = ""; }
        const fresh = !link.ok;
        link.ok = true;
        return fresh;
      }, e => {
        const why = String((e && e.message) || e);
        if (why !== linkSaid) {
          linkSaid = why;
          ctx.log.warn("видео: ссылка WebRTC Camera не заводится (" + why + ") — нужна интеграция WebRTC Camera; пока снимок");
        }
        return false;
      });
    }

    // Источник потока привязки: вписанный вручную или свой у камеры (по реестру HA). "" — видео нет: выключено,
    // не картинка, не камера или интеграция камеры не публикует её в go2rtc под известным именем.
    function streamOf(b) {
      if (!b.video || b.card !== "image") return "";
      if (b.stream) return streamSourceOf(b.stream);
      const id = b.entities[0];
      return entityDomain(id) === "camera" && autoStreams[id] ? streamSourceOf(autoStreams[id]) : "";
    }

    // Узнать по реестру HA, под каким именем интеграция публикует камеру в go2rtc: раз на камеру. Сбой запроса — спросим
    // при следующем продлении ссылок; узнали имя — завести ссылки сразу.
    function lookupCameras() {
      for (const b of bindings()) {
        if (!b.enabled || !b.video || b.card !== "image" || b.stream) continue;
        const id = b.entities[0];
        if (entityDomain(id) !== "camera" || id in autoStreams) continue;
        autoStreams[id] = null;
        request({ type: "config/entity_registry/get", entity_id: id }).then(reg => {
          const byPlatform = reg && GO2RTC_NAMES[String(reg.platform || "")];
          autoStreams[id] = byPlatform ? byPlatform(String(reg.unique_id || "")) : "";
          if (regSaid) { ctx.log.info("видео: реестр HA отвечает"); regSaid = ""; }
          if (!autoStreams[id])
            ctx.log.info("видео: поток " + id + " сам не определился (интеграция " + String((reg && reg.platform) || "?") +
                         ") — только снимок; поток go2rtc можно вписать в привязке");
          if (autoStreams[id] && !stopped && authenticated) linkSource(streamSourceOf(autoStreams[id]), id);
        }, e => {
          delete autoStreams[id];
          const why = String((e && e.message) || e);
          if (why !== regSaid) {
            regSaid = why;
            ctx.log.warn("видео: реестр HA не ответил про " + id + " (" + why + ") — пока снимок; поток можно вписать в привязке");
          }
        });
      }
    }

    // Завести или продлить ссылки потоков всех включённых привязок: сначала подготовку (камеры), потом поток — карточка
    // получает поток сразу с подготовкой, без лишнего переподключения хоста.
    function refreshLinks() {
      if (stopped || !sock || !authenticated) return;
      lookupCameras();
      const want = {};   // источник → сущность камеры для подготовки ("" — привязка не к камере)
      for (const b of bindings()) {
        if (!b.enabled) continue;
        const src = streamOf(b);
        if (!src) continue;
        if (!want[src]) want[src] = entityDomain(b.entities[0]) === "camera" ? b.entities[0] : "";
      }
      for (const src of Object.keys(want)) linkSource(src, want[src]);
    }

    // Ссылки одного источника: подготовка (cam — камера; "" — без неё), потом поток.
    function linkSource(src, cam) {
      const link = streamLinks[src] || (streamLinks[src] = { id: "usee-" + crypto.randomUUID(), ok: false, prime: null });
      if (!cam) link.prime = null;
      else if (!link.prime || link.prime.entity !== cam) link.prime = { id: "usee-" + crypto.randomUUID(), entity: cam, ok: false };
      const prime = link.prime;
      (prime ? createLink(prime, { entity: prime.entity }) : Promise.resolve(false))
        .then(primeFresh => createLink(link, { url: src }).then(streamFresh => {
          if ((primeFresh || streamFresh) && link.ok && authenticated) publish();
        }));
    }

    function startLinks() {
      stopLinks();
      refreshLinks();
      linkTimer = ctx.timers.setInterval(refreshLinks, STREAM_LINK_REFRESH_MS);
    }

    // Связь с HA потеряна или плагин остановлен: ссылок больше нет (у HA после перезапуска их и правда нет) — карточки
    // без потока, пока новое подключение не заведёт их снова. Номера ссылок те же: адрес потока не меняется.
    function stopLinks() {
      if (linkTimer !== -1) { ctx.timers.clear(linkTimer); linkTimer = -1; }
      for (const src of Object.keys(streamLinks)) {
        streamLinks[src].ok = false;
        if (streamLinks[src].prime) streamLinks[src].prime.ok = false;
      }
    }

    // Поток привязки для карточки: адрес WebSocket WebRTC Camera по ссылке; null — потока нет или ссылка не заведена.
    function streamLinkOf(b) {
      const src = streamOf(b);
      const link = src ? streamLinks[src] : null;
      return link && link.ok ? link : null;
    }

    function dropPending(why) {
      for (const id of Object.keys(pending)) {
        const p = pending[id];
        delete pending[id];
        ctx.timers.clear(p.timer);
        p.reject(new Error(why));
      }
    }

    async function act(action, entity) {
      const e = String(entity || "").trim().toLowerCase();
      if (!isHaEntityId(e)) return { fail: ctx.t("err.not_entity", { entity }) };
      const svc = serviceFor(action, e);
      if (!svc) return { fail: ctx.t("err.cannot", { entity: e }) };
      await callService(svc.domain, svc.service, e);   // отказ HA — ⚠ на кнопке; удача — без знака: кнопку обновит событие
    }
    // SDK 17: «переключить» с «включить» / «выключить» (ev.desired) — тем же сервисом, что у действий «включить» и «выключить»
    const DESIRED = { on: "turn_on", off: "turn_off" };
    ACTIONS.forEach(a => ctx.actions[a].on(ev => act(a === "toggle" && DESIRED[ev.desired] ? DESIRED[ev.desired] : a, ev.params.entity)));

    // Состояние слов на кнопке W/M; значок — по домену и состоянию (у замка — открыт или закрыт).
    // SDK 31: слова — ctx.t("state.<состояние>") на языке прибора
    const STATE_WORD = {};
    for (const w of ["on", "off", "open", "closed", "opening", "closing", "playing", "paused", "idle", "locked", "unlocked",
                     "locking", "unlocking", "jammed"]) STATE_WORD[w] = ctx.t("state." + w);
    function glyphOf(entity, state) {
      const d = domainOf(entity);
      if (d === "light") return "lightbulb";
      if (d === "media_player") return "music-notes";
      if (d === "lock") return state === "locked" ? "lock" : "lock-open";
      if (d === "switch" || d === "input_boolean") return "power";
      return undefined;
    }

    // Доступность и состояние каждого места: связи нет — все тусклые; сущность недоступна в HA — тусклая эта кнопка.
    function syncActions() {
      const up = !!sock && authenticated;
      for (const a of ACTIONS) ctx.actions[a].enable(up, ctx.t("err.no_link"));
      for (const a of ACTIONS)
        for (const p of ctx.actions[a].placed()) {
          const e = String(p.entity || "").toLowerCase();
          const st = states[e];
          if (!up || !st) {
            ctx.actions[a].state(null, p);
            // снимок состояний уже пришёл, а этой сущности в нём нет — кнопка тусклая и говорит почему
            if (up && declaredWithStates) ctx.actions[a].enable(false, ctx.t("why.missing"), p);
            continue;
          }
          if (!serviceFor(a, e)) { ctx.actions[a].enable(false, ctx.t("why.cannot"), p); continue; }
          if (isUnavailable(st.state)) { ctx.actions[a].enable(false, ctx.t("why.unavailable"), p); ctx.actions[a].state(null, p); continue; }
          ctx.actions[a].enable(true, "", p);
          const state = String(st.state).trim().toLowerCase();
          if (a === "run" && domainOf(e) !== "script") { ctx.actions[a].state(null, p); continue; }
          const on = boolOf(e, state);
          ctx.actions[a].state({
            on: on !== null ? on : isOn(state),
            text: STATE_WORD[state] || st.state,
            detail: st.friendly || e,
            glyph: glyphOf(e, state),
          }, p);
        }
    }

    function urls() { return urlsOf(ctx); }
    function accessToken() { return accessTokenOf(ctx); }

    // ---- соединение ----

    function connect() {
      if (stopped) return;
      const gen = ++generation;
      const u = urls();
      if (!u) { ctx.status.set("warn", ctx.t("err.no_url")); return; }

      accessToken().then(access => {
        if (stopped || gen !== generation) return;
        if (!access) {
          ctx.status.set("error", ctx.t("err.no_access"));
          scheduleReconnect();
          return;
        }
        let s;
        try { s = ctx.net.ws(u.ws); }
        catch (e) { ctx.log.warn("ws: " + e); scheduleReconnect(); return; }
        sock = s;
        authenticated = false;
        lastRx = now();

        s.on("message", text => {
          if (gen !== generation || stopped) return;
          lastRx = now();
          let msg;
          try { msg = JSON.parse(text); } catch { return; }
          handle(s, msg, access, gen);
        });
        s.on("close", why => {
          if (gen !== generation) return;
          authenticated = false;
          markDisconnected();
          ctx.log.info("отключено: " + (why || "сокет закрыт"));
          scheduleReconnect();
        });
        s.on("error", e => { if (gen === generation) ctx.log.warn("ws error: " + e); });
      });
    }

    function handle(s, msg, access, gen) {
      switch (msg.type) {
        case "auth_required":
          s.send(JSON.stringify({ type: "auth", access_token: access }));
          return;
        case "auth_invalid":
          ctx.status.set("error", ctx.t("err.token_rejected"));
          s.close();
          return;
        case "auth_ok": {
          ctx.log.info("подключено");
          authenticated = true;
          currentAccessToken = access;
          startTokenRefresh(gen);
          startLinks();
          triggerSubId = 0;
          subscribedTo = "";
          subscribeStates(s);
          s.send(JSON.stringify({ id: ++cmdId, type: "subscribe_events", event_type: "usee_notify" }));
          s.send(JSON.stringify({ id: ++cmdId, type: "get_states" }));
          backoff = RECONNECT_MIN;
          ctx.status.set("ok", ctx.t("status.connected"));
          return;
        }
        // ОТВЕТ НА ПИНГ = «СВЯЗЬ ЖИВА, ЗНАЧЕНИЯ ДЕЙСТВИТЕЛЬНЫ». HA шлёт состояние
        // только когда оно МЕНЯЕТСЯ, а хост считает значение протухшим, если его
        // не обновляли дольше срока свежести (SceneEngine: Stale = «источник
        // перестал давать данные» → сцена выходит немедленно). Для источника по
        // событиям это ложь: неизменившийся сенсор на живой связи по-прежнему
        // верен. Раньше тишина в HA дольше срока гасила ВСЕ карточки разом —
        // каждые 15 с на 15 с, пока какое-нибудь событие не освежало их снова.
        //
        // Понг приходит каждые PING_MS, пока связь жива, — это и есть признак
        // свежести. На мёртвой связи понгов нет, значения протухают сами, как и
        // задумано. Заодно publish() доводит затянувшийся blip до unavailable,
        // что прежде случалось только на событиях — на тихой подписке никогда.
        case "pong":
          publish();
          publishEntities();
          return;
        case "result":
          // Ответ на call_service кнопки действия (SDK 16) — своему ожидающему.
          if (pending[msg.id]) {
            const p = pending[msg.id];
            delete pending[msg.id];
            ctx.timers.clear(p.timer);
            if (msg.success === false) p.reject(new Error((msg.error && msg.error.message) || ctx.t("err.refused")));
            else p.resolve(msg.result);
            return;
          }
          // ОТКАЗ СЕРВЕРА НЕ ДОЛЖЕН БЫТЬ МОЛЧАЛИВЫМ. Раньше разбирались только
          // массивы (ответ get_states), а ответ с success:false проходил мимо без
          // следа. Отклонённая подписка на состояния значит «событий не будет
          // НИ ПО ОДНОЙ сущности»: значения замирают на снимке подключения и
          // оживают только при переподключении — и ничего об этом не говорит.
          if (msg.success === false) {
            const err = msg.error || {};
            const what = msg.id === triggerSubId ? "подписку на состояния" : "запрос #" + msg.id;
            ctx.log.warn("HA отклонил " + what + ": " + (err.code || "?") + " — " + (err.message || ""));
            if (msg.id === triggerSubId) ctx.status.set("warn", ctx.t("err.sub_rejected", { code: err.code || "?" }));
            return;
          }
          if (msg.id === triggerSubId) ctx.log.info("подписка принята сервером");
          if (Array.isArray(msg.result)) {
            for (const st of msg.result) storeState(st);
            publish();
            // friendly-имена подтянулись; после переподключения — новые сущности и сменившееся управление
            if (!declaredWithStates) {
              declaredWithStates = true;
              declareCatalog();
              declareEntities();
            } else if (controlsChanged || Object.keys(states).length !== declaredCount) declareEntities();
            publishEntities();
            syncActions();                       // снимок пришёл: кнопки — по нему (и «нет в Home Assistant»)
          }
          return;
        case "event": {
          const ev = msg.event || {};
          if (ev.event_type === "usee_notify") {
            const d = ev.data || {};
            ctx.toast(String(d.kind || "notice"), String(d.title || ""),
                      String(d.message || ""), numOrNull(d.ttlMs) ?? undefined);
            return;
          }
          const to = ev.variables && ev.variables.trigger && ev.variables.trigger.to_state;
          if (to) {
            storeState(to);
            if (controlsChanged) declareEntities();
            publish(); publishEntities(); syncActions();
          }
          return;
        }
      }
    }

    // Подписка на изменения состояний. Набор задаётся СПРОСОМ (плюс биндинги
    // карточек), а он меняется от привязки в конфиге — значит подписку надо
    // уметь пересобирать, не разрывая соединение.
    //
    // Старая подписка снимается ЯВНО (`unsubscribe_events`): без этого сервер
    // продолжал бы слать события по прежнему набору, и после нескольких правок
    // мы получали бы по нескольку копий каждого изменения.
    let triggerSubId = 0;      // id живой подписки на сервере
    let subscribedTo = "";     // набор, на который подписаны (для сравнения)

    // Имя, которое HA примет в подписку: `домен.объект`, в каждой части только
    // [a-z0-9_], без `_` по краям и без `__` (homeassistant.core.valid_entity_id).
    // Проверка по частям, а не регуляркой с просмотром назад: песочнице так надёжнее.
    function isHaEntityId(id) {
      const parts = String(id).split(".");
      if (parts.length !== 2 || String(id).indexOf("__") >= 0) return false;
      for (const part of parts)
        if (!/^[a-z0-9_]+$/.test(part) || part[0] === "_" || part[part.length - 1] === "_") return false;
      return true;
    }

    function subscribeStates(s) {
      // ОДНО НЕВЕРНОЕ ИМЯ ОТКЛОНЯЕТ ВСЮ ПОДПИСКУ. HA проверяет набор целиком и
      // на первом же не-идентификаторе отвечает invalid_format — событий не
      // приходит НИ ПО ОДНОЙ сущности. В спрос такие имена попадают по двум
      // дорогам: хост разворачивает размещённую карточку по «зеркалу карточек»
      // (`sensor.x.number`), пока плагин ещё не объявил свои сущности, и в
      // старых конфигах остаются адреса полей (`ha.sensor.x.state`). Живой лог
      // 18.09: «Entity sensor.a1mini_print_progress.is_on is neither a valid
      // entity ID…» — и карточки замерли на снимке подключения (D-37).
      //
      // Отсекаем и НАЗЫВАЕМ: молча выброшенное имя выглядело бы как «подписка
      // есть», и человек не узнал бы, какой адрес в его конфиге мёртвый.
      const all = wanted();
      const w = all.filter(isHaEntityId);
      const skipped = all.filter(id => !isHaEntityId(id));
      const sig = w.slice().sort().join("|");
      if (sig === subscribedTo) return;      // набор тот же — сервер не трогаем

      if (triggerSubId > 0) {
        try { s.send(JSON.stringify({ id: ++cmdId, type: "unsubscribe_events", subscription: triggerSubId })); }
        catch { /* сокет уже закрыт — переподключение всё пересоберёт */ }
        triggerSubId = 0;
      }

      subscribedTo = sig;
      if (w.length === 0) return;            // потребителей нет — и подписки нет

      triggerSubId = ++cmdId;
      ctx.log.info("подписка на " + w.length + ": " + w.join(", ") +
                   (skipped.length ? " | пропущены, не идентификаторы HA: " + skipped.join(", ") : ""));
      s.send(JSON.stringify({
        id: triggerSubId, type: "subscribe_trigger",
        trigger: { platform: "state", entity_id: w },
      }));
    }

    // Спрос изменился на живом соединении.
    function resubscribe() {
      if (!sock || !authenticated) return;   // не подключены или ещё не авторизованы — пересоберём на auth_ok
      try { subscribeStates(sock); }
      catch (e) { ctx.log.warn("пере-подписка: " + e); }
    }

    // Связи или самой сущности нет: значение ушло, а имя, единица и чем управляют — прежние.
    function gone(st) { return Object.assign({}, st, { state: "unavailable", entityPicture: null }); }

    function storeState(st) {
      if (!st || !st.entity_id) return;
      const id = String(st.entity_id).toLowerCase();
      const attrs = st.attributes || {};
      const level = LEVELS[domainOf(id)] ? LEVELS[domainOf(id)].read(attrs, String(st.state ?? "")) : null;
      const incoming = {
        state: String(st.state ?? ""),
        friendly: attrs.friendly_name ? String(attrs.friendly_name) : null,
        unit: attrs.unit_of_measurement ? String(attrs.unit_of_measurement) : null,
        deviceClass: attrs.device_class ? String(attrs.device_class) : null,
        stateClass: attrs.state_class ? String(attrs.state_class) : null,
        level,
        entityPicture: attrs.entity_picture ? String(attrs.entity_picture) : null,
        // Состояния, которые сущность вправе принимать, — ТОЛЬКО если Home
        // Assistant называет их сам (`attributes.options`: select, input_select,
        // сенсор с device_class: enum). У обычного текстового сенсора их нет, и
        // придумывать список по виденным значениям нельзя: подпись «N состояний
        // из источника» стала бы ложью, а человек выбрал бы из трёх там, где их
        // четыре.
        states: Array.isArray(attrs.options) && attrs.options.length
          ? attrs.options.map(String).filter((x) => x.length > 0)
          : null,
      };
      const prev = states[id];
      if (isUnavailable(incoming.state) && prev && !isUnavailable(prev.state)) {
        // кратковременный provал: держим последнее значение BLIP_HOLD_MS
        if (!(id in badSince)) badSince[id] = now();
        return;
      }
      if (!isUnavailable(incoming.state)) delete badSince[id];
      // Чем управляют, выключенный телевизор может и не сказать: до следующего раза верно прежнее. Сменилось (зима — лето у
      // климата) — объявить заново.
      if (!incoming.level && prev && prev.level) incoming.level = Object.assign({}, prev.level, { on: false, level: null });
      if (declaredWithStates && JSON.stringify(controlOf(incoming)) !== JSON.stringify(controlOf(prev))) controlsChanged = true;
      states[id] = incoming;
    }
    const controlOf = st => (st && st.level && st.level.control) || undefined;
    let controlsChanged = false, declaredCount = 0;

    function markDisconnected() {
      authenticated = false;
      currentAccessToken = null;
      clearTokenRefresh();
      stopLinks();
      dropPending(ctx.t("err.no_link"));
      for (const id of Object.keys(badSince)) delete badSince[id];
      for (const id of Object.keys(states))
        states[id] = gone(states[id]);
      publish();   // карточки покажут «—»; без реконнекта их скроет staleness
      publishEntities();
      syncActions();
    }

    // ---- карточки ----

    function publish() {
      // затянувшийся blip деградирует в unavailable
      const t = now();
      for (const id of Object.keys(badSince))
        if (t - badSince[id] > BLIP_HOLD_MS && states[id]) {
          states[id] = gone(states[id]);
          delete badSince[id];
        }

      const bs = bindings();
      const ids = cardIds(bs);
      for (let i = 0; i < bs.length; i++) {
        const b = bs[i];
        const cardId = ids[i];
        if (!b.enabled) { ctx.cards.remove(cardId); continue; }
        const anyKnown = b.entities.some(e => states[e.toLowerCase()]);
        if (!anyKnown) { ctx.cards.remove(cardId); continue; }

        const kind = autoKind(b, states[b.entities[0].toLowerCase()]);
        // Ширину карточки человек задаёт в настройках карточки Usee (как у любой
        // другой) — своей настройки ширины у плагина больше нет.
        const opts = {
          band: clampInt(b.band, 1, 6), order: b.order, stalenessSec: STALE_SEC,
        };

        if (kind === "meters") ctx.cards.upsert(cardId, buildMeters(b), opts);
        else if (kind === "status") ctx.cards.upsert(cardId, buildStatus(b), opts);
        else if (kind === "image") ctx.cards.upsert(cardId, buildImage(b), opts);
        else ctx.cards.upsert(cardId, buildGauge(b), opts);
      }
    }

    // Стабильный id карточки = первая сущность (а не индекс биндинга): ключ
    // plug:home-assistant:<entity> переживает перестановку биндингов, поэтому
    // раскладки сцен/пины/тюнинг, где он записан, не слетают. Дубль сущности
    // в нескольких биндингах получает суффикс #2, #3…
    function cardIds(bs) {
      const used = {};
      return bs.map(b => {
        let id = b.entities[0].toLowerCase();
        if (used[id]) id += "#" + (++used[id]);
        else used[id] = 1;
        return id;
      });
    }

    // Каталог карточек (SDK v1.1): полный список с подписями — раскладки сцен
    // видят карточку и без данных. Повторный declare заменяет каталог целиком.
    // Метка is_on по device_class (где различимо) — иначе «Вкл».
    function boolLabel(dc) {
      const key = dc === "occupancy" ? "motion" : dc;
      return ctx.t(["door", "window", "garage_door", "motion", "lock", "moisture", "smoke", "presence"].indexOf(key) >= 0
        ? "bool." + key : "bool.default");
    }

    // Декларации полей шины для карточки: state всегда; для булевых доменов —
    // is_on (+ha device_class), иначе — number (+ha unit/device_class/state_class).
    function declaredFields(b, st) {
      const id = b.entities[0];
      const f = { "state": { label: ctx.t("field.state"), kind: "string" } };
      if (entityDomain(id) === "image" || b.card === "image") return f;
      if (isBoolDomain(id)) {
        const dc = (st && st.deviceClass) || "running";
        f["is_on"] = { label: boolLabel(st && st.deviceClass), kind: "bool", ha: { device_class: dc } };
      } else {
        const ha = {};
        if (st && st.unit) ha.unit = st.unit;
        if (st && st.deviceClass) ha.device_class = st.deviceClass;
        ha.state_class = "measurement";
        f["number"] = { label: ctx.t("field.value"), kind: "number", ha };
      }
      return f;
    }

    let declaredWithStates = false;
    function declareCatalog() {
      const bs = bindings();
      const ids = cardIds(bs);
      const list = [];
      for (let i = 0; i < bs.length; i++) {
        const b = bs[i];
        if (!b.enabled) continue;   // чекбокс в списке = присутствие в каталоге
        const st = states[b.entities[0].toLowerCase()];
        const kind = autoKind(b, states[b.entities[0].toLowerCase()]);
        list.push({
          id: ids[i],
          label: b.label || (st && st.friendly) || b.entities[0],
          type: kind,
          fields: declaredFields(b, st),
        });
      }
      ctx.cards.declare(list);
    }

    function stateOf(entity) { return states[entity.toLowerCase()] || null; }

    // ---- сущности: объявляем ВСЁ, что знает сервер ----------------------
    //
    // Каталог сервера шире шины: у пользователя 573 сущности против девяти,
    // ради которых заводились карточки. Объявляются все — тогда в пикере видно
    // «найдено», а дробь «публикуется из известно» показывает разницу без
    // единого слова. Значения гонятся только по спросу.

    // Тип определяется по домену и по текущему состоянию, и только ЧЕСТНО:
    // домен switch/binary_sensor даёт булево, разбираемое число — число, всё
    // остальное — строку. Гадать нельзя: объявленный числом текстовый сенсор
    // молча не привяжется к числовому слоту.
    function entityKind(id, st) {
      if (isBoolDomain(id)) return "bool";
      if (st && honestNumber(st.state) !== null) return "number";
      return "string";
    }

    function declareEntities() {
      const out = [];
      for (const id of Object.keys(states)) {
        const st = states[id];
        const dot = id.indexOf(".");
        out.push({
          id: id,
          label: (st && st.friendly) || id,
          kind: entityKind(id, st),
          unit: (st && st.unit) || undefined,
          // Раздел карты — ДОМЕН, он же начало адреса: человек его и так
          // читает. Второй уровень пикера появляется только у источников,
          // которые сами его объявляют, и здесь он есть.
          section: dot > 0 ? id.slice(0, dot) : undefined,
          // Перечень состояний уходит в шину как есть (sdk 7): по нему редактор
          // условия предлагает выбор вместо ввода вслепую.
          states: (st && st.states) || undefined,
          // state_class — счётчик это или показание: по нему Usee считает расход за день.
          ha: st && (st.deviceClass || st.stateClass)
            ? { device_class: st.deviceClass || undefined, state_class: st.stateClass || undefined } : undefined,
          control: controlOf(st),
          // Тот же срок, что у карточек. Без него сущность брала умолчание
          // хоста — 15 с, — а карточка 30: два клока одной и той же величины
          // расходились, и сцена гасила карточку по сущности раньше, чем
          // протухала сама карточка.
          stalenessSec: STALE_SEC,
        });
      }
      ctx.entities.declare(out);
      [controlsChanged, declaredCount] = [false, out.length];
      ctx.log.info("сущностей объявлено: " + out.length);
    }

    // Значения — только спрошенных. Несуществующие у сервера пропускаются
    // молча: спрос мог остаться от сущности, которую в Home Assistant удалили,
    // и ругаться на это в лог каждый такт бесполезно.
    function publishEntities() {
      const want = ctx.entities.demanded();
      if (want.length === 0) return;
      const vals = {};
      for (const raw of want) {
        const id = String(raw).toLowerCase();
        const st = states[id];
        if (!st) continue;
        if (isUnavailable(st.state)) { vals[raw] = null; continue; }
        const kind = entityKind(id, st);
        vals[raw] = kind === "bool" ? boolOf(id, st.state)
                  : kind === "number" ? honestNumber(st.state)
                  : st.state;
        // уровень — рядом со значением (SDK 37); уровня нет (лампа выключена) — Usee помнит прежний
        if (st.level && declaredWithStates)
          ctx.entities.setLevel(id, { on: st.level.on, level: st.level.level ?? undefined, now: st.level.now ?? undefined });
      }
      ctx.entities.setMany(vals);
    }

    // ---- управление с прибора (SDK 37) ----

    ctx.entities.onSet(async ({ id, on, level }) => {
      const e = String(id).toLowerCase(), d = domainOf(e), st = states[e];
      if (!st || !st.level) return { fail: ctx.t("err.cannot", { entity: e }) };
      const [service, data] = serviceOf(d, level, on, st.level);
      await callService(d, service, e, data);
    });

    // ---- прошлое датчика (SDK 37): графику и столбикам своих карточек ----

    const HISTORY_MS = 20000;            // база на карте памяти отвечает не сразу
    const HISTORY_ROWS = 3000;           // строк за раз: песочнице на сообщение — 250 мс
    const HISTORY_PIECES = 12;
    const iso = sec => new Date(sec * 1000).toISOString();

    // Статистика HA (у датчиков с state_class): [[секунда начала, число], …]; pick — какое число строки взять.
    async function statistics(id, from, period, types, pick) {
      const res = await request({ type: "recorder/statistics_during_period", start_time: iso(from), statistic_ids: [id], period, types }, HISTORY_MS);
      return ((res && res[id]) || []).map(r => [Math.round(r.start / 1000), num(pick(r))]).filter(r => r[1] !== null);
    }

    // Смены состояния — кусками от нынешнего времени назад: датчик раз в секунду отдаёт за сутки 86 тысяч строк, а редкий —
    // десяток. Кусок растёт, пока строк мало. shortcut: очень частый датчик без state_class получит не всё окно.
    async function changes(id, from) {
      const out = [];
      let to = now() / 1000, span = 3600, left = HISTORY_PIECES;
      while (left-- > 0 && to > from) {
        const start = Math.max(from, to - span);
        const res = await request({ type: "history/history_during_period", start_time: iso(start), end_time: iso(to), entity_ids: [id],
                                    minimal_response: true, no_attributes: true }, HISTORY_MS);
        const rows = (res && res[id]) || [];
        for (const r of rows) {
          const v = honestNumber(r.s);
          if (v !== null) out.push([Math.max(start, r.lu), v]);
        }
        span = Math.min(span * 8, Math.max(600, span * HISTORY_ROWS / Math.max(1, rows.length)));
        to = start;
      }
      return out;
    }

    ctx.entities.onHistory(async ({ id, from, step, growth }) => {
      const e = String(id).toLowerCase(), st = states[e];
      if (!st) return null;
      if (growth) {
        if (!st.stateClass) return null;
        const change = (since, period) => statistics(e, since, period, ["change"], r => r.change);
        const rows = await change(from, "hour");
        // час HA подводит по его окончании: нынешний (а то и только что кончившийся) — пятиминутками
        const hour = Math.floor(now() / 3600000) * 3600, last = rows.length ? rows[rows.length - 1][0] + 3600 : hour;
        return { growth: rows.concat(await change(Math.max(last, hour - 3600), "5minute")) };
      }
      // средние у HA — за пять минут и за час; окну короче нужны сами смены
      if (st.stateClass && step >= 300) {
        const rows = await statistics(e, from, step >= 3600 ? "hour" : "5minute", ["mean", "state"], r => r.mean ?? r.state);
        if (rows.length) return { means: rows };
      }
      return { changes: await changes(e, from) };
    });

    // ---- контракт значений шины: сырьё .state + честные .number/.is_on ----
    // Никакой коэрции: number публикуется ТОЛЬКО когда состояние честно
    // числовое; is_on — только для булевых доменов по таблице; текстовый сенсор
    // отдаёт лишь .state. Никаких «?? 0».
    function entityDomain(id) { const d = id.indexOf("."); return d > 0 ? id.slice(0, d).toLowerCase() : ""; }

    // домен → множество «включённых» состояний (остальные известные → false)
    const BOOL_ON = {
      binary_sensor: ["on"], switch: ["on"], input_boolean: ["on"], light: ["on"],
      fan: ["on"], automation: ["on"], script: ["on"], remote: ["on"], siren: ["on"],
      humidifier: ["on"], media_player: ["playing", "on"],
      lock: ["locked"], cover: ["open"], garage: ["open"],
      person: ["home"], device_tracker: ["home"], sun: ["above_horizon"],
    };
    function isBoolDomain(id) { return !!BOOL_ON[entityDomain(id)]; }
    function boolOf(id, state) {
      const on = BOOL_ON[entityDomain(id)];
      return on ? on.indexOf(String(state).trim().toLowerCase()) >= 0 : null;
    }
    // всё состояние целиком — число (не «3 lights», не «running»)
    function honestNumber(state) {
      const s = String(state).trim();
      if (s === "") return null;
      const n = Number(s);
      return isFinite(n) ? n : null;
    }
    function rawState(st) { return st && st.state != null ? String(st.state) : ""; }

    // Авто-тип карточки: числовое состояние → gauge (несёт .number), булевое или
    // текстовое → status (несёт .state/.is_on, но НЕ авто-.number). Так карточка
    // не рекламирует .number, которого у неё нет.
    function autoKind(b, st) {
      if (b.card !== "auto") return b.card;
      if (b.entities.length >= 2) return "meters";
      const id = b.entities[0];
      if (entityDomain(id) === "image") return "image";
      if (isBoolDomain(id)) return "status";
      if (st && honestNumber(st.state) !== null) return "gauge";
      return "status";
    }

    // Поля значения по ПЕРВОЙ сущности биндинга: state всегда; число/булево —
    // только честно (и только при доступном состоянии).
    function valueFields(b) {
      const id = b.entities[0];
      const st = stateOf(id);
      const out = { state: rawState(st) };
      if (!st || isUnavailable(st.state)) return out;
      if (isBoolDomain(id)) {
        const on = boolOf(id, st.state);
        if (on !== null) out.is_on = on;
      } else {
        const n = honestNumber(st.state);
        if (n !== null) out.number = n;   // float как есть; округляет устройство
      }
      return out;
    }

    function buildGauge(b) {
      const st = stateOf(b.entities[0]);
      const label = (b.label || (st && st.friendly) || b.entities[0]).toUpperCase();
      const vf = valueFields(b);
      const p = Object.assign({ type: "gauge", label }, vf);
      if (vf.number != null) {
        p.unit = b.unit || (st && st.unit) || "";
        if (b.min != null && b.max != null && b.max > b.min) { p.min = b.min; p.max = b.max; }
      }
      return p;   // без number gauge рисует «—» (unit ставит хост)
    }

    function buildMeters(b) {
      const rows = b.entities.slice(0, 4).map(e => {
        const st = stateOf(e);
        const n = st && !isUnavailable(st.state) ? honestNumber(st.state) : null;
        return {
          label: ((st && st.friendly) || lastSegment(e)).toUpperCase(),
          pct: n === null ? 0 : Math.max(0, Math.min(100, Math.round(n))),
        };
      });
      return Object.assign({ type: "meters", title: b.title || "", rows }, valueFields(b));
    }

    function buildStatus(b) {
      const id = b.entities[0];
      const st = stateOf(id);
      const line1 = (b.label || (st && st.friendly) || id).toUpperCase();
      const vf = valueFields(b);
      if (!st || isUnavailable(st.state))
        return Object.assign({ type: "status", line1, badge: DASH, on: false }, vf);
      const domainBool = isBoolDomain(id) ? boolOf(id, st.state) : null;
      const on = domainBool !== null ? domainBool : isOn(st.state);
      const badge = (b.badgeOn !== null || b.badgeOff !== null)
        ? String(on ? (b.badgeOn ?? "") : (b.badgeOff ?? ""))
        : st.state.toUpperCase();
      // прибор 4.x: включено — плита горит тоном карточки
      return Object.assign({ type: "status", line1, badge, on }, vf);
    }

    function buildImage(b) {
      const id = b.entities[0];
      const st = stateOf(id);
      const u = urls();
      const vf = valueFields(b);
      const offline = !authenticated || !st || isUnavailable(st.state) || !u;
      if (offline) {
        return Object.assign({ type: "image", fit: b.fit, refreshSec: b.refreshSec, offline: true }, vf);
      }
      let url = "";
      let headers = null;
      const pic = st.entityPicture ? String(st.entityPicture).trim() : "";
      const sameOriginPic =
        (pic.startsWith("/") && !pic.startsWith("//"))
          ? u.http + pic
          : (pic.toLowerCase().startsWith(u.http.toLowerCase() + "/") ? pic : "");

      if (entityDomain(id) === "image") {
        // Для домена image.* ходим в /api/image_proxy/<id> с Bearer (не зависит от 5-минутной ротации ?token=),
        // а метка state в query заставляет хост сразу перегрузить картинку при обновлении сущности в HA.
        if (currentAccessToken) {
          const ver = st.state ? "?_=" + encodeURIComponent(String(st.state)) : "";
          url = u.http + "/api/image_proxy/" + encodeURIComponent(id) + ver;
          headers = { Authorization: "Bearer " + currentAccessToken };
        } else if (sameOriginPic) {
          url = sameOriginPic;
        }
      } else if (sameOriginPic) {
        url = cameraSized(sameOriginPic, u.http);
        if (currentAccessToken) headers = { Authorization: "Bearer " + currentAccessToken };
      }

      // Живое видео: пока поток идёт, его кадры заменяют снимок; снимок — заставка до первого кадра и при обрыве.
      const link = streamLinkOf(b);
      if (!url && !link) {
        return Object.assign({ type: "image", fit: b.fit, refreshSec: b.refreshSec, offline: true }, vf);
      }
      const p = Object.assign({ type: "image", url, fit: b.fit, refreshSec: b.refreshSec, offline: false }, vf);
      if (headers) p.headers = headers;
      if (link) {
        const ws = u.ws.replace(/\/api\/websocket$/i, "");
        const at = (linkId) => ws + "/api/webrtc/ws?embed=1&url=" + encodeURIComponent(linkId);
        p.stream = { url: at(link.id), send: STREAM_HELLO };
        if (link.prime && link.prime.ok) p.stream.prime = at(link.prime.id);
      }
      return p;
    }

    // Снимок камеры HA (`/api/camera_proxy/…`) — под ширину CAMERA_SNAPSHOT_WIDTH; прочие картинки того же сервера
    // (`/local/…`, аватары) — как есть: `width` у них ничего не значит. url начинается с base (sameOriginPic).
    function cameraSized(url, base) {
      const path = url.slice(base.length);
      if (!/^\/api\/camera_proxy\//i.test(path) || /[?&]width=/i.test(path)) return url;
      return url + (path.indexOf("?") >= 0 ? "&" : "?") + "width=" + CAMERA_SNAPSHOT_WIDTH;
    }

    // ---- helpers ----

    function isUnavailable(s) {
      return !s || s.toLowerCase() === "unavailable" || s.toLowerCase() === "unknown";
    }
    function isOn(s) { return ON_STATES.indexOf(String(s).trim().toLowerCase()) >= 0; }
    function lastSegment(e) {
      const dot = e.lastIndexOf(".");
      return dot >= 0 ? e.slice(dot + 1) : e;
    }
    function clampInt(v, lo, hi) { return Math.max(lo, Math.min(hi, Math.round(v))); }
    function now() { return Date.now(); }

    function scheduleReconnect() {
      if (stopped || reconnectTimer !== -1) return;
      reconnectTimer = ctx.timers.setTimeout(() => {
        reconnectTimer = -1;
        connect();
      }, backoff);
      backoff = Math.min(RECONNECT_MAX, backoff * 2);
    }

    // heartbeat + rx-watchdog: HA молчит на тихой подписке — пингуем; молчание
    // дольше RX_TIMEOUT_MS означает мёртвую связь → принудительный реконнект.
    pingTimer = ctx.timers.setInterval(() => {
      if (stopped || !sock || !authenticated) return;
      try { sock.send(JSON.stringify({ id: ++cmdId, type: "ping" })); } catch { }
      if (now() - lastRx > RX_TIMEOUT_MS) {
        ctx.log.warn("rx-таймаут — переподключение");
        authenticated = false;
        const s = sock; sock = null;
        generation++;         // колбеки старого сокета больше не считаются
        try { s.close(); } catch { }
        markDisconnected();
        scheduleReconnect();
      }
    }, PING_MS);

    // смена настроек → мгновенный полный reconnect (адрес/токен/подписки)
    ctx.settings.onChange(() => {
      ctx.log.info("настройки изменились — переподключение");
      declaredWithStates = false;
      declareCatalog();
      authenticated = false;
      currentAccessToken = null;
      clearTokenRefresh();
      generation++;
      const s = sock; sock = null;
      if (s) { try { s.close(); } catch { } }
      backoff = RECONNECT_MIN;
      if (reconnectTimer !== -1) { ctx.timers.clear(reconnectTimer); reconnectTimer = -1; }
      for (const k of Object.keys(states)) delete states[k];
      for (const k of Object.keys(badSince)) delete badSince[k];
      connect();
    });

    // Спрос изменился — привязали или сняли адрес. Подписка обязана появиться
    // в момент привязки, иначе карточка откроется пустой до первого значения;
    // поэтому сперва отдаём то, что уже знаем, и только потом просим сервер
    // присылать обновления по новому набору.
    ctx.entities.onDemandChanged(() => {
      publishEntities();
      resubscribe();
    });
    // Кнопку поставили, убрали или сменили ей сущность — подписка и состояния по новому набору (SDK 16).
    ACTIONS.forEach(a => ctx.actions[a].onPlacedChanged(() => { resubscribe(); syncActions(); }));

    declareCatalog();
    syncActions();
    connect();
  },

  deactivate() {
    if (curStop) { curStop(); curStop = null; }
  },
});
