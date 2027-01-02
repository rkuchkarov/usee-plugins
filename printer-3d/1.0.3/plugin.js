// 3D-принтер Bambu Lab на экране: ход печати по слоям, температуры, свет, уведомления.
// Связь — прямо с принтером по домашней сети: MQTT поверх TLS, порт 8883, вход «bblp» с кодом доступа. Облако не нужно и не
// отключается. Принтер отдаёт только показания и слушается только света: пауза и нагрев чужим программам закрыты прошивкой.
const PORT = 8883;
const USER = "bblp";
const KEEPALIVE_SEC = 30;
const SILENCE_MS = 75000;            // ни байта дольше двух пингов — связи нет, хотя сокет молчит (выключили из розетки)
const STABLE_MS = 60000;             // связь, прожившая столько, — настоящая: следующая пауза снова короткая
const RETRY_MIN = 2000, RETRY_MAX = 60000;
const OFFLINE_MS = 45000;            // короткий обрыв карточек не трогает
const TICK_MS = 30000;
const STALE_SEC = 120;
const DONE_HOLD_MS = 30 * 60000;     // готовая печать стоит на карточке полчаса, потом место уступает
const SETTLE_MS = 3000;              // причина паузы и отмены приходит отдельным сообщением, до или после состояния
const LIGHT_WAIT_MS = 4000;
const FILES_PORT = 990;              // карта принтера: FTP поверх TLS, вход тот же
const CAM_PORT = 6000, CAM_HEADER = 16;   // камера A1 и P1: TLS, вход 80 байт, дальше кадры JPEG (docs: OpenBambuAPI, video.md)
const MODEL_TRIES = 3, MODEL_RETRY_MS = 60000;
const CANCELED = 0x0300400C;         // print_error «печать отменена» — не ошибка
const NOZZLE_MAX = 300, BED_MAX = 120;   // шкала полос, °C

