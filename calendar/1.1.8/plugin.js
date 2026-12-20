// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />

// ---- UTF-8 byte-safe string helpers -----------------------------------------

function utf8Bytes(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function fitUtf8(raw, maxBytes) {
  const s = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim();
  if (maxBytes <= 0 || !s) return "";
  if (utf8Bytes(s) <= maxBytes) return s;
  const ell = maxBytes >= 3 ? "…" : "";
  const limit = maxBytes - (ell ? 3 : 0);
  let out = "";
  let used = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    let step = 1;
    let b = 1;
    if (c < 0x80) b = 1;
    else if (c < 0x800) b = 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      b = 4;
      step = 2;
    } else b = 3;
    if (used + b > limit) break;
    out += step === 2 ? s.slice(i, i + 2) : s.charAt(i);
    used += b;
    if (step === 2) i++;
  }
  return out.replace(/[\s·\-–—,:;]+$/, "") + ell;
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

// SDK 31: words and times in the device language (ctx.t, locales/<lang>.json) and its clock format (ctx.fmt).
// The parser and helpers below run outside activate — they reach ctx through L (set in activate and in providers).
const L = { ctx: null };

function hhmm(ms) {
  return L.ctx.fmt.time(ms);
}

function ddmm(ms) {
  const d = new Date(ms);
  return L.ctx.t("date.ddmm", { d: pad2(d.getDate()), m: pad2(d.getMonth() + 1) });
}

// Day label for the agenda (title and section, "Список v2"): weekday and date, "пн 7 дек".
function dayWords(ms) {
  const d = new Date(ms);
  return L.ctx.t("date.day_words", { dow: L.ctx.fmt.weekday(d.getDay(), true), d: d.getDate(), mon: L.ctx.t("mon." + d.getMonth()) });
}

// Duration as the list row's value and unit: "36" "мин", "1" "ч", "1,5" "ч", "1 ч 15" "мин".
function durationParts(min) {
  const m = Math.max(1, Math.round(min));
  if (m < 60) return [String(m), L.ctx.t("unit.min")];
  const h = Math.floor(m / 60);
  const rest = m % 60;
  if (rest === 0) return [String(h), L.ctx.t("unit.h")];
  if (rest === 30) return [L.ctx.fmt.number(h + 0.5, 1), L.ctx.t("unit.h")];
  return [L.ctx.t("dur.h_min", { h, m: rest }), L.ctx.t("unit.min")];
}

function startOfLocalDay(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function addLocalDays(ms, days) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 0, 0, 0, 0).getTime();
}

function localDayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

// Last local day the parsed feed must cover: the list horizon plus a margin, at least a week.
function keepUntilYmd(cfg, now) {
  return localDayKey(addLocalDays(now, Math.max(7, Math.ceil(cfg.lookaheadHours / 24) + 2)));
}

function normalizeFeedUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^webcals:\/\//i.test(s)) return "https://" + s.slice(10);
  if (/^webcal:\/\//i.test(s)) return "https://" + s.slice(9);
  return s;
}


// ---- RFC 5545 / iCal parser -------------------------------------------------

const DOW_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const MAX_RRULE_ITERS = 5000;
const DAY_MS = 86400000;

function parseOffsetMin(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  const sign = s.charAt(0) === "-" ? -1 : 1;
  const digits = s.replace(/^[+-]/, "");
  if (digits.length < 4) return 0;
  const hh = parseInt(digits.slice(0, 2), 10) || 0;
  const mm = parseInt(digits.slice(2, 4), 10) || 0;
  return sign * (hh * 60 + mm);
}

function parseFastDigits(str, start, count) {
  let v = 0;
  for (let i = 0; i < count; i++) {
    const code = str.charCodeAt(start + i) - 48;
    if (code < 0 || code > 9) return -1;
    v = v * 10 + code;
  }
  return v;
}

