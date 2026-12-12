// MQTT-мост Usee → Home Assistant: экспортирует выбранные в дереве «Источники»
// поля шины значений как MQTT Discovery-сущности одного устройства «Usee».
// КЛЮЧЕВОЙ ИНВАРИАНТ: в этом файле НЕТ ни одного имени чужой карточки — маппинг
// целиком генерик: выбранные источники → каталог шины → discovery из kind и
// ha-метаданных владельца поля. object_id детерминированно из адреса
// (snake_case); коллизия → лог и пропуск; поле без ha-меты → generic sensor.
const KEEPALIVE_SEC = 30;
const RECONCILE_SEC = 30;       // страховочный поллинг каталога (основной триггер — cards-канал)
// MQTT 3.1.1, таблица 3.1: коды отказа CONNACK 1…5 — тексты в locales (ключи connack.<код>, SDK 31)
const CONNACK_REFUSED = { 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 };

// ---- мини-MQTT 3.1.1 поверх ctx.net.tcp (копия шаблонного mqtt.ts) ----

const g_utf8Enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
function utf8(s) {
  s = String(s ?? "");
  if (g_utf8Enc) return g_utf8Enc.encode(s);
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
function utf8decode(a) {
  try {
    if (typeof TextDecoder !== "undefined") return new TextDecoder().decode(a);
  } catch { }
  let s = "";
  for (let i = 0; i < a.length; ) {
    const b = a[i];
    let cp = b;
    if (b < 0x80) { i += 1; }
    else if (b < 0xe0 && i + 1 < a.length) { cp = ((b & 31) << 6) | (a[i + 1] & 63); i += 2; }
    else if (b < 0xf0 && i + 2 < a.length) { cp = ((b & 15) << 12) | ((a[i + 1] & 63) << 6) | (a[i + 2] & 63); i += 3; }
    else if (i + 3 < a.length) { cp = ((b & 7) << 18) | ((a[i + 1] & 63) << 12) | ((a[i + 2] & 63) << 6) | (a[i + 3] & 63); i += 4; }
    else { i += 1; cp = 0xfffd; }
    s += String.fromCodePoint(cp);
  }
  return s;
}
function str16(s) {
  const b = utf8(s);
  return [b.length >> 8, b.length & 255, ...b];
}
function varint(n) {
  const out = [];
  do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; out.push(d); } while (n > 0);
  return out;
}
function frame(type, body) {
  return Uint8Array.from([type, ...varint(body.length), ...body]);
}