// Корни доверия изготовителя: сертификат принтера выпущен ими и назван серийным номером. Взяты из Bambu Studio
// (resources/cert/printer.cer): BBL CA2 RSA, BBL CA2 ECC, BBL CA.
const BAMBU_CA = `
-----BEGIN CERTIFICATE-----
MIIFfzCCA2egAwIBAgIUXtzR6tRiL/RHBRXOoyFU0+XrliowDQYJKoZIhvcNAQEL
BQAwRjELMAkGA1UEBhMCQ04xITAfBgNVBAoMGEJCTCBUZWNobm9sb2dpZXMgQ28u
IEx0ZDEUMBIGA1UEAwwLQkJMIENBMiBSU0EwIBcNMjUwNjE3MDEzODA4WhgPMjA1
MDA2MTcwMTM4MDhaMEYxCzAJBgNVBAYTAkNOMSEwHwYDVQQKDBhCQkwgVGVjaG5v
bG9naWVzIENvLiBMdGQxFDASBgNVBAMMC0JCTCBDQTIgUlNBMIICIjANBgkqhkiG
9w0BAQEFAAOCAg8AMIICCgKCAgEAo4550G4c42gTKzQqixwKT089RizIdZpyOcGA
679rPaOdWsMqVwnYPP2FpMqXKkjFbedE+SpGloi2NKCuiPNVRbq9PHOOZwTs7YLo
bOwf53FJuO6vRFpzFfX1tlc9zlFqJvZnYO9NgHpMysidocWcgrDN/SIDywgPB5CV
bYg3Vvzua9fwZx9e5KT9xd5IpTqdTrWS47jQOVKLhdQCbJFIlMrblOwLBAx+fHok
wqh6tkI6Ktuyyjw8Dysebi1ndWjKtZ2mW47r8xZ/J+z3EZqcyJMY6MRtx/zb1jBF
uHtkjrb5Kv1DMzSKlkaNJIbvC+Mk+hI97W+SjLSRuIdC7+oJUzWaSzgu9cjXCVfm
q8t4IL/35hP69PK95LgLectIrP96CYAT/aVMG19FrFW0QWEyfT+kzG4jkumfPbHq
Y2nNkEN0+tjj3h4WdzrWgQEojK/lhfcRFVkts74+aZoMpQP+vmL17CKmSzXk5o/e
K21xgxJdzMbdztfTpibiXk0abfOpN+1VR+3NYa+bROAKNyGaReEGsyW2bjcjNx51
5Vqzj3SVxhMSp5vfF9E4A1jE99M/l9jQDM6RzkT0lMccGAd5tUSdNvDlrqtQaQiK
v/ZsXPgXLTWfOpvaLNEgwdMgZMuhjpkwvAZyoYfeF9kyydjDh7bvrX//cz/VopAU
lxUtQtMCAwEAAaNjMGEwHQYDVR0OBBYEFNVJgQad1sNTN0jxVkwbJ/XM1an1MB8G
A1UdIwQYMBaAFNVJgQad1sNTN0jxVkwbJ/XM1an1MA8GA1UdEwEB/wQFMAMBAf8w
DgYDVR0PAQH/BAQDAgEGMA0GCSqGSIb3DQEBCwUAA4ICAQBFZDKMJfp/N4gBeFHh
MiFehaUyMS6e9mzrTfMLJLJoj6Jopa9V9jIfcCEBGZuRThqFcATV+UdFHSINpUcH
upcCYnazTRC4dn1hnxnQ1ojQcHxdGp9xGw/YclAKD97d8bPShfBMT1to9zbMK7T5
L8zgqg01YIOKjQk0Hcd0+0iUr6m8zQ5P8Rl3QXqAyeWgqmYQrrjTWwPsgdfHNXKX
vDrx7/cqry5lKU802hUplKMBxelv4W8407Ytj1lfJOwvxqxxsFU5jSwcUG3zo2vk
QtjRs8m5BKup5K1OPYkkPu7Ld89X0XpU073/dNDG11uxb1eDKrtNP6vZuZjNE2Pq
8HCoI1EtP+ItyqtUMvHi6Z2zsmlA25broVioeUKxjlIecpQ9JR/FhDu9CWNF/nDW
LSORNaMMzgsMSzI+HCiUhqN+qMIvVP6rzGTJzwqz/lc5Lf+ZPCnGA9WJTT4uPIhf
ufbZmnUJ35WuWKHxovDsqBh88zQ9sZ+ei4Hi4vVzOhUgfG3aLoSQEYqRoqaboANh
wCwzyuW2Rv54u5QSBbd6Gx1OpvsWmLPWd2/iL2kISl5wfmLGVydvSJa+rbOfuAy7
ycVQacVDQCAnbhoVrQy7+454QsKSW3ZV6BcyRrorewCyCYgd7nyxflxHZTBEykXX
haGNe/KFNvJBMOIuIUzknRRmiQ==
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIB8zCCAZmgAwIBAgIUe61jGQ4RzIC8k+sNuqbI/CaNqPIwCgYIKoZIzj0EAwIw
RjELMAkGA1UEBhMCQ04xITAfBgNVBAoMGEJCTCBUZWNobm9sb2dpZXMgQ28uIEx0
ZDEUMBIGA1UEAwwLQkJMIENBMiBFQ0MwIBcNMjUwNjE3MDEzODM1WhgPMjA1MDA2
MTcwMTM4MzVaMEYxCzAJBgNVBAYTAkNOMSEwHwYDVQQKDBhCQkwgVGVjaG5vbG9n
aWVzIENvLiBMdGQxFDASBgNVBAMMC0JCTCBDQTIgRUNDMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEpKTF7wRSty4DXpGJzgCPwRh8ghLlxUC3qJbyEgLqTvJgbiwY
APPHK7kVbVmerkqhHOT4QeWRlTG3dOQGLA2VpaNjMGEwHQYDVR0OBBYEFKuRpsjY
REOyIKH7HwOE6jhGBd6NMB8GA1UdIwQYMBaAFKuRpsjYREOyIKH7HwOE6jhGBd6N
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMCA0gA
MEUCIErBiUm3VdtP3rz4kb8aLpI5p+BzL7M9vElBGWWJxpHMAiEA3r5tJWVGwuxi
YCrB1c40KYFRFyahGrhOJZAj/YhRdnU=
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIDZTCCAk2gAwIBAgIUV1FckwXElyek1onFnQ9kL7Bk4N8wDQYJKoZIhvcNAQEL
BQAwQjELMAkGA1UEBhMCQ04xIjAgBgNVBAoMGUJCTCBUZWNobm9sb2dpZXMgQ28u
LCBMdGQxDzANBgNVBAMMBkJCTCBDQTAeFw0yMjA0MDQwMzQyMTFaFw0zMjA0MDEw
MzQyMTFaMEIxCzAJBgNVBAYTAkNOMSIwIAYDVQQKDBlCQkwgVGVjaG5vbG9naWVz
IENvLiwgTHRkMQ8wDQYDVQQDDAZCQkwgQ0EwggEiMA0GCSqGSIb3DQEBAQUAA4IB
DwAwggEKAoIBAQDL3pnDdxGOk5Z6vugiT4dpM0ju+3Xatxz09UY7mbj4tkIdby4H
oeEdiYSZjc5LJngJuCHwtEbBJt1BriRdSVrF6M9D2UaBDyamEo0dxwSaVxZiDVWC
eeCPdELpFZdEhSNTaT4O7zgvcnFsfHMa/0vMAkvE7i0qp3mjEzYLfz60axcDoJLk
p7n6xKXI+cJbA4IlToFjpSldPmC+ynOo7YAOsXt7AYKY6Glz0BwUVzSJxU+/+VFy
/QrmYGNwlrQtdREHeRi0SNK32x1+bOndfJP0sojuIrDjKsdCLye5CSZIvqnbowwW
1jRwZgTBR29Zp2nzCoxJYcU9TSQp/4KZuWNVAgMBAAGjUzBRMB0GA1UdDgQWBBSP
NEJo3GdOj8QinsV8SeWr3US+HjAfBgNVHSMEGDAWgBSPNEJo3GdOj8QinsV8SeWr
3US+HjAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUAA4IBAQABlBIT5ZeG
fgcK1LOh1CN9sTzxMCLbtTPFF1NGGA13mApu6j1h5YELbSKcUqfXzMnVeAb06Htu
3CoCoe+wj7LONTFO++vBm2/if6Jt/DUw1CAEcNyqeh6ES0NX8LJRVSe0qdTxPJuA
BdOoo96iX89rRPoxeed1cpq5hZwbeka3+CJGV76itWp35Up5rmmUqrlyQOr/Wax6
itosIzG0MfhgUzU51A2P/hSnD3NDMXv+wUY/AvqgIL7u7fbDKnku1GzEKIkfH8hm
Rs6d8SCU89xyrwzQ0PR853irHas3WrHVqab3P+qNwR0YirL0Qk7Xt/q3O1griNg2
Blbjg3obpHo9
-----END CERTIFICATE-----
`;