function parseIcalDateParts(raw) {
  const s = String(raw || "").trim();
  if (s.length < 8) return null;
  const y = parseFastDigits(s, 0, 4);
  const mo = parseFastDigits(s, 4, 2);
  const d = parseFastDigits(s, 6, 2);
  if (y < 1900 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  if (s.length === 8 || s.charAt(8) !== "T") {
    return { y, mo, d, h: 0, mi: 0, s: 0, isDate: true, isUtc: false };
  }
  const h = s.length >= 11 ? parseFastDigits(s, 9, 2) : 0;
  const mi = s.length >= 13 ? parseFastDigits(s, 11, 2) : 0;
  const sec = s.length >= 15 ? parseFastDigits(s, 13, 2) : 0;
  if (h < 0 || mi < 0 || sec < 0) return null;
  const isUtc = s.charAt(s.length - 1) === "Z" || s.charAt(s.length - 1) === "z";
  return { y, mo, d, h, mi, s: sec, isDate: false, isUtc };
}

function parseDurationMs(raw) {
  if (!raw) return 0;
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(String(raw).trim());
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  const w = m[2] ? parseInt(m[2], 10) : 0;
  const d = m[3] ? parseInt(m[3], 10) : 0;
  const h = m[4] ? parseInt(m[4], 10) : 0;
  const mi = m[5] ? parseInt(m[5], 10) : 0;
  const s = m[6] ? parseInt(m[6], 10) : 0;
  return sign * (((w * 7 + d) * 24 + h) * 3600 + mi * 60 + s) * 1000;
}

function daysInMonth(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function nthWeekdayInMonth(year, month1, dow, ord) {
  const dim = daysInMonth(year, month1);
  if (ord > 0) {
    const firstDow = new Date(Date.UTC(year, month1 - 1, 1)).getUTCDay();
    const day = 1 + ((dow - firstDow + 7) % 7) + (ord - 1) * 7;
    return day <= dim ? day : -1;
  }
  const lastDow = new Date(Date.UTC(year, month1 - 1, dim)).getUTCDay();
  const day = dim - ((lastDow - dow + 7) % 7) + (ord + 1) * 7;
  return day >= 1 ? day : -1;
}

function parseByDayToken(tok) {
  const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(tok.trim());
  if (!m) return null;
  return {
    ord: m[1] ? parseInt(m[1], 10) : 0,
    dow: DOW_MAP[m[2].toUpperCase()],
  };
}

function parseRRule(raw) {
  if (!raw) return null;
  const parts = String(raw).trim().split(";");
  const r = {
    freq: "",
    interval: 1,
    count: 0,
    until: null,
    byDay: null,
    byMonth: null,
    byMonthDay: null,
    bySetPos: null,
    wkst: 1, // RFC 5545 default: Monday
  };
  for (let i = 0; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq <= 0) continue;
    const k = parts[i].slice(0, eq).toUpperCase();
    const v = parts[i].slice(eq + 1).trim();
    if (k === "FREQ") r.freq = v.toUpperCase();
    else if (k === "WKST") {
      const w = DOW_MAP[v.toUpperCase()];
      if (w !== undefined) r.wkst = w;
    } else if (k === "INTERVAL") {
      const iv = parseInt(v, 10);
      if (iv > 0) r.interval = iv;
    } else if (k === "COUNT") {
      const c = parseInt(v, 10);
      if (c > 0) r.count = c;
    } else if (k === "UNTIL") {
      r.until = parseIcalDateParts(v);
    } else if (k === "BYDAY") {
      const list = [];
      const toks = v.split(",");
      for (let j = 0; j < toks.length; j++) {
        const bd = parseByDayToken(toks[j]);
        if (bd) list.push(bd);
      }
      if (list.length > 0) r.byDay = list;
    } else if (k === "BYMONTH") {
      const list = [];
      const toks = v.split(",");
      for (let j = 0; j < toks.length; j++) {
        const mn = parseInt(toks[j], 10);
        if (mn >= 1 && mn <= 12) list.push(mn);
      }
      if (list.length > 0) r.byMonth = list;
    } else if (k === "BYMONTHDAY") {
      const list = [];
      const toks = v.split(",");
      for (let j = 0; j < toks.length; j++) {
        const md = parseInt(toks[j], 10);
        if (md !== 0 && md >= -31 && md <= 31) list.push(md);
      }
      if (list.length > 0) r.byMonthDay = list;
    } else if (k === "BYSETPOS") {
      const list = [];
      const toks = v.split(",");
      for (let j = 0; j < toks.length; j++) {
        const sp = parseInt(toks[j], 10);
        if (sp !== 0 && sp >= -366 && sp <= 366) list.push(sp);
      }
      if (list.length > 0) r.bySetPos = list;
    }
  }
  if (!r.freq) return null;
  return r;
}

// BYSETPOS (RFC 5545 §3.3.10): keep the n-th / n-th-from-end items of one period's sorted, de-duplicated set.
// Exchange/Outlook writes "2nd Tuesday" as BYDAY=TU;BYSETPOS=2 and "last weekday" as BYDAY=MO,…,FR;BYSETPOS=-1.
function applySetPos(sorted, setPos) {
  if (!setPos || setPos.length === 0) return sorted;
  const picked = [];
  for (let j = 0; j < setPos.length; j++) {
    const idx = setPos[j] > 0 ? setPos[j] - 1 : sorted.length + setPos[j];
    if (idx >= 0 && idx < sorted.length && picked.indexOf(idx) < 0) picked.push(idx);
  }
  picked.sort((a, b) => a - b);
  return picked.map(i => sorted[i]);
}

function uniqueSorted(list) {
  list.sort((a, b) => a - b);
  const out = [];
  for (let j = 0; j < list.length; j++) {
    if (j === 0 || list[j] !== list[j - 1]) out.push(list[j]);
  }
  return out;
}

function unfoldBlockLines(block) {
  const raw = block.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (!line) continue;
    const prevIdx = out.length - 1;
    if (prevIdx >= 0) {
      const prev = out[prevIdx];
      const prevIsQp = /ENCODING=QUOTED-PRINTABLE/i.test(prev);
      if (prevIsQp && prev.charAt(prev.length - 1) === "=") {
        const cont = (line.charAt(0) === " " || line.charAt(0) === "\t") ? line.slice(1) : line;
        out[prevIdx] = prev.slice(0, -1) + cont;
        continue;
      }
      if (line.charAt(0) === " " || line.charAt(0) === "\t") {
        out[prevIdx] = prev + line.slice(1);
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

function splitPropLine(line) {
  let inQuote = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (ch === "\"") inQuote = !inQuote;
    else if (ch === ":" && !inQuote) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const semi = head.indexOf(";");
  if (semi < 0) return { name: head.toUpperCase(), params: null, value };
  const name = head.slice(0, semi).toUpperCase();
  const params = {};
  let pStart = semi + 1;
  inQuote = false;
  for (let i = pStart; i <= head.length; i++) {
    const ch = i < head.length ? head.charAt(i) : ";";
    if (ch === "\"") inQuote = !inQuote;
    else if (ch === ";" && !inQuote) {
      const seg = head.slice(pStart, i);
      const eq = seg.indexOf("=");
      if (eq > 0) {
        const pk = seg.slice(0, eq).trim().toUpperCase();
        let pv = seg.slice(eq + 1).trim();
        if (pv.length >= 2 && pv.charAt(0) === "\"" && pv.charAt(pv.length - 1) === "\"") {
          pv = pv.slice(1, -1);
        }
        params[pk] = pv;
      }
      pStart = i + 1;
    }
  }
  return { name, params, value };
}

function decodeQuotedPrintable(str) {
  const joined = str.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined.charAt(i) === "=" && i + 2 < joined.length) {
      const hex = joined.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const cc = joined.charCodeAt(i);
    if (cc < 0x80) bytes.push(cc);
    else {
      const enc = new TextEncoder().encode(joined.charAt(i));
      for (let k = 0; k < enc.length; k++) bytes.push(enc[k]);
    }
  }
  try {
    return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
  } catch {
    return joined;
  }
}

function unescapeIcalText(raw, params) {
  let s = String(raw == null ? "" : raw);
  if (params && params.ENCODING && params.ENCODING.toUpperCase() === "QUOTED-PRINTABLE") {
    s = decodeQuotedPrintable(s);
  }
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s.charAt(i);
    if (ch === "\\" && i + 1 < s.length) {
      const nxt = s.charAt(i + 1);
      if (nxt === "n" || nxt === "N") { out += "\n"; i++; continue; }
      if (nxt === "," || nxt === ";" || nxt === "\\") { out += nxt; i++; continue; }
    }
    out += ch;
  }
  return out;
}

function parseVTimezones(ics) {
  const map = Object.create(null);
  let pos = 0;
  while (true) {
    const start = ics.indexOf("BEGIN:VTIMEZONE", pos);
    if (start < 0) break;
    const end = ics.indexOf("END:VTIMEZONE", start);
    if (end < 0) break;
    pos = end + 13;

    const lines = unfoldBlockLines(ics.slice(start, end));
    let tzid = "";
    let mode = "";
    let cur = null;
    const standards = [];
    const daylights = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      if (line === "BEGIN:STANDARD") { mode = "STANDARD"; cur = { from: 0, to: 0, dtstart: null, rrule: null }; continue; }
      if (line === "END:STANDARD") { if (cur) standards.push(cur); mode = ""; cur = null; continue; }
      if (line === "BEGIN:DAYLIGHT") { mode = "DAYLIGHT"; cur = { from: 0, to: 0, dtstart: null, rrule: null }; continue; }
      if (line === "END:DAYLIGHT") { if (cur) daylights.push(cur); mode = ""; cur = null; continue; }
      const p = splitPropLine(line);
      if (!p) continue;
      if (!mode && p.name === "TZID") {
        tzid = p.value.trim();
        if (tzid.length >= 2 && tzid.charAt(0) === "\"" && tzid.charAt(tzid.length - 1) === "\"") {
          tzid = tzid.slice(1, -1);
        }
      } else if (cur) {
        if (p.name === "TZOFFSETFROM") cur.from = parseOffsetMin(p.value);
        else if (p.name === "TZOFFSETTO") cur.to = parseOffsetMin(p.value);
        else if (p.name === "DTSTART") cur.dtstart = parseIcalDateParts(p.value);
        else if (p.name === "RRULE") cur.rrule = parseRRule(p.value);
      }
    }

    if (tzid && (standards.length > 0 || daylights.length > 0)) {
      map[tzid] = { standards, daylights };
    }
  }
  return map;
}

function yearlyTransitionWallMs(rule, year) {
  const ds = rule.dtstart;
  let mo = ds.mo;
  let d = ds.d;
  if (rule.rrule && rule.rrule.byMonth && rule.rrule.byMonth.length > 0) mo = rule.rrule.byMonth[0];
  if (rule.rrule && rule.rrule.byDay && rule.rrule.byDay.length > 0) {
    const bd = rule.rrule.byDay[0];
    const setPos = rule.rrule.bySetPos ? rule.rrule.bySetPos[0] : 0;
    const calc = nthWeekdayInMonth(year, mo, bd.dow, bd.ord || setPos || 1);
    if (calc > 0) d = calc;
  } else if (rule.rrule && rule.rrule.byMonthDay && rule.rrule.byMonthDay.length > 0) {
    const md = rule.rrule.byMonthDay[0];
    d = md > 0 ? md : daysInMonth(year, mo) + md + 1;
  }
  return Date.UTC(year, mo - 1, d, ds.h, ds.mi, ds.s);
}

function latestRuleTransitionWallMs(rule, targetWall, targetYear) {
  if (!rule || !rule.dtstart) return -Infinity;
  const ds = rule.dtstart;
  const dtStartWall = Date.UTC(ds.y, ds.mo - 1, ds.d, ds.h, ds.mi, ds.s);
  if (dtStartWall > targetWall) return -Infinity;

  if (!rule.rrule || rule.rrule.freq !== "YEARLY") {
    return dtStartWall;
  }

  let untilWall = Infinity;
  let maxYear = targetYear;
  if (rule.rrule.until) {
    const u = rule.rrule.until;
    const rawUntil = Date.UTC(u.y, u.mo - 1, u.d, u.h, u.mi, u.s);
    untilWall = u.isUtc ? rawUntil + rule.from * 60000 : rawUntil;
    const uy = new Date(untilWall).getUTCFullYear();
    if (uy < maxYear) maxYear = uy;
  }

  const minYear = Math.max(ds.y, maxYear - 1);
  for (let cy = maxYear; cy >= minYear; cy--) {
    const tWall = yearlyTransitionWallMs(rule, cy);
    if (tWall >= dtStartWall && tWall <= targetWall && tWall <= untilWall) {
      return tWall;
    }
  }
  return dtStartWall <= untilWall ? dtStartWall : -Infinity;
}

function resolveVTimezoneOffsetMin(tz, y, mo, d, h, mi, s) {
  const targetWall = Date.UTC(y, mo - 1, d, h, mi, s);
  const all = tz.standards.concat(tz.daylights);
  let bestWall = -Infinity;
  let bestOff = null;

  for (let i = 0; i < all.length; i++) {
    const r = all[i];
    const tWall = latestRuleTransitionWallMs(r, targetWall, y);
    if (tWall > bestWall) {
      bestWall = tWall;
      bestOff = r.to;
    }
  }
  if (bestOff !== null) return bestOff;
  if (tz.standards.length > 0) return tz.standards[0].to;
  if (tz.daylights.length > 0) return tz.daylights[0].from;
  return 0;
}

const ianaFormatterCache = Object.create(null);

function ianaWallToUtcMs(tzid, y, mo, d, h, mi, s) {
  try {
    let fmt = ianaFormatterCache[tzid];
    if (fmt === false) return null;
    if (!fmt) {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tzid,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
      ianaFormatterCache[tzid] = fmt;
    }
    const targetWall = Date.UTC(y, mo - 1, d, h, mi, s);
    let guess = targetWall;
    for (let iter = 0; iter < 2; iter++) {
      const parts = fmt.formatToParts(new Date(guess));
      let py = y, pmo = mo, pd = d, ph = h, pmi = mi, ps = s;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (p.type === "year") py = parseInt(p.value, 10);
        else if (p.type === "month") pmo = parseInt(p.value, 10);
        else if (p.type === "day") pd = parseInt(p.value, 10);
        else if (p.type === "hour") ph = parseInt(p.value, 10) % 24;
        else if (p.type === "minute") pmi = parseInt(p.value, 10);
        else if (p.type === "second") ps = parseInt(p.value, 10);
      }
      const renderedWall = Date.UTC(py, pmo - 1, pd, ph, pmi, ps);
      const diff = renderedWall - targetWall;
      if (diff === 0) return guess;
      guess -= diff;
    }
    return guess;
  } catch {
    ianaFormatterCache[tzid] = false;
    return null;
  }
}

function datePartsToMs(parts, tzid, tzMap) {
  if (!parts) return NaN;
  if (parts.isDate) {
    return new Date(parts.y, parts.mo - 1, parts.d, 0, 0, 0, 0).getTime();
  }
  if (parts.isUtc) {
    return Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s);
  }
  if (tzid) {
    const cleanTz = tzid.replace(/^\/+/, "");
    if (tzMap && tzMap[tzid]) {
      const off = resolveVTimezoneOffsetMin(tzMap[tzid], parts.y, parts.mo, parts.d, parts.h, parts.mi, parts.s);
      return Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s) - off * 60000;
    }
    if (tzMap && tzMap[cleanTz]) {
      const off = resolveVTimezoneOffsetMin(tzMap[cleanTz], parts.y, parts.mo, parts.d, parts.h, parts.mi, parts.s);
      return Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s) - off * 60000;
    }
    if (/^(?:UTC|GMT|Z)$/i.test(cleanTz)) {
      return Date.UTC(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s);
    }
    const iana = ianaWallToUtcMs(cleanTz, parts.y, parts.mo, parts.d, parts.h, parts.mi, parts.s);
    if (iana !== null && !isNaN(iana)) return iana;
  }
  return new Date(parts.y, parts.mo - 1, parts.d, parts.h, parts.mi, parts.s, 0).getTime();
}

// ---- Meeting link extraction ------------------------------------------------

function cleanExtractedUrl(raw) {
  let s = String(raw || "").replace(/&amp;/gi, "&").trim();
  while (s.length > 0 && /[>)\],.;"'\\]$/.test(s)) {
    // Keep balanced closing parenthesis if URL itself contains '('
    if (s.charAt(s.length - 1) === ")" && s.indexOf("(") >= 0) break;
    s = s.slice(0, -1);
  }
  return s;
}

function getQueryParam(url, name) {
  const q = url.indexOf("?");
  if (q < 0) return null;
  let qs = url.slice(q + 1);
  const hash = qs.indexOf("#");
  if (hash >= 0) qs = qs.slice(0, hash);
  const pairs = qs.split("&");
  const target = name.toLowerCase();
  for (let i = 0; i < pairs.length; i++) {
    const eq = pairs[i].indexOf("=");
    if (eq <= 0) continue;
    if (pairs[i].slice(0, eq).toLowerCase() === target) {
      const val = pairs[i].slice(eq + 1).replace(/\+/g, " ");
      try { return decodeURIComponent(val); }
      catch { return val; }
    }
  }
  return null;
}

