// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />
// Пинг сети для Usee (SDK 28) — измерение RTT, потерь и джиттера через локальный ping.
// Карточки: «график» (spark), «статус» (status) и «сводка» (value — «Значение»: пинг крупно, отклонение от среднего или
// потери, линия задержки и пунктир средней).

// SDK 31: тексты — на языке прибора (ctx.t, locales/<язык>.json)
const POPULAR_HOSTS = [
  { id: "1.1.1.1", label: "Cloudflare DNS (1.1.1.1)", detail: "1.1.1.1" },
  { id: "8.8.8.8", label: "Google DNS (8.8.8.8)", detail: "8.8.8.8" },
  { id: "192.168.1.1", label: "host.gateway", detail: "192.168.1.1" },   // label с «host.» — ключ ctx.t (suggestHosts переводит)
  { id: "192.168.0.1", label: "host.gateway", detail: "192.168.0.1" },
  { id: "ya.ru", label: "host.yandex", detail: "ya.ru" },
  { id: "google.com", label: "Google (google.com)", detail: "google.com" },
  { id: "github.com", label: "GitHub (github.com)", detail: "github.com" },
];

function parsePingOutput(stdout) {
  if (!stdout) return { ok: false, rtt: null, loss: 100 };

  // 1. Поиск RTT в строке ответа или сводке
  // Linux / Win EN: "time=14ms", "time<1ms", "time=14.2 ms"
  let m = stdout.match(/time[=<](\d+(?:\.\d+)?)\s*ms/i);
  // Win RU / другие локали (включая несовпадение кодовой страницы CP866/UTF-8):
  if (!m) m = stdout.match(/(?:время|time)?[=|<]\s*(\d+(?:\.\d+)?)\s*(?:ms|мс|[^\w\s]+)?\s+TTL=\d+/i);
  // Резерв по строке среднего времени в блоке сводки
  if (!m) m = stdout.match(/=\s*(\d+(?:\.\d+)?)\s*(?:ms|мс|ᥪ)?\s*$/m);

  const rtt = m ? parseFloat(m[1]) : null;

  // 2. Поиск потерь
  // Linux: "0% packet loss" / "0% loss"
  let lossMatch = stdout.match(/(\d+)%\s*(?:packet\s*)?loss/i);
  // Windows: "(0% потерь)" / "(0% loss)"
  if (!lossMatch) lossMatch = stdout.match(/\((\d+)%/);

  let loss = lossMatch ? parseInt(lossMatch[1], 10) : (rtt !== null ? 0 : 100);
  if (rtt === null) loss = 100;

  return {
    ok: rtt !== null && loss < 100,
    rtt,
    loss,
  };
}

class PingTracker {
  constructor(size = 30) {
    this.size = size;
    /** @type {{ ok: boolean, rtt: number | null }[]} */
    this.history = [];
  }

  push(ok, rtt) {
    this.history.push({ ok, rtt });
    if (this.history.length > this.size) this.history.shift();
  }

  calc() {
    if (this.history.length === 0) {
      return { cur: null, min: 0, max: 0, avg: 0, loss: 0, jitter: 0, ok: false };
    }

    const oks = this.history
      .filter(h => h.ok && typeof h.rtt === "number")
      .map(h => /** @type {number} */ (h.rtt));

    const loss = Math.round(((this.history.length - oks.length) / this.history.length) * 100);

    const last = this.history[this.history.length - 1];
    const cur = (last && last.ok && typeof last.rtt === "number") ? last.rtt : null;

    if (oks.length === 0) {
      return { cur: null, min: 0, max: 0, avg: 0, loss: 100, jitter: 0, ok: false };
    }

    let min = oks[0], max = oks[0], sum = 0;
    for (const v of oks) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    const avg = Math.round((sum / oks.length) * 10) / 10;

    let diffSum = 0, diffCount = 0;
    for (let i = 1; i < oks.length; i++) {
      diffSum += Math.abs(oks[i] - oks[i - 1]);
      diffCount++;
    }
    const jitter = diffCount > 0 ? Math.round((diffSum / diffCount) * 10) / 10 : 0;

    return {
      cur,
      min: Math.round(min),
      max: Math.round(max),
      avg,
      loss,
      jitter,
      ok: true,
    };
  }
}

definePlugin({
  cards: {
    chart: { label: "График задержки (chart)", type: "spark" },
    status: { label: "Статус пинга (status)", type: "status" },
    quote: { label: "Сводка (quote)", type: "value" },
  },

  activate(ctx) {
    const intervalSec = Math.max(1, Number(ctx.settings.get("intervalSec")) || 3);
    const timeoutMs = Math.max(200, Number(ctx.settings.get("timeoutMs")) || 1000);

    // Очередь команд для соблюдения лимита MaxExec = 2 на уровне хоста
    let execQueue = Promise.resolve();
    function runExecQueued(cmd, vars) {
      const run = () => ctx.exec.run(cmd, vars);
      const next = execQueue.then(run, run);
      execQueue = next.catch(() => {});
      return next;
    }

    // Автоопределение команды ОС по 127.0.0.1 (не зависит от доступности целевого хоста)
    let detectedCmd = null;
    async function getPingCmd() {
      if (detectedCmd) return detectedCmd;
      try {
        const resWin = await runExecQueued("ping-win", { host: "127.0.0.1", timeout: 500 });
        if (resWin.code === 0 || (resWin.stdout && /time[=<]/i.test(resWin.stdout))) {
          detectedCmd = "ping-win";
          return detectedCmd;
        }
      } catch (_) {}
      detectedCmd = "ping-nix";
      return detectedCmd;
    }

    async function probePing(targetHost) {
      const cmd = await getPingCmd();
      const vars = cmd === "ping-win"
        ? { host: targetHost, timeout: Math.round(timeoutMs) }
        : { host: targetHost, timeout: Math.max(1, Math.round(timeoutMs / 1000)) };
      return await runExecQueued(cmd, vars);
    }

    // Объявляем сущности в шине значений
    const entitiesList = [];
    ctx.instances.each(inst => {
      const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
      const nameSuffix = inst.name ? ` (${inst.name})` : "";
      entitiesList.push(
        { id: `${prefix}rtt`, label: ctx.t("entity.rtt") + nameSuffix, kind: "number", unit: ctx.t("unit.ms") },
        { id: `${prefix}avg`, label: ctx.t("entity.avg") + nameSuffix, kind: "number", unit: ctx.t("unit.ms") },
        { id: `${prefix}loss`, label: ctx.t("entity.loss") + nameSuffix, kind: "number", unit: "%" },
        { id: `${prefix}jitter`, label: ctx.t("entity.jitter") + nameSuffix, kind: "number", unit: ctx.t("unit.ms") },
        { id: `${prefix}online`, label: ctx.t("entity.online") + nameSuffix, kind: "bool" }
      );
    });
    ctx.entities.declare(entitiesList);

    // Запускаем опрос каждого экземпляра
    ctx.instances.each(inst => {
      const tracker = new PingTracker(30);

      inst.poll(async () => {
        const host = String(inst.settings.get("host") || "1.1.1.1").trim();
        const customName = String(inst.settings.get("name") || "").trim();
        const displayLabel = customName || host;

        let pingResult;
        try {
          const raw = await probePing(host);
          pingResult = parsePingOutput(raw.stdout);
        } catch (err) {
          ctx.log.warn(`ошибка ping ${host}: ` + err);
          pingResult = { ok: false, rtt: null, loss: 100 };
        }

        tracker.push(pingResult.ok, pingResult.rtt);
        const st = tracker.calc();

        const currentRtt = st.cur !== null ? Math.round(st.cur) : null;
        const currentStr = currentRtt !== null ? ctx.t("state.ms", { n: currentRtt }) : ctx.t("offline");

        // 1. Карточка «График» (spark)
        const sparkNum = currentRtt !== null ? currentRtt : 0;
        inst.cards.chart.set({
          label: customName ? [customName.toUpperCase(), host.toUpperCase()] : host.toUpperCase(),
          number: sparkNum,
          unit: ctx.t("unit.ms"),
          windowSec: tracker.size * intervalSec,
        });

        // Точка кривой: байт 0..255 (максимум прибора)
        if (currentRtt !== null) {
          inst.cards.chart.history(Math.min(255, currentRtt));
        }

        // 2. Карточка «Статус» (status)
        // потери, обрыв и пинг выше 120 мс — плита тревоги; до 60 мс — «хорошо» (точка фишки)
        const alarm = !st.ok || st.loss > 0 || (currentRtt ?? 0) > 120;
        const good = !alarm && (currentRtt ?? 0) <= 60;

        // подробность — мин, ср, макс (потери — фишкой); узел не отвечал ни разу — нечего показывать
        const line2Variants = st.ok
          ? [ctx.t("line.stats", { min: st.min, avg: st.avg, max: st.max }), ctx.t("line.avg", { avg: st.avg })]
          : undefined;

        // «Состояние v2» (разбор 06.12, решение 4: «12 мс · 0 %»): название — узел; фишки — пинг (точка цветом:
        // до 60 мс — хорошо, до 120 — внимание, выше — тревога), потери, джиттер; узел не отвечает — тревожная фишка
        // и плита тревоги. Подробность (большие размеры) — мин, ср, макс. На S у фишки с точкой 3–4 знака: «• 14».
        /** @type {any[]} */
        const chips = currentRtt === null
          ? [{ alarm: true, icon: "x", text: [ctx.t("chip.no_answer"), ctx.t("chip.no"), "\u2014"] }]   // S в 28: «✕ —» («Нет» шире на точку)
          : [{ dot: true, tone: good ? "ok" : alarm ? "alarm" : "warn", text: [ctx.t("unit.n_ms", { n: currentRtt }), String(currentRtt)] }];
        chips.push({ tone: st.loss > 0 ? "alarm" : "dim", text: [ctx.t("chip.loss", { n: st.loss }), `${st.loss}\u00a0%`] });
        if (st.jitter > 0) chips.push({ tone: "dim", text: [ctx.t("chip.jitter", { n: st.jitter }), "±" + ctx.t("unit.n_ms", { n: st.jitter })] });
        inst.cards.status.set({
          icon: st.loss === 0 && st.ok ? "lightning" : (st.loss < 50 ? "warning" : "x"),
          line1: displayLabel,
          state: currentStr,
          number: currentRtt ?? undefined,
          alarm,
          chips,
          line2: line2Variants,
        });

        // 3. Карточка «Сводка» (value): пинг крупно; изменение — потери (к худу) или отклонение от средней (рост — к
        // худу, спад — к добру); линия — задержка последних замеров, пунктир — средняя. Узел не отвечает — «нет данных».
        const rtts = tracker.history.filter(h => h.ok && typeof h.rtt === "number").map(h => /** @type {number} */ (h.rtt));
        const diff = currentRtt !== null && st.ok ? Math.round(currentRtt - st.avg) : 0;
        /** @type {string[] | undefined} */
        let delta;
        /** @type {"good" | "bad" | undefined} */
        let mood;
        if (st.loss > 0) {
          delta = [ctx.t("chip.loss", { n: st.loss }), `${st.loss}\u00a0%`];
          mood = "bad";
        } else if (diff !== 0) {
          const n = Math.abs(diff);
          // от средней: «▲ 21 мс» и «+21» (у S — без стрелки); «к средней» длиннее места M и W и ёмкости поля
          delta = [`${diff > 0 ? "▲" : "▼"} ` + ctx.t("unit.n_ms", { n }), `${diff > 0 ? "+" : "\u2212"}${n}`];
          mood = diff > 0 ? "bad" : "good";
        }
        inst.cards.quote.set({
          label: ctx.t("quote.label"),
          sub: customName ? [customName, host] : host,
          text: currentRtt !== null ? String(currentRtt) : undefined,
          unit: ctx.t("unit.ms"),
          delta,
          mood,
          history: rtts.length >= 2 ? rtts : undefined,
          base: rtts.length >= 2 ? st.avg : undefined,
        });

        // 4. Сущности в шину
        const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
        ctx.entities.setMany({
          [`${prefix}rtt`]: currentRtt,
          [`${prefix}avg`]: st.avg,
          [`${prefix}loss`]: st.loss,
          [`${prefix}jitter`]: st.jitter,
          [`${prefix}online`]: st.ok,
        });

        return `${displayLabel}: ${currentStr} (` + ctx.t("line.avg", { avg: st.avg }) + ")";
      }, { everySec: intervalSec });
    });
  },

  providers: {
    suggestHosts(ctx, form) {
      const q = String((form && form.host) || "").trim().toLowerCase();
      const hosts = POPULAR_HOSTS.map(h => h.label.startsWith("host.") ? { ...h, label: ctx.t(h.label, { ip: h.id }) } : h);
      if (!q) return hosts;
      return hosts.filter(h =>
        h.id.toLowerCase().includes(q) || h.label.toLowerCase().includes(q)
      );
    },
  },
});