const KEYS = ["gcode_state", "mc_percent", "mc_remaining_time", "layer_num", "total_layer_num", "nozzle_temper",
  "nozzle_target_temper", "bed_temper", "bed_target_temper", "print_error", "stg_cur", "subtask_name",
  "gcode_file"];

// Этап словами (stg_cur): что принтер делает, пока не печатает. Нет в таблице — этап не называем.
const STAGES = {
  1: "level", 40: "level", 47: "level", 48: "level", 2: "heat_bed", 54: "heat_bed", 7: "heat_nozzle", 64: "heat_nozzle",
  4: "filament", 22: "filament", 24: "filament", 77: "filament", 3: "calibrate", 8: "calibrate", 19: "calibrate",
  25: "calibrate", 10: "first_layer", 13: "homing", 14: "clean",
};
// Паузы, которые поставил не человек: принтер ждёт помощи.
const STUCK = new Set([6, 17, 20, 21, 23, 26, 27, 28, 32, 33, 34, 35]);
const ACTIVE = { INIT: "prepare", PREPARE: "prepare", SLICING: "prepare", RUNNING: "print", PAUSE: "pause" };

// ---- мини-MQTT 3.1.1 поверх ctx.net.tcp ----

const enc = new TextEncoder(), dec = new TextDecoder();
function str16(s) { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; }
function frame(type, body) {
  const len = [];
  let n = body.length;
  do { let d = n % 128; n = Math.floor(n / 128); if (n > 0) d |= 128; len.push(d); } while (n > 0);
  return Uint8Array.from([type, ...len, ...body]);
}