function mqttConnect(ctx, o, h) {
  let sock = null, alive = false, closed = false, backoff = 2000;
  let pingTimer = -1, reconnectTimer = -1, packetId = 0, rxBuf = new Uint8Array(0);
  let lost = null;                // потеря нынешнего соединения: один раз на соединение

  function connectPacket() {
    let flags = 0x02;
    const body = [0, 4, 77, 81, 84, 84, 4];
    if (o.will) flags |= 0x04 | (o.will.retain ? 0x20 : 0);
    if (o.username) flags |= 0x80;
    if (o.password) flags |= 0x40;
    body.push(flags, KEEPALIVE_SEC >> 8, KEEPALIVE_SEC & 255);
    body.push(...str16(o.clientId));
    if (o.will) { body.push(...str16(o.will.topic)); body.push(...str16(o.will.payload)); }
    if (o.username) body.push(...str16(o.username));
    if (o.password) body.push(...str16(o.password));
    return frame(0x10, body);
  }

  function open() {
    if (closed) return;
    if (reconnectTimer !== -1) { ctx.timers.clear(reconnectTimer); reconnectTimer = -1; }
    ctx.log.info("mqtt: подключаюсь к " + o.host + ":" + o.port + (o.tls ? " (tls)" : ""));
    let s;
    try { s = ctx.net.tcp(o.host, o.port, { tls: !!o.tls }); }
    catch (e) {
      if (h.onClose) h.onClose(ctx.t("err.no_broker"));
      scheduleReconnect("connect: " + e);
      return;
    }
    sock = s;
    rxBuf = new Uint8Array(0);
    s.on("data", chunk => onData(chunk));
    // Брокер, отказав, закрывает соединение и сам: событие close может прийти и сразу за CONNACK, и
    // никогда (сокет, закрытый изнутри, его не присылает). Отказ и close — одна потеря, не две:
    // два переподключения подряд выбивали бы друг друга одним client id.
    let done = false;
    lost = (why, status) => {
      if (done || closed) return;
      done = true;
      alive = false;
      if (pingTimer !== -1) { ctx.timers.clear(pingTimer); pingTimer = -1; }
      if (h.onClose) h.onClose(status || ctx.t("err.no_broker"));
      scheduleReconnect(why);
    };
    s.on("close", lost);
    s.write(connectPacket());
  }

  function scheduleReconnect(why) {
    if (closed) return;
    ctx.log.info("mqtt: реконнект через " + backoff + " мс (" + why + ")");
    if (reconnectTimer !== -1) { ctx.timers.clear(reconnectTimer); reconnectTimer = -1; }
    reconnectTimer = ctx.timers.setTimeout(() => {
      reconnectTimer = -1;
      open();
    }, backoff);
    backoff = Math.min(backoff * 2, 60000);
  }

  function onData(chunk) {
    const next = new Uint8Array(rxBuf.length + chunk.length);
    next.set(rxBuf, 0); next.set(chunk, rxBuf.length);
    rxBuf = next;
    for (;;) {
      if (rxBuf.length < 2) return;
      let len = 0, mult = 1, i = 1;
      for (;;) {
        if (i >= rxBuf.length) return;
        const d = rxBuf[i++];
        len += (d & 127) * mult;
        if ((d & 128) === 0) break;
        mult *= 128;
      }
      if (rxBuf.length < i + len) return;
      const type = rxBuf[0] >> 4, flags = rxBuf[0] & 15;
      const body = rxBuf.subarray(i, i + len);
      rxBuf = rxBuf.slice(i + len);
      onPacket(type, flags, body);
    }
  }

  function onPacket(type, flags, body) {
    if (type === 2) {
      if (body[1] !== 0) {
        ctx.log.error("mqtt: CONNACK rc=" + body[1]);
        const refused = lost;
        sock.close();
        refused("CONNACK rc=" + body[1], ctx.t("err.refused", { why: CONNACK_REFUSED[body[1]] ? ctx.t("connack." + body[1]) : ctx.t("err.code", { code: body[1] }) }));
        return;
      }
      alive = true;
      backoff = 2000;
      if (pingTimer !== -1) { ctx.timers.clear(pingTimer); pingTimer = -1; }
      pingTimer = ctx.timers.setInterval(() => {
        try { if (alive) sock.write(Uint8Array.from([0xc0, 0])); } catch { }
      }, KEEPALIVE_SEC * 1000);
      if (h.onConnect) h.onConnect();
      return;
    }
    if (type === 3) {
      const qos = (flags >> 1) & 3;
      const tlen = (body[0] << 8) | body[1];
      const topic = utf8decode(body.subarray(2, 2 + tlen));
      let at = 2 + tlen;
      if (qos > 0) {
        const pid = (body[at] << 8) | body[at + 1];
        at += 2;
        sock.write(frame(0x40, [pid >> 8, pid & 255]));
      }
      if (h.onMessage) h.onMessage(topic, utf8decode(body.subarray(at)));
    }
  }

  open();

  return {
    publish(topic, payload, opts) {
      if (!alive) return;
      const qos = (opts && opts.qos) || 0;
      const body = [...str16(topic)];
      if (qos > 0) {
        packetId = (packetId % 65535) + 1;
        body.push(packetId >> 8, packetId & 255);
      }
      body.push(...utf8(payload));
      sock.write(frame(0x30 | (qos << 1) | (opts && opts.retain ? 1 : 0), body));
    },
    subscribe(filter) {
      if (!alive) return;
      packetId = (packetId % 65535) + 1;
      sock.write(frame(0x82, [packetId >> 8, packetId & 255, ...str16(filter), 0]));
    },
    connected: () => alive,
    close() {
      closed = true;
      if (pingTimer !== -1) { ctx.timers.clear(pingTimer); pingTimer = -1; }
      if (reconnectTimer !== -1) { ctx.timers.clear(reconnectTimer); reconnectTimer = -1; }
      try { if (alive) sock.write(Uint8Array.from([0xe0, 0])); } catch { }
      try { if (sock) sock.close(); } catch { }
    },
  };
}

