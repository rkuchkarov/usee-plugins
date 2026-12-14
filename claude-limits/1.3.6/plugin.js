// Лимиты Claude Code для Usee — 5-часовая сессия и недельный лимит одной
// карточкой meters: бары «Сессия/Неделя» + футер «СБРОС …» (про 5ч-сессию, а
// если недельная у порога — про неё).
//
// ВАЖНО про источник данных: реальные проценты плана (used_percentage) и время
// сброса (resets_at) есть ТОЛЬКО в stdin statusline-хука Claude Code — их нет в
// логах, ccusage их не отдаёт. Поэтому нужен разовый «мост»: пользователь
// добавляет несколько строк в свой statusline, и тот дампит rate_limits в файл
// usee-limits.json в папке .claude (см. README). Плагин НЕ читает произвольное:
// он вызывает ОБЪЯВЛЕННУЮ в манифесте команду «read» (findstr) и передаёт лишь
// имя файла; хост проверяет, что путь остаётся под настройкой claudeDir.

const FILE = "usee-limits.json";
const pad2 = (n) => (n < 10 ? "0" : "") + n;

// сессия (5ч-окно): «H:MM» до сброса — «2:14»
function fmtHMM(sec) {
  sec = Math.max(0, Math.round(sec));
  return Math.floor(sec / 3600) + ":" + pad2(Math.floor((sec % 3600) / 60));
}

// SDK 31: тексты — на языке прибора (ctx.t, locales/<язык>.json); помощникам вне activate ctx кладёт L
const L = { ctx: null };

// неделя (7д-окно): «Xд Yч» / «Xч Yм»
function fmtDH(sec) {
  sec = Math.max(0, Math.round(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d >= 1) return L.ctx.t("dur.dh", { d, h });
  return h ? L.ctx.t("dur.hm", { h, m: pad2(m) }) : L.ctx.t("dur.m", { m });
}

function parseReset(v) {
  if (!v) return 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n > 1e11 ? n / 1000 : n;
  const t = Date.parse(v);
  return Number.isFinite(t) && t > 0 ? t / 1000 : 0;
}

// % окна с обнулением после сброса (прошло → новое окно, 0%).
function pctOf(win, now) {
  if (!Number.isFinite(win?.used_percentage)) return null;
  const reset = parseReset(win?.resets_at);
  const p = reset > 0 && now >= reset ? 0 : win.used_percentage;
  return Math.max(0, Math.min(100, Math.round(p)));
}

definePlugin({
  cards: {
    limits: { label: "Лимиты Claude", type: "meters",
              fields: { number: { label: "Сессия %", kind: "number" } } },
  },

  activate(ctx) {
    L.ctx = ctx;
    ctx.poll(async () => {
      const claudeDir = ctx.settings.get("claudeDir");
      if (!claudeDir || !String(claudeDir).trim()) {
        ctx.status.set("warn", ctx.t("err.no_dir"));
        ctx.cards.limits.remove();
        return;
      }

      let r;
      try {
        r = await ctx.exec.run("read", { file: FILE });
      } catch (e) {
        ctx.status.set("warn", ctx.t("err.read", { file: FILE, why: e.message || e }));
        ctx.cards.limits.remove();
        return;
      }

      const out = String(r?.stdout || "").trim();
      if (!r || r.code !== 0 || !out) {                     // findstr 1 = файла нет или он пуст
        ctx.status.set("warn", ctx.t("err.no_data_readme", { file: FILE }));
        ctx.cards.limits.remove();
        return;
      }

      let data;
      try {
        data = JSON.parse(out);
      } catch {
        ctx.status.set("warn", ctx.t("err.broken", { file: FILE }));
        ctx.cards.limits.remove();
        return;
      }

      const rl = data?.rate_limits ?? {};
      const now = Date.now() / 1000;
      const s = rl.five_hour, w = rl.seven_day;
      const sPct = pctOf(s, now), wPct = pctOf(w, now);

      const mode = ctx.settings.get("cards") || "both";     // both | session | week
      const rawAt = ctx.settings.get("weekFooterAt");
      const weekFooterAt = rawAt !== undefined && rawAt !== null && rawAt !== "" && isFinite(Number(rawAt))
        ? Number(rawAt)
        : 100;

      // label — короткая форма для узких карточек, label16 — для 264 px. Заголовок
      // карточки не задаём: он стоит СТРОКИ на 129×109 и дублировал бы label16.
      const rows = [];
      if (mode !== "week" && sPct !== null) rows.push({ label: ctx.t("row.session"), label16: ctx.t("row.session16"), pct: sPct });
      if (mode !== "session" && wPct !== null) rows.push({ label: ctx.t("row.week"), label16: ctx.t("row.week16"), pct: wPct });
      if (!rows.length) {
        ctx.cards.limits.remove();
        ctx.status.set("warn", ctx.t("err.no_data", { file: FILE }));
        return;
      }

      const sReset = parseReset(s?.resets_at);
      const wReset = parseReset(w?.resets_at);
      const sFuture = sReset && sReset > now;
      const wFuture = wReset && wReset > now;
      const weekHot = wPct !== null && wPct >= weekFooterAt;

      let footer = "";
      if (mode === "week") {
        footer = wFuture ? ctx.t("footer.reset", { t: fmtDH(wReset - now) }) : "";
      } else if (weekHot && wFuture && mode === "both") {
        footer = ctx.t("footer.reset", { t: fmtDH(wReset - now) });            // неделя у порога
      } else if (sFuture) {
        footer = ctx.t("footer.reset", { t: fmtHMM(sReset - now) });           // ждём 5ч-сброс
      } else if (wFuture && mode === "both") {
        footer = ctx.t("footer.reset", { t: fmtDH(wReset - now) });            // сессия уже сбросилась, показываем неделю
      }

      // место задаёт шаблон сцены (прибор 4.x): подсказки ширины { width, minW } сняты — с SDK 12 не действуют
      ctx.cards.limits.set({ rows, footer, number: sPct ?? wPct ?? 0 });
      return ctx.t("status.ok", { s: sPct ?? "—", w: wPct ?? "—" });
    }, { everySetting: "intervalSec" });
  },
});