// h: onUp(), onMessage(text), onDown(why) — why: "code" | "serial" | "cert" | "link"
function connect(ctx, o, h) {
  let sock = null, up = false, closed = false, retry = RETRY_MIN, upAt = 0, lastRx = 0, rx = new Uint8Array(0);
  let pinger = -1;

  function down(s, why, detail) {
    if (closed || s !== sock) return;          // отказ и закрытие того же сокета — одна потеря
    sock = null;
    if (pinger !== -1) { clearInterval(pinger); pinger = -1; }
    try { if (s) s.close(); } catch { }
    if (up && Date.now() - upAt > STABLE_MS) retry = RETRY_MIN;
    if (why !== "link") retry = RETRY_MAX;     // неверный код или номер сами не исправятся
    up = false;
    ctx.log.info("принтер: связи нет (" + detail + "), повтор через " + retry / 1000 + " с");
    h.onDown(why);
    setTimeout(open, retry);
    retry = Math.min(retry * 2, RETRY_MAX);
  }

  function open() {
    if (closed) return;
    let s;
    try { s = ctx.net.tcp(o.host, PORT, { tls: { ca: BAMBU_CA, name: o.serial } }); }
    catch (e) {
      const text = String(e);
      down(null, /NameMismatch/.test(text) ? "serial" : /certificate/i.test(text) ? "cert" : "link", text);
      return;
    }
    sock = s;
    rx = new Uint8Array(0);
    lastRx = Date.now();
    s.on("data", chunk => { if (s === sock) onData(s, chunk); });
    s.on("close", why => down(s, "link", why));
    s.write(frame(0x10, [0, 4, 77, 81, 84, 84, 4, 0xc2, 0, KEEPALIVE_SEC, ...str16(o.clientId), ...str16(USER), ...str16(o.code)]));
    // и до ответа на вход: принтер, принявший соединение и замолчавший, — тоже потеря
    pinger = setInterval(() => {
      if (Date.now() - lastRx > SILENCE_MS) down(s, "link", "молчит");
      else if (up) s.write(Uint8Array.from([0xc0, 0]));
    }, KEEPALIVE_SEC * 1000);
  }

  function onData(s, chunk) {
    lastRx = Date.now();
    const next = new Uint8Array(rx.length + chunk.length);
    next.set(rx, 0); next.set(chunk, rx.length);
    rx = next;
    while (s === sock && rx.length >= 2) {
      let len = 0, mult = 1, i = 1, more = true;
      while (more) {
        if (i >= rx.length) return;
        const d = rx[i++];
        len += (d & 127) * mult;
        mult *= 128;
        more = (d & 128) !== 0;
      }
      if (rx.length < i + len) return;
      const type = rx[0] >> 4, qos = (rx[0] >> 1) & 3, body = rx.slice(i, i + len);
      rx = rx.slice(i + len);
      if (type === 2) {
        if (body[1] !== 0) { down(s, body[1] === 4 || body[1] === 5 ? "code" : "link", "CONNACK " + body[1]); return; }
        up = true;
        upAt = Date.now();
        s.write(frame(0x82, [0, 1, ...str16("device/" + o.serial + "/report"), 0]));
        h.onUp();
      } else if (type === 3) {
        const at = 2 + ((body[0] << 8) | body[1]);
        if (qos > 0) s.write(frame(0x40, [body[at], body[at + 1]]));
        h.onMessage(dec.decode(body.slice(at + (qos > 0 ? 2 : 0))));
      }
    }
  }

  setTimeout(open, 0);                         // не в activate: соединение ждёт до 12 с
  return {
    up: () => up,
    send(msg) { return up && sock.write(frame(0x30, [...str16("device/" + o.serial + "/request"), ...enc.encode(JSON.stringify(msg))])); },
    close() { closed = true; try { if (sock) { sock.write(Uint8Array.from([0xe0, 0])); sock.close(); } } catch { } },
  };
}

const num = v => { const n = typeof v === "string" && v !== "" ? Number(v) : v; return typeof n === "number" && isFinite(n) ? n : null; };
/** «0300-8004» — так ошибку называют экран принтера и справка Bambu. */
const errCode = n => { const h = (n >>> 0).toString(16).toUpperCase().padStart(8, "0"); return h.slice(0, 4) + "-" + h.slice(4); };