function extractUrlHost(url) {
  const m = /^https?:\/\/([^\/?#\\]+)/i.exec(url);
  if (!m) return "";
  const auth = m[1];
  // Reject URLs containing userinfo (user:pass@host spoofing)
  if (auth.indexOf("@") >= 0) return "";
  if (auth.charAt(0) === "[") {
    const rb = auth.indexOf("]");
    return rb > 0 ? auth.slice(0, rb + 1).toLowerCase() : "";
  }
  const colon = auth.indexOf(":");
  return (colon >= 0 ? auth.slice(0, colon) : auth).toLowerCase();
}

function unwrapRedirectUrl(raw) {
  let cur = cleanExtractedUrl(raw);
  for (let depth = 0; depth < 2; depth++) {
    if (!/^https?:\/\//i.test(cur)) return "";
    const host = extractUrlHost(cur);
    if (!host) return "";
    if (/\.safelinks\.protection\.outlook\.com$/i.test(host)) {
      const inner = getQueryParam(cur, "url");
      if (inner && /^https?:\/\//i.test(inner)) {
        cur = cleanExtractedUrl(inner);
        continue;
      }
    }
    if (/^(?:www\.)?google\.[a-z.]+$/i.test(host) && /^https?:\/\/[^/]+\/url\?/i.test(cur)) {
      const inner = getQueryParam(cur, "q") || getQueryParam(cur, "url");
      if (inner && /^https?:\/\//i.test(inner)) {
        cur = cleanExtractedUrl(inner);
        continue;
      }
    }
    break;
  }
  return extractUrlHost(cur) ? cur : "";
}

function detectVideoPlatform(url) {
  const host = extractUrlHost(url);
  if (!host) return null;
  if (host === "meet.google.com") return "Meet";
  if (host === "zoom.us" || /\.zoom\.us$/i.test(host) || /\.zoom\.com$/i.test(host)) {
    if (/\/(?:j|my|wc|s)\//i.test(url) || /zoom\.(?:us|com)\/\d/i.test(url)) return "Zoom";
  }
  if (host === "teams.microsoft.com" && /\/l\/meetup-join\//i.test(url)) return "Teams";
  if (host === "teams.live.com" && /\/meet\//i.test(url)) return "Teams";
  if (host === "telemost.yandex.ru" || host === "telemost.360.yandex.ru" || host === "telemost.yandex.com") return L.ctx.t("platform.telemost");
  if (host === "ktalk.ru" || /\.ktalk\.ru$/i.test(host)) return L.ctx.t("platform.talk");
  if (host === "jazz.sber.ru" || host === "salutejazz.ru" || /\.salutejazz\.ru$/i.test(host)) return "Jazz";
  if (host === "meet.jit.si") return "Jitsi";
  if (host === "webex.com" || /\.webex\.com$/i.test(host)) return "Webex";
  if (host === "discord.gg" || (host === "discord.com" && /\/channels\//i.test(url))) return "Discord";
  return null;
}

// A link that is a page of the calendar itself or a map, not a call: Yandex and Nextcloud put the event's web page into
// URL, people put a map into LOCATION. Such a link must not light the camera, set has_call or be opened by "Войти".
// shortcut: deny list by host prefix / path segment; extend when a feed shows another kind of non-call link.
function isNonCallUrl(url) {
  const host = extractUrlHost(url);
  if (!host) return true;
  if (/^(?:calendar|calendars|caldav|maps)\./i.test(host)) return true;
  if (host === "2gis.ru" || host === "2gis.com" || /\.2gis\.(?:ru|com)$/i.test(host)) return true;
  const path = url.replace(/^https?:\/\/[^\/?#]+/i, "").split(/[?#]/)[0];
  return /\/(?:calendar|calendars|maps)(?:\/|$)/i.test(path);
}

function findUrlsInText(text) {
  if (!text) return [];
  const matches = String(text).match(/https?:\/\/[^\s<>"'\]}]+/gi);
  return matches || [];
}

function extractMeetingLink(xGoogleConf, location, urlProp, description) {
  if (xGoogleConf) {
    const u = unwrapRedirectUrl(xGoogleConf);
    if (u) return { url: u, platform: detectVideoPlatform(u) || "Meet" };
  }

  const sources = [location, urlProp, description];
  for (let s = 0; s < sources.length; s++) {
    const urls = findUrlsInText(sources[s]);
    for (let i = 0; i < urls.length; i++) {
      const u = unwrapRedirectUrl(urls[i]);
      if (!u) continue;
      const plat = detectVideoPlatform(u);
      if (plat) return { url: u, platform: plat };
    }
  }

  if (urlProp) {
    const u = unwrapRedirectUrl(urlProp);
    if (u && !isNonCallUrl(u)) return { url: u, platform: L.ctx.t("platform.call") };
  }

  const locUrls = findUrlsInText(location);
  if (locUrls.length === 1) {
    const u = unwrapRedirectUrl(locUrls[0]);
    if (u && !isNonCallUrl(u)) return { url: u, platform: L.ctx.t("platform.call") };
  }

  return { url: "", platform: "" };
}

// ---- Fast two-pass VEVENT parsing -------------------------------------------

function quickExtractYmd(ics, blockStart, blockEnd, propToken) {
  let idx = ics.indexOf(propToken, blockStart);
  while (idx >= 0 && idx < blockEnd) {
    // Ensure property starts at line boundary
    if (idx === blockStart || ics.charCodeAt(idx - 1) === 10 || ics.charCodeAt(idx - 1) === 13) {
      const after = ics.charCodeAt(idx + propToken.length);
      if (after === 58 || after === 59) { // ':' or ';'
        const colon = ics.indexOf(":", idx + propToken.length);
        if (colon > 0 && colon + 9 <= blockEnd) {
          const y = parseFastDigits(ics, colon + 1, 4);
          const mo = parseFastDigits(ics, colon + 5, 2);
          const d = parseFastDigits(ics, colon + 7, 2);
          if (y >= 1900 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
            return y * 10000 + mo * 100 + d;
          }
        }
        return -1;
      }
    }
    idx = ics.indexOf(propToken, idx + propToken.length);
  }
  return -1;
}

// Поиск редкого свойства по событиям ленты. indexOf(token, blockStart) без конца ищет до конца ленты: если свойства
// нет вовсе (лента без повторов), каждое событие проходило весь остаток — 2500 событий × 3 свойства × сотни КБ, и разбор
// не укладывался в предел вызова 250 мс. Курсор помнит следующее вхождение: блоки идут вперёд, поиск — один раз на ленту.
function makePropScan(ics, token) {
  return { ics, token, at: -2 };
}

function scanFrom(sc, from) {
  if (sc.at === -1) return -1;                    // дальше в ленте вхождений нет
  if (sc.at < from) sc.at = sc.ics.indexOf(sc.token, from);
  return sc.at;
}

function hasRawProp(sc, blockStart, blockEnd) {
  const ics = sc.ics;
  let idx = scanFrom(sc, blockStart);
  while (idx >= 0 && idx < blockEnd) {
    if (idx === blockStart || ics.charCodeAt(idx - 1) === 10 || ics.charCodeAt(idx - 1) === 13) {
      const after = ics.charCodeAt(idx + sc.token.length);
      if (after === 58 || after === 59) return true;
    }
    idx = scanFrom(sc, idx + sc.token.length);
  }
  return false;
}

function parseIcsFeed(icsText, calendarName, minYmd, maxYmd) {
  const tzMap = parseVTimezones(icsText);
  const rawEvents = [];
  const scRrule = makePropScan(icsText, "RRULE");
  const scRdate = makePropScan(icsText, "RDATE");
  const scRecId = makePropScan(icsText, "RECURRENCE-ID");
  const scDuration = makePropScan(icsText, "DURATION");
  let pos = 0;

  while (true) {
    const start = icsText.indexOf("BEGIN:VEVENT", pos);
    if (start < 0) break;
    const end = icsText.indexOf("END:VEVENT", start + 12);
    if (end < 0) break;
    pos = end + 10;

    // Fast pre-filter before unfolding/allocating strings
    const hasRec = hasRawProp(scRrule, start + 12, end)
      || hasRawProp(scRdate, start + 12, end)
      || hasRawProp(scRecId, start + 12, end);
    if (!hasRec) {
      const endYmd = quickExtractYmd(icsText, start + 12, end, "DTEND");
      const startYmd = quickExtractYmd(icsText, start + 12, end, "DTSTART");
      const hasDuration = endYmd < 0 && hasRawProp(scDuration, start + 12, end);
      const cmpEnd = endYmd > 0 ? endYmd : startYmd;
      if (!hasDuration && cmpEnd > 0 && cmpEnd < minYmd) continue;
      if (startYmd > 0 && startYmd > maxYmd) continue;
    }

    const lines = unfoldBlockLines(icsText.slice(start + 12, end));

    let uid = "";
    let summary = "";
    let status = "";
    let transp = "";
    let msBusyStatus = "";
    let location = "";
    let description = "";
    let urlProp = "";
    let xGoogleConf = "";
    let dtStart = null;
    let dtStartTz = "";
    let dtEnd = null;
    let dtEndTz = "";
    let durationRaw = "";
    let rrule = null;
    let recId = null;
    let recIdTz = "";
    const exdates = [];
    const rdates = [];
    const attendees = [];

    let subDepth = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line) continue;
      const upperLine = line.toUpperCase();
      if (upperLine.indexOf("BEGIN:") === 0) { subDepth++; continue; }
      if (upperLine.indexOf("END:") === 0) { if (subDepth > 0) subDepth--; continue; }
      if (subDepth > 0) continue;
      const p = splitPropLine(line);
      if (!p) continue;
      const n = p.name;
      if (n === "UID") uid = p.value.trim();
      else if (n === "SUMMARY") summary = unescapeIcalText(p.value, p.params);
      else if (n === "STATUS") status = p.value.trim().toUpperCase();
      else if (n === "TRANSP") transp = p.value.trim().toUpperCase();
      else if (n === "X-MICROSOFT-CDO-BUSYSTATUS") msBusyStatus = p.value.trim().toUpperCase();
      else if (n === "LOCATION") location = unescapeIcalText(p.value, p.params);
      else if (n === "DESCRIPTION") description = unescapeIcalText(p.value, p.params);
      else if (n === "URL") urlProp = p.value.trim();
      else if (n === "X-GOOGLE-CONFERENCE") xGoogleConf = p.value.trim();
      else if (n === "DTSTART") {
        dtStart = parseIcalDateParts(p.value);
        dtStartTz = (p.params && p.params.TZID) ? p.params.TZID : "";
        if (dtStart && p.params && p.params.VALUE && p.params.VALUE.toUpperCase() === "DATE") {
          dtStart.isDate = true;
        }
      } else if (n === "DTEND") {
        dtEnd = parseIcalDateParts(p.value);
        dtEndTz = (p.params && p.params.TZID) ? p.params.TZID : "";
        if (dtEnd && p.params && p.params.VALUE && p.params.VALUE.toUpperCase() === "DATE") {
          dtEnd.isDate = true;
        }
      } else if (n === "DURATION") {
        durationRaw = p.value.trim();
      } else if (n === "RRULE") {
        rrule = parseRRule(p.value);
      } else if (n === "RECURRENCE-ID") {
        recId = parseIcalDateParts(p.value);
        recIdTz = (p.params && p.params.TZID) ? p.params.TZID : "";
        if (recId && p.params && p.params.VALUE && p.params.VALUE.toUpperCase() === "DATE") {
          recId.isDate = true;
        }
      } else if (n === "EXDATE") {
        const exTz = (p.params && p.params.TZID) ? p.params.TZID : "";
        const isDate = !!(p.params && p.params.VALUE && p.params.VALUE.toUpperCase() === "DATE");
        const items = p.value.split(",");
        for (let k = 0; k < items.length; k++) {
          const ep = parseIcalDateParts(items[k]);
          if (ep) {
            if (isDate) ep.isDate = true;
            exdates.push({ parts: ep, tzid: exTz });
          }
        }
      } else if (n === "RDATE") {
        const rdTz = (p.params && p.params.TZID) ? p.params.TZID : "";
        const isDate = !!(p.params && p.params.VALUE && p.params.VALUE.toUpperCase() === "DATE");
        const items = p.value.split(",");
        for (let k = 0; k < items.length; k++) {
          // VALUE=PERIOD: "start/end" or "start/duration" — the occurrence lasts that long, not DTSTART..DTEND
          const halves = items[k].split("/");
          const rp = parseIcalDateParts(halves[0]);
          if (rp) {
            if (isDate) rp.isDate = true;
            rdates.push({ parts: rp, tzid: rdTz, periodEnd: halves.length > 1 ? halves[1].trim() : "" });
          }
        }
      } else if (n === "ATTENDEE") {
        const mail = p.value.trim().replace(/^mailto:/i, "").toLowerCase();
        const partstat = (p.params && p.params.PARTSTAT) ? p.params.PARTSTAT.toUpperCase() : "";
        if (mail) attendees.push({ email: mail, partstat });
      }
    }

    if (!dtStart) continue;
    const startMs = datePartsToMs(dtStart, dtStartTz, tzMap);
    if (isNaN(startMs)) continue;

    let endMs;
    if (dtEnd) {
      endMs = datePartsToMs(dtEnd, dtEndTz || dtStartTz, tzMap);
      if (isNaN(endMs) || endMs < startMs) endMs = startMs + (dtStart.isDate ? DAY_MS : 1800000);
    } else if (durationRaw) {
      const dur = parseDurationMs(durationRaw);
      endMs = startMs + (dur > 0 ? dur : (dtStart.isDate ? DAY_MS : 1800000));
    } else {
      endMs = startMs + (dtStart.isDate ? DAY_MS : 1800000);
    }

    const link = extractMeetingLink(xGoogleConf, location, urlProp, description);
    const recIdMs = recId ? datePartsToMs(recId, recIdTz || dtStartTz, tzMap) : NaN;

    const exMs = [];
    for (let k = 0; k < exdates.length; k++) {
      const ms = datePartsToMs(exdates[k].parts, exdates[k].tzid || dtStartTz, tzMap);
      if (!isNaN(ms)) exMs.push(ms);
    }
    const rdMs = []; // { ms, durMs } — durMs < 0: the master's duration
    for (let k = 0; k < rdates.length; k++) {
      const rd = rdates[k];
      const ms = datePartsToMs(rd.parts, rd.tzid || dtStartTz, tzMap);
      if (isNaN(ms)) continue;
      let durMs = -1;
      if (/^[+-]?P/i.test(rd.periodEnd)) {
        durMs = parseDurationMs(rd.periodEnd);
      } else if (rd.periodEnd) {
        const endMsP = datePartsToMs(parseIcalDateParts(rd.periodEnd), rd.tzid || dtStartTz, tzMap);
        if (!isNaN(endMsP)) durMs = endMsP - ms;
      }
      rdMs.push({ ms, durMs: durMs > 0 ? durMs : -1 });
    }

    const cleanTitle = summary.trim() || L.ctx.t("untitled");
    const isFree = transp === "TRANSPARENT"
      || msBusyStatus === "FREE"
      || /^(free|свободно)$/i.test(cleanTitle);

    rawEvents.push({
      uid,
      title: cleanTitle,
      status,
      isFree,
      location: location.trim(),
      calendarName,
      joinUrl: link.url,
      platform: link.platform,
      allDay: !!dtStart.isDate,
      dtStart,
      dtStartTz,
      startMs,
      endMs,
      durMs: Math.max(0, endMs - startMs),
      rrule,
      recIdMs,
      recIdAllDay: !!(recId && recId.isDate),
      exMs,
      rdMs,
      attendees,
    });
  }

  return { tzMap, rawEvents };
}

// ---- Recurrence expansion ---------------------------------------------------

function isDeclinedByUser(ev, userEmail) {
  if (!userEmail || !ev.attendees || ev.attendees.length === 0) return false;
  for (let i = 0; i < ev.attendees.length; i++) {
    if (ev.attendees[i].email === userEmail && ev.attendees[i].partstat === "DECLINED") {
      return true;
    }
  }
  return false;
}

function makeWallMs(y, mo, d, ev, tzMap) {
  return datePartsToMs(
    { y, mo, d, h: ev.dtStart.h, mi: ev.dtStart.mi, s: ev.dtStart.s, isDate: ev.allDay, isUtc: ev.dtStart.isUtc },
    ev.dtStartTz,
    tzMap
  );
}

function expandRRuleEvents(ev, tzMap, winStart, winEnd, overrideSet) {
  const out = [];
  const r = ev.rrule;
  if (!r && ev.rdMs.length === 0) return out;

  const untilMs = r && r.until
    ? (r.until.isDate
      ? new Date(r.until.y, r.until.mo - 1, r.until.d, 23, 59, 59, 999).getTime()
      : datePartsToMs(r.until, ev.dtStartTz, tzMap))
    : Infinity;

  const limitEnd = Math.min(winEnd, untilMs);
  if (ev.startMs > limitEnd) return out;

  const exSet = Object.create(null);
  for (let i = 0; i < ev.exMs.length; i++) {
    exSet[ev.allDay ? localDayKey(ev.exMs[i]) : Math.round(ev.exMs[i] / 60000)] = true;
  }

  let countEmitted = 0;
  let iters = 0;

  // One occurrence of the set: inside the window, not EXDATE'd, not replaced by a RECURRENCE-ID override.
  function pushOcc(occStart, durMs) {
    const occEnd = occStart + (durMs > 0 ? durMs : ev.durMs);
    if (occEnd <= winStart || occStart > winEnd) return;
    const occKey = ev.allDay ? localDayKey(occStart) : Math.round(occStart / 60000);
    if (exSet[occKey]) return;
    if (ev.uid && overrideSet[ev.uid + "|" + occKey]) return;
    out.push({
      uid: ev.uid,
      title: ev.title,
      location: ev.location,
      calendarName: ev.calendarName,
      joinUrl: ev.joinUrl,
      platform: ev.platform,
      allDay: ev.allDay,
      startMs: occStart,
      endMs: occEnd,
    });
  }

  function tryEmit(occStart) {
    if (occStart < ev.startMs) return true;
    if (occStart > untilMs) return false;
    countEmitted++;
    if (r.count > 0 && countEmitted > r.count) return false;
    if (occStart > winEnd) return false;
    pushOcc(occStart);
    return true;
  }

  // RDATE adds occurrences on top of RRULE (same start may repeat: mergeAndDedupeEvents drops it by uid + start).
  for (let i = 0; i < ev.rdMs.length; i++) pushOcc(ev.rdMs[i].ms, ev.rdMs[i].durMs);
  if (!r) {
    pushOcc(ev.startMs); // RDATE without RRULE: the set is DTSTART plus the RDATEs
    return out;
  }

  const ds = ev.dtStart;
  const interval = r.interval;

  if (r.freq === "DAILY") {
    let curUtc = Date.UTC(ds.y, ds.mo - 1, ds.d);
    if (!r.count) {
      const targetStart = winStart - ev.durMs - DAY_MS;
      if (targetStart > curUtc) {
        const skip = Math.floor((targetStart - curUtc) / (interval * DAY_MS));
        if (skip > 0) curUtc += skip * interval * DAY_MS;
      }
    }
    const daySet = r.byDay ? Object.create(null) : null;
    if (daySet) { for (let j = 0; j < r.byDay.length; j++) daySet[r.byDay[j].dow] = true; }
    const monthSet = r.byMonth ? Object.create(null) : null;
    if (monthSet) { for (let j = 0; j < r.byMonth.length; j++) monthSet[r.byMonth[j]] = true; }

    while (iters < MAX_RRULE_ITERS) {
      iters++;
      const dt = new Date(curUtc);
      const y = dt.getUTCFullYear();
      const mo = dt.getUTCMonth() + 1;
      const d = dt.getUTCDate();
      let ok = true;
      if (monthSet && !monthSet[mo]) ok = false;
      if (ok && daySet && !daySet[dt.getUTCDay()]) ok = false;
      if (ok && r.byMonthDay) {
        const dim = daysInMonth(y, mo);
        let matchMd = false;
        for (let j = 0; j < r.byMonthDay.length; j++) {
          const md = r.byMonthDay[j];
          const targetDay = md > 0 ? md : dim + md + 1;
          if (d === targetDay) { matchMd = true; break; }
        }
        if (!matchMd) ok = false;
      }
      if (ok) {
        const occ = makeWallMs(y, mo, d, ev, tzMap);
        if (!tryEmit(occ)) break;
      } else if (curUtc > limitEnd + DAY_MS) {
        break;
      }
      curUtc += interval * DAY_MS;
    }
  } else if (r.freq === "WEEKLY") {
    const startDateUtc = Date.UTC(ds.y, ds.mo - 1, ds.d);
    const startDow = new Date(startDateUtc).getUTCDay();
    const wkst = r.wkst;
    const rawOffsets = r.byDay && r.byDay.length > 0
      ? r.byDay.map(b => (b.dow - wkst + 7) % 7)
      : [(startDow - wkst + 7) % 7];
    rawOffsets.sort((a, b) => a - b);
    const offsets = [];
    for (let j = 0; j < rawOffsets.length; j++) {
      if (j === 0 || rawOffsets[j] !== rawOffsets[j - 1]) offsets.push(rawOffsets[j]);
    }

    const monthSet = r.byMonth ? Object.create(null) : null;
    if (monthSet) { for (let j = 0; j < r.byMonth.length; j++) monthSet[r.byMonth[j]] = true; }

    let weekAnchorUtc = startDateUtc - ((startDow - wkst + 7) % 7) * DAY_MS;
    if (!r.count) {
      const targetStart = winStart - ev.durMs - 7 * DAY_MS;
      if (targetStart > weekAnchorUtc) {
        const skipWeeks = Math.floor((targetStart - weekAnchorUtc) / (interval * 7 * DAY_MS));
        if (skipWeeks > 0) weekAnchorUtc += skipWeeks * interval * 7 * DAY_MS;
      }
    }

    let stop = false;
    while (!stop && iters < MAX_RRULE_ITERS) {
      iters++;
      const weekDays = [];
      for (let j = 0; j < offsets.length; j++) {
        const dayUtc = weekAnchorUtc + offsets[j] * DAY_MS;
        if (monthSet && !monthSet[new Date(dayUtc).getUTCMonth() + 1]) continue;
        weekDays.push(dayUtc);
      }
      const picked = applySetPos(weekDays, r.bySetPos);
      for (let j = 0; j < picked.length; j++) {
        if (picked[j] < startDateUtc) continue;
        const dt = new Date(picked[j]);
        const occ = makeWallMs(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), ev, tzMap);
        if (!tryEmit(occ)) { stop = true; break; }
      }
      weekAnchorUtc += interval * 7 * DAY_MS;
    }
  } else if (r.freq === "MONTHLY") {
    let totalMonths = ds.y * 12 + (ds.mo - 1);
    if (!r.count) {
      const wd = new Date(winStart - ev.durMs);
      const targetMonths = wd.getUTCFullYear() * 12 + wd.getUTCMonth() - 1;
      if (targetMonths > totalMonths) {
        const skip = Math.floor((targetMonths - totalMonths) / interval);
        if (skip > 0) totalMonths += skip * interval;
      }
    }

    let stop = false;
    while (!stop && iters < MAX_RRULE_ITERS) {
      iters++;
      const y = Math.floor(totalMonths / 12);
      const mo = (totalMonths % 12) + 1;
      const dim = daysInMonth(y, mo);
      const candidateDays = [];

      if (r.byDay && r.byDay.length > 0) {
        for (let j = 0; j < r.byDay.length; j++) {
          const bd = r.byDay[j];
          if (bd.ord !== 0) {
            const d = nthWeekdayInMonth(y, mo, bd.dow, bd.ord);
            if (d > 0) candidateDays.push(d);
          } else {
            for (let d = 1; d <= dim; d++) {
              if (new Date(Date.UTC(y, mo - 1, d)).getUTCDay() === bd.dow) candidateDays.push(d);
            }
          }
        }
      } else if (r.byMonthDay && r.byMonthDay.length > 0) {
        for (let j = 0; j < r.byMonthDay.length; j++) {
          const md = r.byMonthDay[j];
          const d = md > 0 ? md : dim + md + 1;
          if (d >= 1 && d <= dim) candidateDays.push(d);
        }
      } else if (ds.d <= dim) {
        candidateDays.push(ds.d);
      }

      const monthDays = applySetPos(uniqueSorted(candidateDays), r.bySetPos);
      for (let j = 0; j < monthDays.length; j++) {
        const occ = makeWallMs(y, mo, monthDays[j], ev, tzMap);
        if (!tryEmit(occ)) { stop = true; break; }
      }
      totalMonths += interval;
    }
  } else if (r.freq === "YEARLY") {
    let y = ds.y;
    if (!r.count) {
      const wd = new Date(winStart - ev.durMs);
      const targetYear = wd.getUTCFullYear() - 1;
      if (targetYear > y) {
        const skip = Math.floor((targetYear - y) / interval);
        if (skip > 0) y += skip * interval;
      }
    }

    let stop = false;
    while (!stop && iters < MAX_RRULE_ITERS) {
      iters++;
      const rawMonths = r.byMonth && r.byMonth.length > 0 ? r.byMonth.slice().sort((a, b) => a - b) : [ds.mo];
      const months = [];
      for (let j = 0; j < rawMonths.length; j++) {
        if (j === 0 || rawMonths[j] !== rawMonths[j - 1]) months.push(rawMonths[j]);
      }
      const yearDays = []; // mo * 100 + d: BYSETPOS counts over the whole year's set
      for (let mIdx = 0; mIdx < months.length; mIdx++) {
        const mo = months[mIdx];
        const dim = daysInMonth(y, mo);
        const add = (d) => yearDays.push(mo * 100 + d);
        if (r.byDay && r.byDay.length > 0) {
          for (let j = 0; j < r.byDay.length; j++) {
            const bd = r.byDay[j];
            if (bd.ord !== 0) {
              const d = nthWeekdayInMonth(y, mo, bd.dow, bd.ord);
              if (d > 0) add(d);
            } else {
              for (let d = 1; d <= dim; d++) {
                if (new Date(Date.UTC(y, mo - 1, d)).getUTCDay() === bd.dow) add(d);
              }
            }
          }
        } else if (r.byMonthDay && r.byMonthDay.length > 0) {
          for (let j = 0; j < r.byMonthDay.length; j++) {
            const md = r.byMonthDay[j];
            const d = md > 0 ? md : dim + md + 1;
            if (d >= 1 && d <= dim) add(d);
          }
        } else if (ds.d <= dim) {
          add(ds.d);
        }
      }
      const picked = applySetPos(uniqueSorted(yearDays), r.bySetPos);
      for (let j = 0; j < picked.length; j++) {
        const occ = makeWallMs(y, Math.floor(picked[j] / 100), picked[j] % 100, ev, tzMap);
        if (!tryEmit(occ)) { stop = true; break; }
      }
      y += interval;
    }
  }

  return out;
}

function expandParsedFeed(parsed, winStart, winEnd, userEmail, calendarNameOverride, hideFree) {
  const overrideSet = Object.create(null);
  const raw = parsed.rawEvents;

  for (let i = 0; i < raw.length; i++) {
    const ev = raw[i];
    if (!isNaN(ev.recIdMs) && ev.uid) {
      const k = ev.uid + "|" + (ev.recIdAllDay ? localDayKey(ev.recIdMs) : Math.round(ev.recIdMs / 60000));
      overrideSet[k] = true;
    }
  }

  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const ev = raw[i];
    if (ev.status === "CANCELLED") continue;
    if (hideFree && !ev.allDay && ev.isFree) continue;
    if (isDeclinedByUser(ev, userEmail)) continue;

    const calName = calendarNameOverride || ev.calendarName;
    if ((ev.rrule || ev.rdMs.length > 0) && isNaN(ev.recIdMs)) {
      const expanded = expandRRuleEvents(ev, parsed.tzMap, winStart, winEnd, overrideSet);
      for (let j = 0; j < expanded.length; j++) {
        expanded[j].calendarName = calName;
        out.push(expanded[j]);
      }
    } else if (ev.endMs > winStart && ev.startMs <= winEnd) {
      out.push({
        uid: ev.uid,
        title: ev.title,
        location: ev.location,
        calendarName: calName,
        joinUrl: ev.joinUrl,
        platform: ev.platform,
        allDay: ev.allDay,
        startMs: ev.startMs,
        endMs: ev.endMs,
      });
    }
  }
  return out;
}

const FREE_BUSY_ONLY_RE = /^(busy|free|tentative|out of office|working elsewhere|занято|свободно|под вопросом|нет на месте)$/i;

function isFreeBusyOnlyEvents(events) {
  let timedCount = 0;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.allDay) continue;
    timedCount++;
    if (ev.joinUrl || !FREE_BUSY_ONLY_RE.test(String(ev.title || "").trim())) return false;
  }
  return timedCount > 0;
}

function mergeAndDedupeEvents(lists) {
  const byKey = Object.create(null);
  const result = [];
  for (let l = 0; l < lists.length; l++) {
    const arr = lists[l];
    for (let i = 0; i < arr.length; i++) {
      const ev = arr[i];
      const key = ev.uid
        ? (ev.uid + ":" + Math.round(ev.startMs / 1000))
        : (ev.title + ":" + Math.round(ev.startMs / 1000) + ":" + Math.round(ev.endMs / 1000));
      const existing = byKey[key];
      if (existing) {
        if (!existing.joinUrl && ev.joinUrl) {
          existing.joinUrl = ev.joinUrl;
          existing.platform = ev.platform;
        }
        continue;
      }
      byKey[key] = ev;
      result.push(ev);
    }
  }
  result.sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs));
  return result;
}

// ---- Plugin -----------------------------------------------------------------

definePlugin({
  cards: {
    agenda: {
      label: "Календарь · расписание",
      type: "list",
      families: ["M", "H", "L"],
      input: { tap: "join", hold: "@full" },
    },
    next: {
      label: "Календарь · ближайшая",
      type: "status",
      families: ["S", "M", "W"],
      input: { tap: "join", hold: "@full" },
      fields: {
        is_on: { label: "Идёт встреча", kind: "bool" },
        number: { label: "Минут", kind: "number", unit: "мин" },
        state: { label: "Состояние", kind: "string" },
      },
    },
    countdown: {
      label: "Календарь · таймер",
      type: "timer",
      families: ["S", "M", "W", "H", "XL"],
      input: { tap: "join", hold: "@full" },
      fields: {
        is_on: { label: "Идёт встреча", kind: "bool" },
        state: { label: "Состояние", kind: "string" },
      },
    },
  },

  activate(ctx) {
    L.ctx = ctx;
    const STALE_SEC = 86400;
    const runners = Object.create(null); // inst.id -> runner
    const runnerOrder = [];
    let activeNoticeId = 0;
    let activeNoticeUrl = "";
    const NOTICE_KEEP_MS = 15 * 60000; // a notice holds 90 s (host cap 600 s): older stored entries are void

    // The reminded meeting's link outlives a plugin restart: the notice stays on the device, the host numbers notices
    // afresh per run, so the entry is matched by number and kept only for the notice's lifetime.
    function rememberNotice(id, url) {
      if (id > 0) ctx.storage.set("notice", { id, url, at: Date.now() });
    }

    function noticeUrlOf(id) {
      if (id > 0 && id === activeNoticeId && activeNoticeUrl) return activeNoticeUrl;
      const st = ctx.storage.get("notice");
      if (!st || typeof st !== "object" || !id || st.id !== id) return "";
      return Date.now() - Number(st.at) < NOTICE_KEEP_MS ? String(st.url || "") : "";
    }

    function forgetNotice(id) {
      const st = ctx.storage.get("notice");
      if (st && typeof st === "object" && (!id || st.id === id)) ctx.storage.delete("notice");
      if (!id || id === activeNoticeId) {
        activeNoticeId = 0;
        activeNoticeUrl = "";
      }
    }

    // inst.name is the first filled text field: with "name" left empty that is userEmail — never show it as the name.
    function instName(inst) {
      return String(inst.settings.get("name") || "").trim() || ctx.t("calendar_n", { n: inst.id });
    }

    function readSharedConfig() {
      const pollMin = Math.max(1, Math.min(60, Number(ctx.settings.get("pollMin")) || 5));
      const lookaheadHours = Math.max(6, Math.min(72, Number(ctx.settings.get("lookaheadHours")) || 24));
      const hideFreeRaw = ctx.settings.get("hideFree");
      const hideFree = hideFreeRaw === undefined || hideFreeRaw === null ? true : !!hideFreeRaw;
      const showAllDay = !!ctx.settings.get("showAllDay");
      const warnMin = Math.max(1, Math.min(60, Number(ctx.settings.get("warnMin")) || 15));
      const alarmMin = Math.max(1, Math.min(30, Number(ctx.settings.get("alarmMin")) || 5));
      const remindMode = String(ctx.settings.get("remindMode") || "screen");
      const remindMinRaw = ctx.settings.get("remindMin");
      const remindMin = Math.max(0, Math.min(30, remindMinRaw === undefined || remindMinRaw === null ? 5 : Number(remindMinRaw)));
      return { pollMin, lookaheadHours, hideFree, showAllDay, warnMin, alarmMin, remindMode, remindMin };
    }

    function loadNotified(now) {
      const raw = ctx.storage.get("notified");
      const map = Object.create(null);
      if (raw && typeof raw === "object") {
        const keys = Object.keys(raw);
        for (let i = 0; i < keys.length; i++) {
          const ts = Number(raw[keys[i]]);
          if (ts > 0 && now - ts < 48 * 3600000) map[keys[i]] = ts;
        }
      }
      return map;
    }

    function selectFocus(timedEvents, now, lookaheadMs) {
      const active = [];
      const upcoming = [];
      const horizon = now + lookaheadMs;
      for (let i = 0; i < timedEvents.length; i++) {
        const ev = timedEvents[i];
        if (ev.startMs <= now && ev.endMs > now) active.push(ev);
        else if (ev.startMs > now && ev.startMs <= horizon) upcoming.push(ev);
      }

      // 1. Imminent upcoming meeting (<= 2 min) takes priority so user can join next call
      if (upcoming.length > 0 && upcoming[0].startMs - now <= 2 * 60000) {
        const soonestStart = upcoming[0].startMs;
        let pick = upcoming[0];
        for (let i = 1; i < upcoming.length; i++) {
          if (upcoming[i].startMs !== soonestStart) break;
          if (!pick.joinUrl && upcoming[i].joinUrl) pick = upcoming[i];
        }
        return { focus: pick, mode: "upcoming", active, upcoming };
      }

      // 2. Active meeting: prefer the one that started later, then the one with joinUrl
      if (active.length > 0) {
        active.sort((a, b) =>
          (b.startMs - a.startMs)
          || ((b.joinUrl ? 1 : 0) - (a.joinUrl ? 1 : 0))
          || (a.endMs - b.endMs)
        );
        return { focus: active[0], mode: "in_meeting", active, upcoming };
      }

      // 3. Nearest future meeting within horizon
      if (upcoming.length > 0) {
        const earliest = upcoming[0].startMs;
        let pick = upcoming[0];
        for (let i = 1; i < upcoming.length; i++) {
          if (upcoming[i].startMs !== earliest) break;
          if (!pick.joinUrl && upcoming[i].joinUrl) pick = upcoming[i];
        }
        return { focus: pick, mode: "upcoming", active, upcoming };
      }

      return { focus: null, mode: "free", active, upcoming };
    }

    function pickGlobalJoinTarget() {
      const now = Date.now();
      let bestWithLink = null;
      let bestRank = 9;
      let anyFocus = null;

      for (let i = 0; i < runnerOrder.length; i++) {
        const r = runners[runnerOrder[i]];
        if (!r || !r.focus) continue;
        if (!anyFocus) anyFocus = r;
        if (!r.focus.joinUrl) continue;
        // Priority: 0 = imminent upcoming (<= 2 min), 1 = active meeting, 2 = upcoming
        const rank = (r.focusMode === "upcoming" && r.focus.startMs - now <= 2 * 60000)
          ? 0
          : (r.focusMode === "in_meeting" ? 1 : 2);
        if (!bestWithLink
          || rank < bestRank
          || (rank === bestRank && r.focus.startMs < bestWithLink.focus.startMs)) {
          bestWithLink = r;
          bestRank = rank;
        }
      }
      return { bestWithLink, anyFocus };
    }

    function syncJoinAction() {
      const cfg = readSharedConfig();
      const now = Date.now();
      const { bestWithLink, anyFocus } = pickGlobalJoinTarget();

      if (bestWithLink && bestWithLink.focus) {
        const ev = bestWithLink.focus;
        const minsUntil = Math.max(0, Math.ceil((ev.startMs - now) / 60000));
        const inMeeting = bestWithLink.focusMode === "in_meeting";
        const when = inMeeting ? ctx.t("until", { time: hhmm(ev.endMs) }) : hhmm(ev.startMs);
        ctx.actions.join.enable(true);
        ctx.actions.join.state({
          on: inMeeting,
          alarm: bestWithLink.focusMode === "upcoming" && minsUntil <= cfg.alarmMin,
          text: fitUtf8(ev.title, 36),
          detail: fitUtf8(when + (ev.platform ? " · " + ev.platform : ""), 36),
          glyph: "video-camera",
        });
      } else if (anyFocus) {
        ctx.actions.join.enable(false, ctx.t("no_call_link"));
        ctx.actions.join.state(null);
      } else {
        ctx.actions.join.enable(false, ctx.t("no_meetings"));
        ctx.actions.join.state(null);
      }
    }

    // Declare entities per instance (first instance keeps base names for backwards compatibility)
    const entityDecls = [];
    ctx.instances.each((inst) => {
      const prefix = inst.id && inst.id !== "1" ? (inst.id + ".") : "";
      const suffix = ctx.instances.list().length > 1 ? (" (" + instName(inst) + ")") : "";
      entityDecls.push(
        { id: prefix + "in_meeting", label: ctx.t("entity.in_meeting") + suffix, kind: "bool", stalenessSec: STALE_SEC },
        { id: prefix + "minutes_to_next", label: ctx.t("entity.minutes_to_next") + suffix, kind: "number", unit: ctx.t("unit.min"), stalenessSec: STALE_SEC },
        { id: prefix + "minutes_left", label: ctx.t("entity.minutes_left") + suffix, kind: "number", unit: ctx.t("unit.min"), stalenessSec: STALE_SEC },
        { id: prefix + "today_count", label: ctx.t("entity.today_count") + suffix, kind: "number", stalenessSec: STALE_SEC },
        { id: prefix + "next_title", label: ctx.t("entity.next_title") + suffix, kind: "string", stalenessSec: STALE_SEC },
        { id: prefix + "has_call", label: ctx.t("entity.has_call") + suffix, kind: "bool", stalenessSec: STALE_SEC }
      );
    });
    if (entityDecls.length > 0) ctx.entities.declare(entityDecls);

    function createRunner(inst) {
      const entPrefix = inst.id && inst.id !== "1" ? (inst.id + ".") : "";
      const runner = {
        inst,
        focus: null,
        focusMode: "free",
        feedCache: null, // { url, etag, lastModified, parsed, maxYmd }
        lastTimerKey: "",
        localTimerId: 0,
        pollHandle: null,
        inflight: null, // promise of the poll run under way
        waiters: [], // refreshNow() callers waiting for the next poll run to finish
        pollMin: 0,
        renderNow: null,
        refreshNow: null,
        startPoll: null,
        applySettings: null,
      };

      function clearLocalTimer() {
        if (runner.localTimerId) {
          ctx.timers.clear(runner.localTimerId);
          runner.localTimerId = 0;
        }
      }

      function readInstConfig() {
        const url = normalizeFeedUrl(inst.settings.get("url"));
        const name = instName(inst);
        const userEmail = String(inst.settings.get("userEmail") || "").trim().toLowerCase();
        return { url, name, userEmail };
      }

      function checkReminders(timedEvents, cfg, now) {
        if (cfg.remindMode === "off") return;
        const notified = loadNotified(now);
        let dirty = false;
        const remindMs = cfg.remindMin * 60000;

        for (let i = 0; i < timedEvents.length; i++) {
          const ev = timedEvents[i];
          if (ev.endMs <= now) continue;
          const winOpen = ev.startMs - remindMs;
          const winClose = ev.startMs + 60000;
          if (now < winOpen || now > winClose) continue;
          const nkey = inst.id + ":" + (ev.uid || ev.title) + ":" + Math.round(ev.startMs / 1000);
          if (notified[nkey]) continue;

          notified[nkey] = now;
          dirty = true;

          const minsUntil = Math.max(0, Math.ceil((ev.startMs - now) / 60000));
          if (cfg.remindMode === "toast") {
            const msg = hhmm(ev.startMs) + (ev.platform ? " · " + ev.platform : "");
            ctx.toast(minsUntil <= 1 ? "critical" : "warn", fitUtf8(ev.title, 40), fitUtf8(msg, 40));
          } else if (cfg.remindMode === "screen") {
            const buttons = ev.joinUrl
              ? [{ icon: "video-camera", action: "join_notice", primary: true }, { icon: "x", action: "dismiss" }]
              : [{ icon: "check-circle", action: "dismiss", primary: true }];
            activeNoticeUrl = ev.joinUrl || "";
            activeNoticeId = ctx.screen.notify({
              tone: minsUntil <= 1 ? "red" : "violet",
              title: fitUtf8(ev.title, 40),
              value: hhmm(ev.startMs),
              word: fitUtf8(ev.platform || ctx.t("meeting"), 23),
              buttons,
              hold: { sec: 90, action: "dismiss" },
            });
            rememberNotice(activeNoticeId, activeNoticeUrl);
          }
          break;
        }

        if (dirty) ctx.storage.set("notified", notified);
      }

      function scheduleNextLocalTick(timedEvents, cfg, now) {
        clearLocalTimer();
        const nextMinute = (Math.floor(now / 60000) + 1) * 60000 + 50;
        let nextAt = nextMinute;

        for (let i = 0; i < timedEvents.length; i++) {
          const ev = timedEvents[i];
          const points = [
            ev.startMs,
            ev.endMs,
            ev.startMs - 2 * 60000,
            ev.startMs - cfg.warnMin * 60000,
            ev.startMs - cfg.alarmMin * 60000,
            ev.startMs - cfg.remindMin * 60000,
          ];
          for (let j = 0; j < points.length; j++) {
            const pt = points[j];
            if (pt > now + 100 && pt < nextAt) nextAt = pt;
          }
        }

        const delay = Math.max(250, Math.min(60000, nextAt - now));
        runner.localTimerId = ctx.timers.setTimeout(() => {
          runner.localTimerId = 0;
          renderNow();
        }, delay);
      }

      function clearCards() {
        clearLocalTimer();
        runner.focus = null;
        runner.focusMode = "free";
        runner.lastTimerKey = "";
        inst.cards.agenda.remove();
        inst.cards.next.remove();
        inst.cards.countdown.remove();
        const entMap = Object.create(null);
        entMap[entPrefix + "in_meeting"] = false;
        entMap[entPrefix + "minutes_to_next"] = null;
        entMap[entPrefix + "minutes_left"] = null;
        entMap[entPrefix + "today_count"] = 0;
        entMap[entPrefix + "next_title"] = null;
        entMap[entPrefix + "has_call"] = false;
        ctx.entities.setMany(entMap);
        syncJoinAction();
      }

      function renderNow() {
        const icfg = readInstConfig();
        if (!icfg.url || !runner.feedCache || !runner.feedCache.parsed) {
          clearCards();
          return { todayRemaining: 0, freeBusyOnly: false };
        }

        const cfg = readSharedConfig();
        const now = Date.now();
        const lookaheadMs = cfg.lookaheadHours * 3600000;
        const winStart = now - 12 * 3600000;
        const winEnd = now + lookaheadMs;
        const todayStart = startOfLocalDay(now);
        const tomorrowStart = addLocalDays(now, 1);
        const afterTomorrowStart = addLocalDays(now, 2);

        const expanded = expandParsedFeed(
          runner.feedCache.parsed,
          winStart,
          winEnd,
          icfg.userEmail,
          icfg.name,
          cfg.hideFree
        );
        const allEvents = mergeAndDedupeEvents([expanded]);
        const timed = [];
        const allDayList = [];
        for (let i = 0; i < allEvents.length; i++) {
          if (allEvents[i].allDay) allDayList.push(allEvents[i]);
          else timed.push(allEvents[i]);
        }

        const sel = selectFocus(timed, now, lookaheadMs);
        runner.focus = sel.focus;
        runner.focusMode = sel.mode;

        // The meeting under way, even while focus already looks at the next one (<= 2 min before it): in_meeting and the
        // is_on fields stay true, so the "Созвон" scene does not drop out and back in between back-to-back meetings.
        let current = sel.mode === "in_meeting" ? sel.focus : null;
        if (!current) {
          for (let i = 0; i < sel.active.length; i++) {
            if (!current || sel.active[i].startMs > current.startMs) current = sel.active[i];
          }
        }
        const inMeeting = !!current;

        let todayRemaining = 0;
        let todayUpcomingCount = 0;
        for (let i = 0; i < timed.length; i++) {
          const ev = timed[i];
          if (ev.endMs > now && ev.startMs < tomorrowStart) {
            todayRemaining++;
            if (ev.startMs > now) todayUpcomingCount++;
          }
        }

        // ---- 1. Card: agenda (list) ----
        const agendaCandidates = [];
        for (let i = 0; i < timed.length; i++) {
          const ev = timed[i];
          if (ev.endMs > now && ev.startMs <= winEnd) agendaCandidates.push(ev);
        }
        if (cfg.showAllDay) {
          for (let i = 0; i < allDayList.length; i++) {
            const ev = allDayList[i];
            if (ev.endMs > todayStart && ev.startMs < winEnd) agendaCandidates.push(ev);
          }
        }

        agendaCandidates.sort((a, b) => {
          const aActive = (!a.allDay && a.startMs <= now && a.endMs > now) ? 0 : 1;
          const bActive = (!b.allDay && b.startMs <= now && b.endMs > now) ? 0 : 1;
          if (aActive !== bActive) return aActive - bActive;
          const aDay = a.startMs < tomorrowStart ? 0 : (a.startMs < afterTomorrowStart ? 1 : 2);
          const bDay = b.startMs < tomorrowStart ? 0 : (b.startMs < afterTomorrowStart ? 1 : 2);
          if (aDay !== bDay) return aDay - bDay;
          if (a.allDay !== b.allDay) return a.allDay ? 1 : -1;
          return a.startMs - b.startMs;
        });

        // "Список v2" (firmware 4.0.0-dev114, SDK 27): up to 8 rows; time in a column (long variant for M "Now / Next"),
        // the meeting under way with its elapsed share, day sections ("Завтра"). The title names the first row's day; rows
        // that do not fit become the device's footer or "+N" (count).
        const shown = agendaCandidates.slice(0, 8);
        const dayGroup = (ms) => {
          if (ms < tomorrowStart) return ctx.t("today");
          if (ms < afterTomorrowStart) return ctx.t("tomorrow");
          const w = dayWords(ms);
          return w.charAt(0).toUpperCase() + w.slice(1);
        };
        const firstMs = shown.length > 0 ? Math.max(shown[0].startMs, todayStart) : now;
        const firstGroup = dayGroup(firstMs);
        const agendaTitle = fitUtf8(firstMs < afterTomorrowStart
          ? ctx.t("agenda_title", { group: firstGroup, day: dayWords(firstMs) })
          : firstGroup, 31);

        const agendaRows = [];
        for (let i = 0; i < shown.length; i++) {
          const ev = shown[i];
          const isAct = !ev.allDay && ev.startMs <= now && ev.endMs > now;
          const left = isAct
            ? durationParts((ev.endMs - now) / 60000)
            : durationParts((ev.endMs - ev.startMs) / 60000);
          const row = {
            icon: ev.joinUrl ? "video-camera" : "calendar-blank",
            time: ev.allDay ? ctx.t("all_day") : [hhmm(ev.startMs) + "–" + hhmm(ev.endMs), hhmm(ev.startMs)],
            text: fitUtf8(ev.title, 43),
            group: dayGroup(Math.max(ev.startMs, todayStart)),
          };
          if (!ev.allDay) {
            row.value = left[0];
            row.unit = left[1];
            // SDK 30 (A7): start and end for the open list's day strip (today's meetings as blocks above the tiles)
            row.startAt = Math.floor(ev.startMs / 1000);
            row.endAt = Math.floor(ev.endMs / 1000);
            const minsUntil = Math.ceil((ev.startMs - now) / 60000);
            if (isAct) {
              row.now = true;
              row.progress = Math.round((now - ev.startMs) * 100 / Math.max(1, ev.endMs - ev.startMs));
            } else if (minsUntil <= cfg.alarmMin) row.tone = "alarm";
            else if (minsUntil <= cfg.warnMin) row.tone = "warn";
          }
          agendaRows.push(row);
        }

        const agendaCount = agendaCandidates.length;

        inst.cards.agenda.set({
          title: agendaTitle,
          count: agendaCount,
          rows: agendaRows,
        }, { stalenessSec: STALE_SEC });

        // ---- 2. Card: next (status) ----
        let entMinutesToNext = null;
        const entMinutesLeft = current ? Math.max(1, Math.ceil((current.endMs - now) / 60000)) : null;
        if (sel.upcoming.length > 0) {
          entMinutesToNext = Math.max(0, Math.ceil((sel.upcoming[0].startMs - now) / 60000));
        }

        if (sel.mode === "in_meeting" && sel.focus) {
          const ev = sel.focus;
          const leftMin = Math.max(1, Math.ceil((ev.endMs - now) / 60000));
          const suffix = ev.platform || ev.location || "";
          const line2 = ctx.t("until", { time: hhmm(ev.endMs) }) + (suffix ? " · " + suffix : "");
          inst.cards.next.set({
            icon: ev.joinUrl ? "video-camera" : "calendar-blank",
            line1: fitUtf8(ev.title, 39),
            badge: [fitUtf8(ctx.t("badge.left", { n: leftMin }), 39), fitUtf8(ctx.t("badge.left_short", { n: leftMin }), 39)],
            line2: fitUtf8(line2, 71),
            on: true,
            alarm: false,
            is_on: true,
            number: leftMin,
            state: "in_meeting",
          }, { stalenessSec: STALE_SEC });
        } else if (sel.mode === "upcoming" && sel.focus) {
          const ev = sel.focus;
          const minsUntil = Math.max(0, Math.ceil((ev.startMs - now) / 60000));
          const isToday = ev.startMs < tomorrowStart;
          const isTom = ev.startMs >= tomorrowStart && ev.startMs < afterTomorrowStart;
          let badge;
          if (minsUntil <= 0) badge = ctx.t("badge.now");
          else if (minsUntil < 60) badge = [fitUtf8(ctx.t("badge.in", { n: minsUntil }), 39), fitUtf8(ctx.t("badge.in_short", { n: minsUntil }), 39)];
          else if (isToday) badge = fitUtf8(ctx.t("badge.at", { time: hhmm(ev.startMs) }), 39);
          else if (isTom) badge = fitUtf8(ctx.t("badge.tomorrow_at", { time: hhmm(ev.startMs) }), 39);
          else badge = fitUtf8(ddmm(ev.startMs) + " " + hhmm(ev.startMs), 39);

          const suffix = ev.platform || ev.location || "";
          const line2 = hhmm(ev.startMs) + "–" + hhmm(ev.endMs) + (suffix ? " · " + suffix : "");
          inst.cards.next.set({
            icon: ev.joinUrl ? "video-camera" : "calendar-blank",
            line1: fitUtf8(ev.title, 39),
            badge,
            line2: fitUtf8(line2, 71),
            on: false,
            alarm: minsUntil <= cfg.alarmMin,
            is_on: inMeeting,
            number: minsUntil,
            state: minsUntil <= cfg.alarmMin ? "imminent" : (minsUntil <= cfg.warnMin ? "soon" : "upcoming"),
          }, { stalenessSec: STALE_SEC });
        } else {
          inst.cards.next.set({
            icon: "calendar-blank",
            line1: ctx.t("no_meetings"),
            badge: ctx.t("badge.free"),
            line2: ctx.t("day_clear"),
            on: false,
            alarm: false,
            is_on: false,
            state: "free",
          }, { stalenessSec: STALE_SEC });
        }

        // ---- 3. Card: countdown (timer) ----
        let timerPayload;
        let timerKey;
        if (sel.mode === "in_meeting" && sel.focus) {
          const ev = sel.focus;
          const durSec = Math.max(60, Math.round((ev.endMs - ev.startMs) / 1000));
          const callWord = ctx.t("timer.call");
          const wordFallback = ev.platform && utf8Bytes(callWord + " · " + ev.platform) <= 23
            ? (callWord + " · " + ev.platform)
            : callWord;
          const wordPrimary = utf8Bytes(ev.title) <= 23 ? ev.title : wordFallback;
          // 12 h: "11:58 PM" does not fit the 7-byte field — the short variant without the marker
          const atTime = [hhmm(ev.endMs), L.ctx.fmt.time(ev.endMs, { short: true })];
          timerPayload = {
            tone: "green",
            word: [fitUtf8(wordPrimary, 23), callWord],
            durSec,
            endsAt: ev.endMs,
            at: { word: ctx.t("timer.ends_at"), time: atTime },
            is_on: true,
            state: "in_meeting",
          };
          if (todayUpcomingCount > 0) {
            timerPayload.today = { word: ctx.t("timer.left"), count: todayUpcomingCount };
          }
          timerKey = "in|" + ev.endMs + "|" + durSec + "|" + wordPrimary + "|" + todayUpcomingCount;
        } else if (sel.mode === "upcoming" && sel.focus && (sel.focus.startMs - now) <= 12 * 3600000) {
          const ev = sel.focus;
          const leftSec = Math.max(1, Math.ceil((ev.startMs - now) / 1000));
          const minsUntil = Math.ceil(leftSec / 60);
          const tone = minsUntil <= cfg.alarmMin ? "red" : (minsUntil <= cfg.warnMin ? "violet" : "blue");
          const wordPrimary = fitUtf8(ev.title, 23);
          const atWord = ev.startMs >= tomorrowStart ? ctx.t("timer.tomorrow_at") : ctx.t("timer.starts_at");
          const atTime = [hhmm(ev.startMs), L.ctx.fmt.time(ev.startMs, { short: true })];
          const keyDur = leftSec <= 3600 ? 3600 : Math.ceil(leftSec / 3600) * 3600;
          timerPayload = {
            tone,
            word: [wordPrimary, ctx.t("timer.until_meeting")],
            durSec: keyDur,
            endsAt: ev.startMs,
            at: { word: atWord, time: atTime },
            is_on: inMeeting,
            state: minsUntil <= cfg.alarmMin ? "imminent" : "upcoming",
          };
          if (todayRemaining > 0) {
            timerPayload.today = { word: ctx.t("timer.today"), count: todayRemaining };
          }
          timerKey = "up|" + ev.startMs + "|" + tone + "|" + keyDur + "|" + wordPrimary + "|" + atWord + "|" + todayRemaining + "|" + inMeeting;
        } else {
          timerPayload = {
            tone: "blue",
            mode: "ready",
            word: ctx.t("timer.free"),
            durSec: 3600,
            left: 0,
            is_on: false,
            state: "free",
          };
          timerKey = "free";
        }

        if (timerKey !== runner.lastTimerKey) {
          runner.lastTimerKey = timerKey;
          inst.cards.countdown.set(timerPayload, { stalenessSec: STALE_SEC });
        }

        // ---- 4. Entities & join action ----
        const entMap = Object.create(null);
        entMap[entPrefix + "in_meeting"] = inMeeting;
        entMap[entPrefix + "minutes_to_next"] = entMinutesToNext;
        entMap[entPrefix + "minutes_left"] = entMinutesLeft;
        entMap[entPrefix + "today_count"] = todayRemaining;
        entMap[entPrefix + "next_title"] = sel.focus ? sel.focus.title : null;
        entMap[entPrefix + "has_call"] = !!(sel.focus && sel.focus.joinUrl);
        ctx.entities.setMany(entMap);

        syncJoinAction();
        checkReminders(timed, cfg, now);
        scheduleNextLocalTick(timed, cfg, now);
        return { todayRemaining, freeBusyOnly: isFreeBusyOnlyEvents(timed) };
      }

      async function fetchFeed() {
        const icfg = readInstConfig();
        if (!icfg.url) {
          runner.feedCache = null;
          clearCards();
          throw new Error(ctx.t("err.no_url"));
        }

        const cfg = readSharedConfig();
        const now = Date.now();
        const minYmd = localDayKey(addLocalDays(now, -2));
        const maxYmd = keepUntilYmd(cfg, now);

        const prev = (runner.feedCache && runner.feedCache.url === icfg.url) ? runner.feedCache : null;
        const canUse304 = !!(prev && prev.parsed && prev.maxYmd >= maxYmd);
        const headers = {};
        if (canUse304 && prev.etag) headers["If-None-Match"] = prev.etag;
        if (canUse304 && prev.lastModified) headers["If-Modified-Since"] = prev.lastModified;

        const res = await ctx.net.fetch(icfg.url, { headers });
        if (res.status === 304 && canUse304) {
          // Reuse cached parsed feed
        } else {
          if (!res.ok) throw new Error("HTTP " + res.status);
          const body = res.text || "";
          if (body.indexOf("BEGIN:VCALENDAR") < 0) throw new Error(ctx.t("err.not_ics"));
          const parsed = parseIcsFeed(body, icfg.name, minYmd, maxYmd);
          const etag = res.header("etag") || "";
          const lastMod = res.header("last-modified") || "";
          runner.feedCache = { url: icfg.url, etag, lastModified: lastMod, parsed, maxYmd };
        }

        const info = renderNow();
        const cnt = info.todayRemaining;
        const summary = cnt > 0
          ? ctx.t("status.today", { count: cnt })
          : ctx.t("status.today_none");
        return info.freeBusyOnly ? (summary + ctx.t("status.free_busy")) : summary;
      }

      // Poll run: fetchFeed, plus who waits for it (refresh). The host skips a tick while the previous run is under way.
      function pollTick() {
        const p = fetchFeed();
        runner.inflight = p;
        const done = (err) => {
          if (runner.inflight === p) runner.inflight = null;
          const w = runner.waiters.splice(0);
          for (let i = 0; i < w.length; i++) w[i](err);
        };
        p.then(() => done(null), (e) => done(String(e)));
        return p;
      }

      // "Обновить": through the poll, so its status line shows the outcome (an error included); resolves to null or the
      // error text. A run already under way answers for it — a second fetch would only race it.
      function refreshNow() {
        if (runner.inflight) return runner.inflight.then(() => null, (e) => String(e));
        if (!runner.pollHandle) return fetchFeed().then(() => null, (e) => String(e));
        return new Promise((resolve) => {
          runner.waiters.push(resolve);
          runner.pollHandle.now();
        });
      }

      function startPoll() {
        if (runner.pollHandle) {
          runner.pollHandle.stop();
          runner.pollHandle = null;
        }
        const cfg = readSharedConfig();
        runner.pollMin = cfg.pollMin;
        runner.pollHandle = inst.poll(pollTick, { everySec: cfg.pollMin * 60, staleFactor: 6 });
      }

      // Shared settings changed. Thresholds, filters, reminders — the parsed feed is unfiltered, so a redraw is enough;
      // a new period restarts the poll; a longer horizon than the cached feed covers asks the poll for a fresh copy.
      function applySettings() {
        const cfg = readSharedConfig();
        runner.lastTimerKey = "";
        if (cfg.pollMin !== runner.pollMin || !runner.pollHandle) { startPoll(); return; }
        if (!runner.feedCache) return; // first fetch still under way: it renders with the new settings
        if (runner.feedCache.maxYmd < keepUntilYmd(cfg, Date.now())) runner.pollHandle.now();
        else renderNow();
      }

      runner.renderNow = renderNow;
      runner.refreshNow = refreshNow;
      runner.startPoll = startPoll;
      runner.applySettings = applySettings;
      return runner;
    }

    ctx.instances.each((inst) => {
      const r = createRunner(inst);
      runners[inst.id] = r;
      runnerOrder.push(inst.id);
    });

    // ---- Actions ----

    ctx.actions.join.on(async (ev) => {
      let target = null;
      if (ev && ev.instance && runners[ev.instance]) {
        target = runners[ev.instance].focus;
      } else {
        const picked = pickGlobalJoinTarget();
        target = picked.bestWithLink ? picked.bestWithLink.focus : null;
      }
      if (!target || !target.joinUrl) {
        return { fail: ctx.t("no_call_link") };
      }
      try {
        await ctx.openUrl(target.joinUrl);
        if (activeNoticeId > 0) {
          ctx.screen.close(activeNoticeId);
          forgetNotice(activeNoticeId);
        }
        return "ok";
      } catch (e) {
        return { fail: String(e) };
      }
    });

    ctx.actions.join_notice.on(async (ev) => {
      const nid = (ev && ev.notice) ? ev.notice : activeNoticeId;
      let targetUrl = noticeUrlOf(nid);
      if (!targetUrl) {
        const picked = pickGlobalJoinTarget();
        targetUrl = picked.bestWithLink && picked.bestWithLink.focus ? picked.bestWithLink.focus.joinUrl : "";
      }
      if (!targetUrl) {
        return { fail: ctx.t("no_call_link") };
      }
      try {
        await ctx.openUrl(targetUrl);
        if (nid > 0) ctx.screen.close(nid);
        forgetNotice(nid);
        return "ok";
      } catch (e) {
        return { fail: String(e) };
      }
    });

    ctx.actions.refresh.on(async (ev) => {
      const targetIds = (ev && ev.instance && runners[ev.instance]) ? [ev.instance] : runnerOrder;
      if (targetIds.length === 0) return { fail: ctx.t("no_calendars") };
      const results = await Promise.all(targetIds.map((id) => runners[id].refreshNow()));
      const errs = results.filter((e) => e);
      if (errs.length === targetIds.length) return { fail: errs[0] };
      return "ok";
    });

    ctx.actions.dismiss.on((ev) => {
      const nid = (ev && ev.notice) ? ev.notice : activeNoticeId;
      if (nid > 0) ctx.screen.close(nid);
      forgetNotice(nid);
    });

    if (runnerOrder.length === 0) {
      ctx.actions.join.enable(false, ctx.t("add_calendar"));
      ctx.actions.join.state(null);
    } else {
      for (let i = 0; i < runnerOrder.length; i++) {
        runners[runnerOrder[i]].startPoll();
      }
    }

    ctx.settings.onChange(() => {
      for (let i = 0; i < runnerOrder.length; i++) runners[runnerOrder[i]].applySettings();
    });
  },

  providers: {
    async checkFeed(ctx, form) {
      L.ctx = ctx;
      const url = normalizeFeedUrl(form.url);
      if (!url) {
        return { ok: false, text: ctx.t("check.no_url") };
      }
      const name = String(form.name || ctx.t("calendar")).trim() || ctx.t("calendar");
      const userEmail = String(form.userEmail || "").trim().toLowerCase();
      const hideFree = form.hideFree === undefined || form.hideFree === null ? true : !!form.hideFree;

      const now = Date.now();
      const todayStart = startOfLocalDay(now);
      const tomorrowStart = addLocalDays(now, 1);
      const sampleEnd = addLocalDays(now, 3);
      const minYmd = localDayKey(addLocalDays(now, -2));
      const maxYmd = localDayKey(addLocalDays(now, 7));

      try {
        const res = await ctx.net.fetch(url);
        if (!res.ok) return { ok: false, text: "HTTP " + res.status };
        const body = res.text || "";
        if (body.indexOf("BEGIN:VCALENDAR") < 0) {
          return { ok: false, text: ctx.t("check.not_ics") };
        }
        const parsed = parseIcsFeed(body, name, minYmd, maxYmd);
        const visibleSample = mergeAndDedupeEvents([expandParsedFeed(parsed, todayStart, sampleEnd, userEmail, name, hideFree)]);
        const allSample = mergeAndDedupeEvents([expandParsedFeed(parsed, todayStart, sampleEnd, userEmail, name, false)]);

        const todayTimed = visibleSample.filter(e => !e.allDay && e.endMs > now && e.startMs < tomorrowStart);
        const cnt = todayTimed.length;
        const base = ctx.t("check.ok", { count: cnt });

        if (isFreeBusyOnlyEvents(allSample)) {
          return {
            ok: true,
            text: base + ctx.t("check.free_busy"),
          };
        }
        return { ok: true, text: base };
      } catch (e) {
        return { ok: false, text: String(e) };
      }
    },
  },
});
