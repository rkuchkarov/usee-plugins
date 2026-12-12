// Docker для Usee — статус демона и контейнеры (CPU/RAM) на дисплее. SDK 25: статус — фишками «Состояния v2».
// SDK 30: у строки контейнера — память вторым значением (sec2, «1,2 ГБ»): открытая карточка (6×4 и во весь экран) пишет
// её рядом с процентом.
//
// Docker Engine API — это HTTP. На Windows/Docker Desktop он слушает named pipe
// \\.\pipe\docker_engine — fetch("pipe://docker_engine/…") (разрешение pipe). Если
// задан TCP-адрес демона (настройка endpoint, напр. 127.0.0.1:2375) — обычный http://.

function base(ctx) {
  const ep = String(ctx.settings.get("endpoint") ?? "").trim()
    .replace(/^(https?|tcp):\/\//i, "").replace(/\/+$/, "");
  return ep ? "http://" + ep : "pipe://docker_engine";
}

async function get(ctx, path) {
  const fetchFn = ctx.net?.fetch || fetch;
  const r = await fetchFn(base(ctx) + path);
  if (!r.ok) throw new Error("Docker: HTTP " + r.status);
  return r.json();
}

function shortName(c) {
  const n = String((c.Names && c.Names[0]) || c.Image || c.Id || "?").replace(/^\//, "");
  return n.length > 16 ? n.slice(0, 15) + "…" : n;
}

function cpuPct(s) {
  const cpu = s?.cpu_stats, pre = s?.precpu_stats;
  if (!cpu?.cpu_usage || !pre?.cpu_usage) return 0;
  const cd = (cpu.cpu_usage.total_usage || 0) - (pre.cpu_usage.total_usage || 0);
  const sd = (cpu.system_cpu_usage || 0) - (pre.system_cpu_usage || 0);
  const cores = cpu.online_cpus || cpu.cpu_usage.percpu_usage?.length || 1;
  return sd > 0 && cd > 0 ? (cd / sd) * cores * 100 : 0;
}

// Занятая память без кэша страниц, байт: в cgroups v2 (Docker Desktop WSL2) кэш лежит в inactive_file, в v1 — в cache
function memUsed(s) {
  const m = s?.memory_stats;
  const cache = m?.stats?.inactive_file ?? m?.stats?.cache ?? 0;
  return Math.max(0, (m?.usage || 0) - cache);
}

function memPct(s) {
  const limit = s?.memory_stats?.limit;
  return limit ? (memUsed(s) / limit) * 100 : 0;
}

// SDK 31: тексты — на языке прибора (ctx.t, locales/<язык>.json); помощникам вне activate ctx кладёт L
const L = { ctx: null };

// Память строкой для второго значения: «1,2 ГБ», «12 ГБ», «340 МБ» (до 15 байт; неразрывный пробел перед единицей)
function memText(bytes) {
  const gb = bytes / 1024 ** 3, mb = bytes / 1024 ** 2;
  if (gb >= 10) return L.ctx.t("unit.gb", { n: Math.round(gb) });
  if (gb >= 1) return L.ctx.t("unit.gb", { n: gb.toFixed(1).replace(".", L.ctx.t("num.decimal")) });
  return L.ctx.t("unit.mb", { n: Math.max(1, Math.round(mb)) });
}

definePlugin({
  cards: {
    docker: { label: "Docker · статус", type: "status",
              fields: { number: { label: "Запущено контейнеров", kind: "number" } } },
    stats: { label: "Docker · контейнеры", type: "meters" },
  },

  activate(ctx) {
    L.ctx = ctx;
    ctx.poll(async () => {
      const useMem = ctx.settings.get("metric") === "mem";
      const label = String(ctx.settings.get("label") || "Docker").toUpperCase();

      let all;
      try {
        all = await get(ctx, "/containers/json?all=1");
      } catch (e) {
        // демон недоступен: счётчик неизвестен — number не выдумываем
        ctx.cards.docker.set({ icon: "package", line1: label, state: "down", is_on: false,
                               // S (09.12, слово фишки 28): у фишки со значком 2 знака — «⚠ —»; «Нет» шире на точку
                               chips: [{ icon: "warning", tone: "warn", text: [ctx.t("chip.down"), ctx.t("chip.no"), "\u2014"] }] },
                             { stalenessSec: 120 });
        ctx.cards.stats.remove();
        throw e;
      }
      const list = Array.isArray(all) ? all : [];
      const running = list.filter(c => c && c.State === "running");
      // «Состояние v2» (разбор 06.12: «3 / 5» было дважды — меткой и подробностью): фишки — «4 из 5 работают» точкой,
      // нездоровые (healthcheck) — тоном тревоги, остановленные — тихо
      const sick = running.filter(c => /\(unhealthy\)/.test(String(c.Status || ""))).length;
      const stopped = list.length - running.length;
      const chips = [{ dot: true, tone: running.length > 0 ? "ok" : "dim",
                       text: [ctx.t("chip.running", { n: running.length, all: list.length }), ctx.t("chip.of", { n: running.length, all: list.length }),
                              `${running.length}/${list.length}`] }];   // последний — S: 3–4 знака у фишки с точкой; двузначные
                                                    // не входят тремя в 39 байт — агент снимает «работают»
      if (sick > 0) chips.push({ icon: "warning", tone: "alarm", text: [ctx.t("chip.sick", { count: sick }), String(sick)] });
      if (stopped > 0) chips.push({ tone: "dim", text: [ctx.t("chip.stopped", { count: stopped }), ctx.t("chip.stop", { n: stopped })] });
      ctx.cards.docker.set({
        icon: "package", line1: label, chips,
        state: "up", is_on: true, number: running.length,
      }, { stalenessSec: 120 });

      // Мини-бары дороги (по запросу на контейнер) — только если карточку разместили.
      if (ctx.cards.placed().includes("stats")) {
        const rows = [];
        const targets = running.slice(0, 16);           // защита от зависания при десятках контейнеров
        for (const c of targets) {                      // по одному: у демона очередь
          const s = await get(ctx, `/containers/${c.Id}/stats?stream=false`).catch(() => null);
          const pct = s ? (useMem ? memPct(s) : cpuPct(s)) : 0;
          const row = { label: shortName(c), pct: Math.max(0, Math.min(100, Math.round(pct))) };
          if (s?.memory_stats?.usage) row.sec2 = memText(memUsed(s));   // память — вторым значением у открытой
          rows.push(row);
        }
        rows.sort((a, b) => b.pct - a.pct);
        ctx.cards.stats.set({
          title: "DOCKER · " + (useMem ? "RAM %" : "CPU %"),
          rows: rows.length ? rows.slice(0, 4) : [{ label: [ctx.t("rows.none"), ctx.t("rows.none_short")], pct: 0 }],
        }, { stalenessSec: 120 });                      // сбор идёт ~секунду на контейнер
      } else {
        ctx.cards.stats.remove();
      }
      return ctx.t("status.ok", { n: running.length, all: list.length });
    }, { everySetting: "intervalSec" });
  },
});