// ---- сам мост ----

// модульный скоуп: deactivate() должен дотянуться до соединения и опубликованных
// сущностей для best-effort очистки («Очистить сущности при выключении»)
let g_ctx = null;
let g_mqtt = null;
let g_published = {};
let g_mid = "";

definePlugin({
  activate(ctx) {
    g_ctx = ctx;
    // стабильный client id устройства
    let mid = ctx.storage.get("machineId");
    if (!mid) {
      mid = "";
      for (let i = 0; i < 12; i++) mid += "0123456789abcdef"[Math.floor(Math.random() * 16)];
      ctx.storage.set("machineId", mid);
    }
    g_mid = mid;
    const availTopic = "usee/" + mid + "/availability";

    let mqtt = null;
    // object_id → address: всё, о чём знает HA. ПЕРСИСТЕНТНО (storage) — иначе
    // снятая галка/рестарт агента потеряли бы, кому слать пустой retained.
    const published = g_published = (ctx.storage.get("published") || {});
    const lastSent = {};           // object_id → тик последней публикации значения
    const throttled = {};          // object_id → таймер trailing-публикации
    const lastValue = {};          // address → последний TypedValue
    const entityAvail = {};        // object_id → "online"|"offline"
    // Подписку на адрес снять нельзя, поэтому она одна на адрес на всю жизнь экземпляра, а куда идёт
    // значение, решает routes: снятый с выбора адрес просто перестаёт находиться. Новая подписка на тот
    // же адрес дублировала бы каждую публикацию.
    const routes = {};             // address → { e, obj } выбранных сейчас
    const subscribed = {};         // address → подписка есть
    const knownCards = {};         // ключ карточки → она есть (cards-канал)
    const warnedMissing = {};      // s → уже предупредили в логе

    const TOASTS_ADDRESS = "sys.toasts";

    function snake(address) {
      const s = String(address ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      if (s) return s;
      let h = 0;
      for (let i = 0; i < address.length; i++) h = ((h << 5) - h + address.charCodeAt(i)) | 0;
      return "ent_" + (h >>> 0).toString(16);
    }

    // Выбранное → { object_id → каталожная запись }; коллизии object_id
    // пропускаются с внятной ошибкой в лог.
    //
    // РАНЬШЕ строка настройки имела ДВА смысла: адрес поля либо ключ карточки,
    // и второй разворачивался в «набор по умолчанию» — одно привилегированное
    // поле триады (number → is_on → state) плюс поля с ha-метой. Ухищрение
    // существовало потому, что карточка разворачивалась в несколько адресов, из
    // которых настоящим значением было одно.
    //
    // После развязки одна сущность — одно значение, разворачивать нечего:
    // настройка хранит ровно адреса. Строка, которой нет в каталоге, — не
    // «карточка целиком», а исчезнувшая сущность, и о ней говорится вслух.
    function desiredEntities() {
      const rawSources = ctx.settings.get("sources");
      const sources = Array.isArray(rawSources) ? rawSources : [];
      // Только выбранные адреса: весь каталог — это ещё и все сущности сервера Home Assistant, тысячи
      // записей на каждый проход. Агент, который аргумента не знает, отдаёт весь: код ниже верен и так.
      const cat = ctx.data.catalog(sources);
      const byAddress = {};
      for (const e of cat) byAddress[e.address] = e;
      const wanted = [];
      for (const s of sources) {
        if (byAddress[s]) {
          wanted.push(byAddress[s]);
          delete warnedMissing[s];
        } else if (!warnedMissing[s]) {
          warnedMissing[s] = true;
          ctx.log.warn("источник «" + s + "» больше не существует — пропущен");
        }
      }
      const out = {};
      for (const e of wanted) {
        const obj = snake(e.address);
        if (out[obj] && out[obj].address !== e.address) {
          ctx.log.error("коллизия object_id «" + obj + "»: " + out[obj].address + " и " +
                        e.address + " — вторая сущность пропущена");
          continue;
        }
        out[obj] = e;
      }
      return out;
    }

    function componentOf(e) {
      if (e.ha && e.ha.component) return e.ha.component;
      if (e.kind === "bool") return "binary_sensor";
      if (e.kind === "event") return "event";
      return "sensor";
    }

    function configTopic(e, obj) {
      return "homeassistant/" + componentOf(e) + "/usee_" + mid + "/" + obj + "/config";
    }

    function discoveryConfig(e, obj) {
      const cfg = {
        name: e.label,
        unique_id: "usee_" + mid + "_" + obj,
        state_topic: "usee/" + mid + "/" + obj + "/state",
        availability: [
          { topic: availTopic },
          { topic: "usee/" + mid + "/" + obj + "/availability" },
        ],
        availability_mode: "all",
        device: {
          identifiers: ["usee-" + mid],
          name: String(ctx.settings.get("deviceName") || "Usee"),
          manufacturer: "Usee",
          sw_version: ctx.agent.version,
        },
      };
      const comp = componentOf(e);
      if (e.ha && e.ha.device_class) cfg.device_class = e.ha.device_class;
      if (comp === "sensor") {
        if (e.unit) cfg.unit_of_measurement = e.unit;
        if (e.ha && e.ha.state_class) cfg.state_class = e.ha.state_class;
      }
      if (comp === "binary_sensor") { cfg.payload_on = "ON"; cfg.payload_off = "OFF"; }
      if (comp === "event") {
        cfg.event_types = (e.ha && e.ha.event_types) || ["notice", "done", "critical", "achievement"];
        delete cfg.availability;            // событийная сущность живёт от device-availability
        delete cfg.availability_mode;
        cfg.availability = [{ topic: availTopic }];
      }
      return cfg;
    }

    // Единицы, где дробная часть шума не несёт — округляем до целого; иначе
    // публикуем с точностью до 2 знаков (0.8 не превращаем в 1).
    const COARSE_UNITS = { "%": 1, "°c": 1, "c": 1, "w": 1, "min": 1, "мин": 1 };
    function fmtNumber(e, num) {
      if (typeof e.precision === "number" && e.precision >= 0) {
        const factor = Math.pow(10, Math.min(6, e.precision));
        return String(Math.round(num * factor) / factor);
      }
      const u = e.unit ? String(e.unit).trim().toLowerCase() : "";
      if (COARSE_UNITS[u]) return String(Math.round(num));
      return String(Math.round(num * 100) / 100);   // до 2 знаков, без хвостовых нулей
    }
    function stateOf(e, v) {
      if (v.state !== "ok") return null;
      if (e.kind === "bool") return v.value ? "ON" : "OFF";
      if (e.kind === "number") {
        const num = Number(v.value);
        if (!Number.isFinite(num)) return null;
        return fmtNumber(e, num);
      }
      if (v.value === null || v.value === undefined) return null;
      return String(v.value);
    }

    // публикация значения с троттлингом minIntervalSec на сущность:
    // bool — немедленно; числа/строки — не чаще интервала, trailing-таймер
    // доносит последнее значение серии
    function publishValue(e, obj, v) {
      lastValue[e.address] = v;
      if (!mqtt || !mqtt.connected()) return;

      const avail = v.state === "ok" ? "online" : "offline";
      if (entityAvail[obj] !== avail) {
        entityAvail[obj] = avail;
        mqtt.publish("usee/" + mid + "/" + obj + "/availability", avail);
      }
      const state = stateOf(e, v);
      if (state === null) return;

      const rawInterval = ctx.settings.get("minIntervalSec");
      const sec = rawInterval !== undefined && rawInterval !== null && rawInterval !== "" ? Number(rawInterval) : 2;
      const minMs = Math.max(0, isNaN(sec) ? 2000 : sec * 1000);
      const now = Date.now();
      const immediate = e.kind === "bool" || e.kind === "event";
      if (immediate || !lastSent[obj] || now - lastSent[obj] >= minMs) {
        lastSent[obj] = now;
        mqtt.publish("usee/" + mid + "/" + obj + "/state", state);
        return;
      }
      if (throttled[obj]) return;                       // trailing уже взведён
      throttled[obj] = ctx.timers.setTimeout(() => {
        delete throttled[obj];
        if (!published[obj]) return;
        const cur = lastValue[e.address];
        const st = cur && stateOf(e, cur);
        if (st !== null && mqtt && mqtt.connected()) {
          lastSent[obj] = Date.now();
          mqtt.publish("usee/" + mid + "/" + obj + "/state", st);
        }
      }, Math.max(50, minMs - (now - lastSent[obj])));
    }

    // реконсиляция: желаемое (выбор ∩ каталог) против опубликованного;
    // новым — retained-конфиг + подписка, исчезнувшим — ПУСТОЙ retained
    // (штатное удаление сущности по доке HA)
    function reconcile(forceConfigs) {
      if (!mqtt || !mqtt.connected()) return null;
      const desired = desiredEntities();
      let changed = false;

      for (const obj of Object.keys(published))
        if (!desired[obj]) {
          const e = { address: published[obj], kind: "", ha: null };
          // компонент вычислить нельзя (записи нет в каталоге) — чистим все три
          for (const comp of ["sensor", "binary_sensor", "event"])
            mqtt.publish("homeassistant/" + comp + "/usee_" + mid + "/" + obj + "/config", "", { retain: true, qos: 1 });
          if (throttled[obj]) {
            ctx.timers.clear(throttled[obj]);
            delete throttled[obj];
          }
          delete lastSent[obj];
          delete published[obj];
          delete entityAvail[obj];
          changed = true;
        }

      for (const obj of Object.keys(desired)) {
        const e = desired[obj];
        if (!forceConfigs && published[obj] === e.address) continue;
        mqtt.publish(configTopic(e, obj), JSON.stringify(discoveryConfig(e, obj)), { retain: true, qos: 1 });
        if (published[obj] !== e.address) changed = true;
        published[obj] = e.address;
        if (forceConfigs) {
          if (throttled[obj]) { ctx.timers.clear(throttled[obj]); delete throttled[obj]; }
          lastSent[obj] = 0;
        }
        const v = lastValue[e.address];
        if (v) { entityAvail[obj] = null; publishValue(e, obj, v); }
      }
      // Запись на диск со сбросом может стоять и 200 мс, и секунды: только когда есть что записать.
      if (changed) ctx.storage.set("published", published);

      for (const address of Object.keys(routes)) delete routes[address];
      const fresh = [];
      for (const obj of Object.keys(desired)) {
        const e = desired[obj];
        if (e.kind === "event") continue;
        routes[e.address] = { e, obj };
        if (!subscribed[e.address]) { subscribed[e.address] = true; fresh.push(e.address); }
      }
      if (fresh.length > 0)
        ctx.data.values.subscribe(fresh, (address, v) => {
          lastValue[address] = v;
          const hit = routes[address];
          if (hit) publishValue(hit.e, hit.obj, v);
        });
      ctx.status.set("ok", ctx.t("status.entities", { n: Object.keys(published).length }));
      return desired;
    }

    function connect() {
      const host = String(ctx.settings.get("host") || "");
      if (host.length === 0) { ctx.status.set("warn", ctx.t("err.no_host")); return; }
      ctx.log.info("mqtt: старт, host=" + host + " sources=" + JSON.stringify(ctx.settings.get("sources") || []));
      mqtt = g_mqtt = mqttConnect(ctx, {
        host,
        port: Math.max(1, Math.min(65535, Number(ctx.settings.get("port")) || 1883)),
        tls: !!ctx.settings.get("tls"),
        clientId: "usee-" + mid,
        username: String(ctx.settings.get("username") || "") || undefined,
        password: String(ctx.settings.get("password") || "") || undefined,
        will: { topic: availTopic, payload: "offline", retain: true },
      }, {
        onConnect() {
          ctx.log.info("mqtt: подключено");
          mqtt.publish(availTopic, "online", { retain: true });
          // Birth-сообщение HA: рестарт Home Assistant → переиздать discovery
          mqtt.subscribe("homeassistant/status");
          reconcile(true);   // force: конфиги заново, ушедшие — пустой retained
        },
        onMessage(topic, payload) {
          if (topic === "homeassistant/status" && payload === "online") {
            ctx.log.info("mqtt: HA перезапустился — переиздаю discovery");
            reconcile(true);
          }
        },
        onClose(status) { ctx.status.set("warn", status); },
      });
    }

    // тосты → event-сущность немедленно (если выбрана в дереве). object_id
    // считается тем же snake() от адреса, что и у остальных: имя, записанное
    // здесь отдельной строкой, разъехалось бы с адресом при первом же его
    // изменении — и разъехалось, когда встроенные сущности переехали под `sys`.
    ctx.data.toasts.subscribe(t => {
      const obj = snake(TOASTS_ADDRESS);
      if (!published[obj] || !mqtt || !mqtt.connected()) return;
      mqtt.publish("usee/" + mid + "/" + obj + "/state",
                   JSON.stringify({ event_type: t.type, title: t.title, message: t.message }));
    });

    // триггер реконсиляции: появление/исчезновение карточек (установка и
    // удаление плагинов-источников) + страховочный таймер. Новое значение знакомой карточки состав
    // каталога не меняет, а приходит по нескольку раз в секунду.
    ctx.data.cards.subscribe(["*"], card => {
      const there = card.state !== "missing";
      if (there === !!knownCards[card.key]) return;
      if (there) knownCards[card.key] = true; else delete knownCards[card.key];
      reconcile();
    });
    ctx.timers.setInterval(reconcile, RECONCILE_SEC * 1000);

    ctx.settings.onChange(() => {
      if (mqtt) mqtt.close();
      connect();                      // published НЕ трогаем: reconcile сам чистит ушедшее
    });

    connect();
  },

  deactivate() {
    // best-effort: до Cleanup хоста соединение ещё живо. «Очистить сущности
    // при выключении» — пустые retained-конфиги (штатное удаление в HA);
    // в любом случае устройство помечается offline.
    try {
      if (!g_mqtt || !g_mqtt.connected()) return;
      if (g_ctx && g_ctx.settings.get("cleanOnDisable")) {
        for (const obj of Object.keys(g_published))
          for (const comp of ["sensor", "binary_sensor", "event"])
            g_mqtt.publish("homeassistant/" + comp + "/usee_" + g_mid + "/" + obj + "/config", "",
                           { retain: true });
      }
      g_mqtt.publish("usee/" + g_mid + "/availability", "offline", { retain: true });
    } catch (e) { /* закрытие не должно ронять остановку */ }
    g_mqtt = null;
    g_ctx = null;
    g_published = {};
  },
});