/** Вход камеры: 0x40, 0x3000, два нуля (по 4 байта, младший первым), имя и код — по 32 байта. */
function camHello(code) {
  const b = new Uint8Array(80);
  b[0] = 0x40;
  b[5] = 0x30;
  b.set(enc.encode(USER), 16);
  b.set(enc.encode(code).slice(0, 32), 48);
  return b;
}

// ---- деталь из файла печати ----

const baseName = path => String(path || "").split("/").pop().replace(/(\.gcode)?\.3mf$|\.gcode$/i, "").trim().toLowerCase();

// Файлы печати на карте, от вероятного к прочим: названный как печать, затем самый свежий — имя принтер иногда меняет.
// Тот ли файл, решает число слоёв.
async function printFiles(ftp, job, gcode) {
  /** @type {any[]} */
  const all = [];
  let fail = null, ok = false;
  for (const dir of ["/cache/", "/"]) {        // у A1 печати лежат в cache, у других моделей — и в корне
    try {
      for (const f of await ftp.list(dir)) if (/\.3mf$|\.gcode$/i.test(f.name)) all.push({ path: dir + f.name, key: baseName(f.name), at: f.at || 0 });
      ok = true;
    } catch (e) { fail = e; }
  }
  if (!ok) throw fail;
  all.sort((a, b) => b.at - a.at);
  const names = [baseName(job), baseName(gcode)].filter(n => n && !/^plate_\d+$/.test(n));
  const named = all.filter(f => names.includes(f.key));
  return [...named.slice(0, 1), ...all.filter(f => f !== named[0]).slice(0, 1)];
}

let link = null;

definePlugin({
  cards: {
    print: {
      label: "3D-принтер · печать", type: "progress",
      fields: {
        state: { label: "Состояние печати", kind: "string" },
        number: { label: "Готово, %", kind: "number", unit: "%" },
        is_on: { label: "Идёт печать", kind: "bool" },
      },
    },
    camera: { label: "3D-принтер · камера", type: "image" },
    temps: { label: "3D-принтер · температуры", type: "meters" },
    printer: {
      label: "3D-принтер · состояние", type: "status",
      fields: { state: { label: "Состояние принтера", kind: "string" }, is_on: { label: "Идёт печать", kind: "bool" } },
    },
  },

  activate(ctx) {
    const t = ctx.t;
    const text = key => String(ctx.settings.get(key) ?? "").trim();
    const host = text("host"), serial = text("serial").toUpperCase(), code = text("code");
    const name = text("name") || t("printer");

    const p = {};                    // последние показания: принтер шлёт только изменившееся
    const lights = {};               // узел света → горит ли
    const cam = {};                  // ipcam: что принтер говорит о камере
    let known = false;               // полное состояние получено хоть раз
    let offline = true, downWhy = "", downTimer = -1;
    let end = null;                  // { kind: "done" | "failed" | "canceled", at } — чем кончилась печать, которую видели
    let stuck = false;               // пауза не от человека
    let canceled = false;
    let settle = -1, drawTimer = -1;
    let model = null;                // деталь этой печати: { job, tries, busy, id?, layers? }
    let lightWait = null;            // { on, done } — ждём, что принтер подтвердит свет

    ctx.entities.declare([
      { id: "state", label: t("entity.state"), kind: "string", stalenessSec: STALE_SEC,
        states: ["idle", "prepare", "print", "pause", "stuck", "done", "failed", "canceled", "offline"].map(k => t("state." + k)) },
      { id: "printing", label: t("entity.printing"), kind: "bool", stalenessSec: STALE_SEC },
      { id: "online", label: t("entity.online"), kind: "bool", stalenessSec: STALE_SEC },
      { id: "progress", label: t("entity.progress"), kind: "number", unit: "%", stalenessSec: STALE_SEC },
      { id: "remaining", label: t("entity.remaining"), kind: "number", unit: t("unit.min"), stalenessSec: STALE_SEC },
      { id: "layer", label: t("entity.layer"), kind: "number", stalenessSec: STALE_SEC },
      { id: "layers", label: t("entity.layers"), kind: "number", stalenessSec: STALE_SEC },
      { id: "nozzle", label: t("entity.nozzle"), kind: "number", unit: "°C", stalenessSec: STALE_SEC },
      { id: "bed", label: t("entity.bed"), kind: "number", unit: "°C", stalenessSec: STALE_SEC },
      { id: "light", label: t("entity.light"), kind: "bool", stalenessSec: STALE_SEC },
      { id: "job", label: t("entity.job"), kind: "string", stalenessSec: STALE_SEC },
    ]);
    ctx.actions.light.enable(false, t("no_link"));

    const missing = !host ? "need.host" : !serial ? "need.serial" : !code ? "need.code" : "";
    if (missing) { ctx.status.set("warn", t(missing)); return; }

    const active = () => ACTIVE[p.gcode_state];
    function phase() {
      if (offline) return "offline";
      const a = active();
      return a === "pause" && stuck ? "stuck" : a || (end ? end.kind : "idle");
    }
    const lightOn = () => Object.keys(lights).some(k => lights[k]);

    function problem() {
      const e = num(p.print_error) || 0;
      if (num(p.stg_cur) === 6) return t("err.runout");
      return e && e !== CANCELED ? t("err.code", { code: errCode(e) }) : t("err.help");
    }

    function leftText(min) {
      const h = Math.floor(min / 60), m = min % 60;
      if (h === 0) return t("left.m", { m });
      return h < 10 && m > 0 ? [t("left.hm", { h, m: m < 10 ? "0" + m : m }), t("left.h", { h })] : t("left.h", { h });
    }

    // дольше суток одного времени мало: «готово к 3 января, 00:31»
    function endsText(min) {
      const at = Date.now() + min * 60000, time = ctx.fmt.time(at);
      return t("ends", { time: min < 1440 ? time : ctx.fmt.date(at) + ", " + time });
    }

    // Деталь растёт на карточке по файлу печати. Нет файла, не читается, слоёв в нём другое число — остаются слои.
    const ftp = ctx.net.ftps(host, { port: FILES_PORT, user: USER, password: code, tls: { ca: BAMBU_CA, name: serial } });
    // Соединение с камерой держит хост, и только пока карточка на экране. У X1, P2S и H2 камера — RTSP (ipcam.rtsp_url): её здесь нет.
    const camera = ctx.net.frames(host, { port: CAM_PORT, header: CAM_HEADER, hello: camHello(code), tls: { ca: BAMBU_CA, name: serial } });
    const hasCam = () => cam.ipcam_dev !== "0" && cam.rtsp_url === undefined;
    async function findModel(m, name, gcode, of) {
      try {
        for (const f of await printFiles(ftp, name, gcode)) {
          const got = await ctx.print.model(await ftp.get(f.path));
          if (m !== model) return;
          if (got.layers === of) {
            m.id = got.id;
            ctx.log.info("деталь: файл найден, слоёв " + of);
            draw();
            return;
          }
          ctx.log.info("деталь: в файле слоёв " + got.layers + ", принтер печатает " + of);
        }
        m.tries = MODEL_TRIES;                 // другого файла не появится
      } catch (e) {
        ctx.log.info("деталь не прочитана: " + e);
      } finally { m.busy = false; }
    }
    function wantModel() {
      const st = p.gcode_state, of = num(p.total_layer_num), name = String(p.subtask_name || ""), gcode = String(p.gcode_file || "");
      if (offline || !of || (st !== "RUNNING" && st !== "PAUSE")) return;
      const job = [name, gcode, of].join("\n");
      if (!model || model.job !== job) model = { job, tries: 0, busy: false, id: null, next: 0 };
      const m = model;
      if (m.id || m.busy || m.tries >= MODEL_TRIES || Date.now() < m.next) return;
      m.busy = true;
      m.tries++;
      m.next = Date.now() + MODEL_RETRY_MS;
      findModel(m, name, gcode, of);
    }

    function draw() {
      drawTimer = -1;
      wantModel();
      if (!known && !offline) return;
      if (end && Date.now() - end.at > DONE_HOLD_MS) end = null;
      const ph = phase(), word = t("state." + ph), busy = !offline && !!active();
      const pct = Math.max(0, Math.min(100, num(p.mc_percent) ?? 0));
      const left = num(p.mc_remaining_time), layer = num(p.layer_num), of = num(p.total_layer_num);
      const nozzle = num(p.nozzle_temper), bed = num(p.bed_temper);
      const bad = ph === "stuck" || ph === "failed";
      const opts = { stalenessSec: STALE_SEC };
      const running = ph === "print" || ph === "prepare";

      if (busy || (end && !offline)) {
        const stage = running ? STAGES[num(p.stg_cur)] : undefined;
        ctx.cards.print.set({
          title: String(p.subtask_name || "") || t("job"),
          titleShort: t("job"),
          pct: ph === "done" ? 100 : pct,
          eta: running && left ? leftText(left) : undefined,
          speed: bad ? problem() : stage ? t("stage." + stage) : ph === "print" || ph === "done" ? undefined : word,
          foot: running && left ? endsText(left)
              : !busy ? t("ended", { time: ctx.fmt.time(end.at) }) : undefined,
          done: ph === "done",
          error: bad,
          // пока греется и ровняет стол — полоса: в «слоях» этапа не видно, а слоёв ещё нет
          view: of && layer != null && (layer > 0 || !stage) ? { type: "layers", layer: Math.min(layer, of), of, model: model?.id || undefined } : undefined,
          state: word, number: pct, is_on: busy,
        }, opts);
      } else ctx.cards.print.remove();

      if (!offline && (nozzle != null || bed != null)) {
        const row = (key, v, goal, max) => ({
          label: t(key), pct: Math.max(0, Math.min(100, Math.round(v / max * 100))), sec: Math.round(v) + "°",
          sec2: goal ? t("goal", { n: Math.round(goal) }) : undefined,
        });
        const rows = [];
        if (nozzle != null) rows.push(row("nozzle", nozzle, num(p.nozzle_target_temper), NOZZLE_MAX));
        if (bed != null) rows.push(row("bed", bed, num(p.bed_target_temper), BED_MAX));
        ctx.cards.temps.set({ title: name, rows, state: nozzle != null ? Math.round(nozzle) + "°" : "", number: nozzle ?? undefined }, opts);
      } else ctx.cards.temps.remove();

      if (!offline && hasCam()) ctx.cards.camera.set({ stream: { url: camera } }, opts);
      else ctx.cards.camera.remove();

      const short = bad ? t("err.short") : ph === "done" ? "100\u00a0%" : ph === "prepare" ? pct + "\u00a0%" : ph === "pause" ? word
        : ph === "offline" ? "\u2014" : t("state.idle_s");
      /** @type {any[]} */
      const chips = [];
      // первая фишка — состояние: при фишках прибор метку (badge) не показывает, а на малой карточке стоит она одна
      chips.push(ph === "print" ? { tone: "ok", text: [word + " " + pct + "\u00a0%", pct + "\u00a0%"] }
               : { tone: bad ? "alarm" : ph === "done" ? "ok" : busy ? "warn" : "dim", text: [bad ? problem() : word, short] });
      if (!offline && nozzle != null) chips.push({ tone: "dim", text: [t("nozzle.n", { n: Math.round(nozzle) }), Math.round(nozzle) + "°"] });
      if (!offline && bed != null) chips.push({ tone: "dim", text: [t("bed.n", { n: Math.round(bed) }), Math.round(bed) + "°"] });
      ctx.cards.printer.set({
        icon: "printer", line1: name, badge: word, on: busy, alarm: bad, chips, state: word, is_on: busy,
      }, opts);

      ctx.entities.setMany({
        state: word, printing: busy, online: !offline,
        progress: busy ? pct : null, remaining: busy ? left : null, layer: busy ? layer : null, layers: busy ? of : null,
        nozzle: offline ? null : nozzle, bed: offline ? null : bed,
        light: offline || !Object.keys(lights).length ? null : lightOn(), job: busy ? String(p.subtask_name || "") || null : null,
      });

      if (!link || !link.up()) return;         // строку состояния без связи ведёт onDown
      ctx.status.set("ok", ph === "print" ? name + " · " + pct + " %" : name + " · " + word);
    }
    const redraw = () => { if (drawTimer === -1) drawTimer = setTimeout(draw, 300); };

    const notify = (key, title, message) => { if (ctx.settings.get(key) !== false) ctx.toast(key === "notifyDone" ? "done" : "warn", title, message); };

    // Состояние сменилось: чем кончилась печать или почему встала. Причина приходит отдельно — решаем через три секунды.
    function changed(was, now) {
      const wasActive = !!ACTIVE[was], job = String(p.subtask_name || "") || t("job");
      if (settle !== -1) { clearTimeout(settle); settle = -1; }
      if (ACTIVE[now]) {
        end = null;
        if (now !== "PAUSE") stuck = false;
        if (!wasActive) canceled = false;
      }
      if (!was) { if (now === "PAUSE") settle = setTimeout(() => judge(false), SETTLE_MS); return; }   // застали как есть — без уведомлений
      if (now === "FINISH" && wasActive) {
        end = { kind: "done", at: Date.now() };
        notify("notifyDone", t("toast.done"), job);
      } else if (now === "PAUSE" || (now === "FAILED" && wasActive)) settle = setTimeout(() => judge(true), SETTLE_MS);
      else if (now === "IDLE" && wasActive) end = null;
    }
    function judge(tell) {
      settle = -1;
      const job = String(p.subtask_name || "") || t("job");
      if (p.gcode_state === "PAUSE") {
        const e = num(p.print_error) || 0;
        stuck = (e !== 0 && e !== CANCELED) || STUCK.has(num(p.stg_cur));
        if (stuck && tell) notify("notifyError", t("toast.stuck"), problem());
      } else if (p.gcode_state === "FAILED") {
        end = { kind: canceled ? "canceled" : "failed", at: Date.now() };
        if (!canceled) notify("notifyError", t("toast.failed"), job);
      }
      redraw();
    }

    function onMessage(raw) {
      let msg;
      try { msg = JSON.parse(raw); } catch { ctx.log.warn("принтер: сообщение не разобрано, " + raw.length + " знаков"); return; }
      const d = msg && msg.print;
      if (!d || d.command !== "push_status") return;
      const was = p.gcode_state;
      for (const k of KEYS) if (d[k] !== undefined && d[k] !== null) p[k] = d[k];
      if (d.ipcam && typeof d.ipcam === "object") Object.assign(cam, d.ipcam);
      if (num(d.print_error) === CANCELED) canceled = true;
      for (const l of Array.isArray(d.lights_report) ? d.lights_report : [])
        if (l && String(l.node).startsWith("chamber_light")) lights[l.node] = l.mode === "on";
      if (p.gcode_state === undefined) return;          // частичное сообщение раньше полного
      known = true;
      if (p.gcode_state !== was) changed(was, p.gcode_state);
      if (Object.keys(lights).length) {
        ctx.actions.light.enable(true);
        ctx.actions.light.state({ on: lightOn() });
      }
      if (lightWait && lightWait.on === lightOn()) lightWait.done();
      if (offline) { offline = false; draw(); } else redraw();
    }

    link = connect(ctx, { host, serial, code, clientId: "usee-" + crypto.randomUUID().slice(0, 8) }, {
      onUp() {
        if (downTimer !== -1) { clearTimeout(downTimer); downTimer = -1; }
        downWhy = "";
        ctx.status.set("ok", name);
        link.send({ pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } });   // дальше — только изменения
      },
      onMessage,
      onDown(why) {
        downWhy = why;
        ctx.status.set("error", t("down." + why));
        ctx.actions.light.enable(false, t("no_link"));
        if (offline) draw();
        else if (downTimer === -1) downTimer = setTimeout(() => { downTimer = -1; offline = true; draw(); }, OFFLINE_MS);
      },
    });

    ctx.actions.light.on(ev => {
      if (!link.up()) return { fail: t("no_link") };
      const on = ev.desired ? ev.desired === "on" : !lightOn();
      const same = on === lightOn();
      for (const node of Object.keys(lights))
        link.send({ system: { sequence_id: "0", command: "ledctrl", led_node: node, led_mode: on ? "on" : "off",
                              led_on_time: 500, led_off_time: 500, loop_times: 0, interval_time: 0 } });
      if (same) return;
      return new Promise(resolve => {
        const timer = setTimeout(() => { lightWait = null; resolve({ fail: t("no_answer") }); }, LIGHT_WAIT_MS);
        lightWait = { on, done() { clearTimeout(timer); lightWait = null; resolve(undefined); } };
      });
    });

    // карточки свежие, пока связь есть: принтер в покое молчит минутами
    setInterval(() => { if (offline ? downWhy !== "" : link.up()) draw(); }, TICK_MS);
  },

  deactivate() { if (link) link.close(); link = null; },
});
