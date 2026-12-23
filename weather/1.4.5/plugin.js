// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />
// Погода для Usee (SDK 34) — текущая погода и прогноз Open-Meteo (бесплатно, без ключа).
// Карточка — «условия» (weather); температура и остальное — сущности шины значений.
//
// 1.4.5 (SDK 34, агент 1.34.0): небо карточки — по часу суток (рассвет, день, закат, ночь — по восходу и заходу места);
// гроза и пасмурно — своими условиями (прибору до 4.0.0-dev141 агент шлёт дождь и облака).
//
// 1.4.3 (SDK 31, агент 1.30.0): тексты — на языке прибора (ctx.t, locales/<язык>.json): условия WMO, стороны ветра,
// единицы, ошибки; дни недели и «нет связи с ЧЧ:ММ» — ctx.fmt (язык и 12/24 часа прибора); город ищется на языке прибора.
//
// 1.4.2: отдельная карточка «температура» (gauge) снята — температуру показывает «Условия»; сущность
// weather.temperature осталась (условия сцен, свои карточки). У кого «температура» стояла в сценах — агент убирает её
// оттуда сам (карточки больше нет в плагине, D-69).
//
// 1.4.0 (SDK 12, агент 1.8.0, прибор 4.x):
// - «Условия» — тип weather: небо по условию, температура, условие словами, город, почасовой прогноз (шесть точек
//   через 3 часа) и три дня (сегодня и два следующих: днём и ночью). Город на приборе — настройка карточки «город».
// - Нет ответа сервиса — «нет связи с ЧЧ:ММ» (время последнего удачного ответа), а не пропавшая карточка.
//
// 1.3.0 (SDK 11):
// - Город или точные координаты ("lat, lon") у каждого экземпляра.
// - Полноценная поддержка дня и ночи (иконка star для ясной ночи).
// - Расширенные данные: атмосферное давление (мм рт. ст. / гПа / inHg), направление ветра,
//   прогноз min/max на день и осадки.
// - Карточка суточного прогноза (forecast) — снята в 1.4.1: её «сегодня» показывает карточка «Условия» (weather).
// - Кэширование геокодинга в постоянном хранилище (storage).
// - Публикация сущностей в шину значений (ctx.entities).

const GEO = "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_HOSTS = ["api.open-meteo.com", "historical-forecast-api.open-meteo.com"];
const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

// Код погоды WMO → [встроенная иконка Usee, есть ли короткая форма]. Слова — ctx.t("wmo.<код>") на языке прибора
// (locales/<язык>.json); короткая — "wmo.<код>.short", для названий длиннее 39 байт строки прибора
// ("ПЕРЕМЕННАЯ ОБЛАЧНОСТЬ" = 41 байт).
const WMO = {
  0: ["sun"],
  1: ["partly"],
  2: ["partly", true],
  3: ["cloud"],
  45: ["fog"],
  48: ["fog"],
  51: ["rain"],
  53: ["rain"],
  55: ["rain"],
  56: ["rain"],
  57: ["rain", true],
  61: ["rain"],
  63: ["rain"],
  65: ["rain"],
  66: ["rain"],
  67: ["rain", true],
  71: ["snow"],
  73: ["snow"],
  75: ["snow"],
  77: ["snow"],
  80: ["rain"],
  81: ["rain"],
  82: ["rain"],
  85: ["snow"],
  86: ["snow"],
  95: ["storm"],
  96: ["storm"],
  99: ["storm", true],
};

const WIND_DIRS = ["n", "ne", "e", "se", "s", "sw", "w", "nw"];      // ctx.t("wind.<сторона>")
const HOUR_STEP = 3;      // почасовой прогноз карточки «условия» — через 3 часа (кит прибора: 15, 18, 21 ч…)
const HOURS_N = 6;
const DAYS_N = 3;

const TWILIGHT_MIN = 40;  // рассвет и закат на небе карточки — столько минут до и после восхода и захода

// Код WMO → условие неба карточки weather: ясно, облачно, пасмурно, туман, дождь (и морось, ливень), снег, гроза.
function skyOf(code) {
  if (code === 0 || code === 1) return "clear";
  if (code === 2) return "partly";
  if (code === 3) return "cloudy";
  if (code === 45 || code === 48) return "fog";
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return "snow";
  if (code === 95 || code === 96 || code === 99) return "storm";
  return "rain";
}

// Местное время «2026-11-20T15:15» → минуты суток; нет времени — NaN.
function minuteOf(iso) {
  const s = String(iso ?? "");
  return s.length >= 16 ? Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16)) : NaN;
}

// Час суток неба: у восхода и захода (daily, по времени места) — рассвет и закат, иначе — день или ночь сервиса. В полярный
// день и ночь восхода и захода нет (сервис отдаёт полночь обоими) — рассвета и заката тоже.
function todOf(nowIso, rise, set, isDay) {
  const now = minuteOf(nowIso), r = minuteOf(rise), s = minuteOf(set);
  if (r !== s) {
    if (Math.abs(now - r) <= TWILIGHT_MIN) return "dawn";
    if (Math.abs(now - s) <= TWILIGHT_MIN) return "dusk";
  }
  return isDay ? "day" : "night";
}

function windDir(ctx, deg) {
  if (typeof deg !== "number") return "";
  return ctx.t("wind." + WIND_DIRS[Math.round(deg / 45) % 8]);
}

// Язык геокодинга Open-Meteo — язык прибора (имена городов на нём); pt-BR и прочие с регионом — по языку.
function geoLang(ctx) {
  const l = String(ctx.agent.lang || "en").toLowerCase();
  return l === "qps" ? "en" : l.split("-")[0];
}

function parseCoords(str) {
  const m = String(str || "").match(COORD_RE);
  if (!m) return null;
  const lat = parseFloat(m[1]), lon = parseFloat(m[2]);
  if (isNaN(lat) || isNaN(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return {
    name: `${lat.toFixed(2)}, ${lon.toFixed(2)}`,
    latitude: lat,
    longitude: lon,
  };
}

function formatTemp(t) {
  if (typeof t !== "number") return "—";
  return Math.round(t) + "°";
}

function formatPressure(hpa, unit) {
  if (typeof hpa !== "number") return { val: null };
  if (unit === "hpa") return { val: Math.round(hpa) };
  if (unit === "inhg") return { val: Number((hpa * 0.02953).toFixed(2)) };
  return { val: Math.round(hpa * 0.750062) };
}

async function geocode(ctx, name) {
  const r = await fetch(`${GEO}?name=${encodeURIComponent(name)}&count=6&language=${geoLang(ctx)}&format=json`);
  if (!r.ok) throw new Error(ctx.t("err.geocode", { status: r.status }));
  const data = await r.json();
  return data?.results ?? [];
}

async function resolvePlace(ctx, rawCity) {
  const city = String(rawCity || "").trim();
  if (!city) throw new Error(ctx.t("err.no_city"));

  const coords = parseCoords(city);
  if (coords) return coords;

  // имя места — на языке геокодинга: свой кэш на каждый язык
  const key = "geo:" + geoLang(ctx) + ":" + city.toLowerCase();
  const cached = ctx.storage.get(key);
  if (cached && typeof cached === "object" && typeof cached.latitude === "number") {
    return cached;
  }

  const results = await geocode(ctx, city);
  if (!results.length) throw new Error(ctx.t("err.city_not_found", { city }));
  const p = results[0];
  const place = {
    name: p.name,
    latitude: p.latitude,
    longitude: p.longitude,
    admin1: p.admin1,
    country: p.country,
  };
  ctx.storage.set(key, place);
  return place;
}

async function forecast(ctx, query) {
  const known = ctx.storage.get("forecastHost");
  const first = FORECAST_HOSTS.includes(known) ? known : FORECAST_HOSTS[0];
  const order = [first, ...FORECAST_HOSTS.filter(h => h !== first)];
  const errors = [];
  for (const host of order) {
    try {
      const r = await fetch(`https://${host}/v1/forecast?${query}`);
      if (!r.ok) {
        let reason = "";
        try {
          const j = await r.json();
          if (j?.reason) reason = `: ${j.reason}`;
        } catch (_) {}
        throw new Error(`${host}: HTTP ${r.status}${reason}`);
      }
      if (host !== known) ctx.storage.set("forecastHost", host);
      return await r.json();
    } catch (e) {
      errors.push(String(e?.message ?? e));
    }
  }
  throw new Error(errors.join(" · "));
}

definePlugin({
  cards: {
    cond: {
      label: "Погода · условия",
      type: "weather",
      fields: {
        state: { label: "Погода", kind: "string" },
        temp: { label: "Температура", kind: "number" },
      },
    },
  },

  providers: {
    async searchCity(ctx, form) {
      const q = String(form?.city ?? "").trim();
      if (q.length < 2) return [];

      const coords = parseCoords(q);
      if (coords) {
        return [{
          id: `${coords.latitude}, ${coords.longitude}`,
          label: ctx.t("coords", { lat: coords.latitude, lon: coords.longitude }),
          detail: `${coords.latitude.toFixed(2)},${coords.longitude.toFixed(2)}`,
        }];
      }

      let results;
      try {
        results = await geocode(ctx, q);
      } catch (e) {
        ctx.log.warn(`геокодинг «${q}»: ${e?.message ?? e}`);
        return [];
      }

      return results.map(p => ({
        id: p.name,
        label: [p.name, p.admin1, p.country].filter(Boolean).join(", "),
        detail: `${p.latitude.toFixed(2)},${p.longitude.toFixed(2)}`,
      }));
    },
  },

  activate(ctx) {
    const metric = ctx.settings.get("units") !== "imperial";
    const deg = metric ? "°C" : "°F";
    const pressureUnit = String(ctx.settings.get("pressureUnit") ?? "mmhg");
    const pressUnitLabel = ctx.t("unit." + (pressureUnit === "hpa" ? "hpa" : pressureUnit === "inhg" ? "inhg" : "mmhg"));

    // Объявляем сущности в шине значений
    const entitiesList = [];
    ctx.instances.each(inst => {
      const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
      const nameSuffix = inst.name ? ` (${inst.name})` : "";
      entitiesList.push(
        { id: `${prefix}temperature`, label: ctx.t("entity.temperature") + nameSuffix, kind: "number", unit: deg },
        { id: `${prefix}apparent_temperature`, label: ctx.t("entity.apparent") + nameSuffix, kind: "number", unit: deg },
        { id: `${prefix}temp_max`, label: ctx.t("entity.temp_max") + nameSuffix, kind: "number", unit: deg },
        { id: `${prefix}temp_min`, label: ctx.t("entity.temp_min") + nameSuffix, kind: "number", unit: deg },
        { id: `${prefix}precipitation`, label: ctx.t("entity.precipitation") + nameSuffix, kind: "number", unit: ctx.t("unit.mm") },
        { id: `${prefix}humidity`, label: ctx.t("entity.humidity") + nameSuffix, kind: "number", unit: "%" },
        { id: `${prefix}pressure`, label: ctx.t("entity.pressure") + nameSuffix, kind: "number", unit: pressUnitLabel },
        { id: `${prefix}wind_speed`, label: ctx.t("entity.wind_speed") + nameSuffix, kind: "number", unit: metric ? ctx.t("unit.ms") : ctx.t("unit.mph") },
        { id: `${prefix}wind_dir`, label: ctx.t("entity.wind_dir") + nameSuffix, kind: "string" },
        { id: `${prefix}condition`, label: ctx.t("entity.condition") + nameSuffix, kind: "string" },
        { id: `${prefix}is_day`, label: ctx.t("entity.is_day") + nameSuffix, kind: "bool" }
      );
    });
    ctx.entities.declare(entitiesList);

    ctx.instances.each(inst => {
      let currentCity = "";
      let place = null;
      let lastOk = null;      // время последнего удачного ответа — для «нет связи с ЧЧ:ММ»

      inst.poll(async () => {
        try {
          return await update();
        } catch (e) {
          // карточка «условия» не пропадает, а говорит, с какого времени нет связи (прибор 4.x)
          if (lastOk) inst.cards.cond.set({ cond: "none", since: ctx.fmt.time(lastOk) });
          throw e;
        }
      }, { everySec: Math.max(60, 60 * (Number(ctx.settings.get("intervalMin")) || 15)) });

      async function update() {
        const city = String(inst.settings.get("city") ?? "").trim();
        if (city !== currentCity) {
          place = null;
          currentCity = city;
        }
        if (!place) place = await resolvePlace(ctx, city);

        const query = `latitude=${place.latitude}&longitude=${place.longitude}` +
          "&current=temperature_2m,apparent_temperature,relative_humidity_2m,is_day,weather_code,pressure_msl,wind_speed_10m,wind_direction_10m" +
          "&hourly=temperature_2m" +
          "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,sunrise,sunset" +
          `&timezone=auto&forecast_days=${DAYS_N}` +
          (metric ? "&wind_speed_unit=ms" : "&temperature_unit=fahrenheit&wind_speed_unit=mph");

        const resp = await forecast(ctx, query);
        const now = resp?.current;
        if (typeof now?.temperature_2m !== "number") throw new Error(ctx.t("err.no_data"));

        const daily = resp?.daily;
        const t = Math.round(now.temperature_2m);
        const isDay = typeof now.is_day === "number" ? now.is_day : 1;
        const wmo = WMO[now.weather_code];
        const text = ctx.t(wmo ? "wmo." + now.weather_code : "wmo.unknown");
        const short = wmo?.[1] ? ctx.t("wmo." + now.weather_code + ".short") : null;

        const wDir = windDir(ctx, now.wind_direction_10m);
        const press = formatPressure(now.pressure_msl, pressureUnit);

        const hasDaily = Array.isArray(daily?.temperature_2m_max) && daily.temperature_2m_max.length > 0;
        const tMaxToday = hasDaily ? daily.temperature_2m_max[0] : null;
        const tMinToday = hasDaily && Array.isArray(daily?.temperature_2m_min) ? daily.temperature_2m_min[0] : null;

        // 1. Карточка «Условия» (weather): часы — следующие после текущего, через HOUR_STEP; дни — с сегодняшнего
        const hourly = resp?.hourly;
        const hours = [];
        if (Array.isArray(hourly?.time) && Array.isArray(hourly?.temperature_2m)) {
          const nowLocal = String(now.time ?? "");            // «2026-11-20T15:15» в часовом поясе места
          let i = hourly.time.findIndex(tm => tm > nowLocal);
          for (; i >= 0 && i < hourly.time.length && hours.length < HOURS_N; i += HOUR_STEP) {
            const h = Number(String(hourly.time[i]).slice(11, 13));
            const v = hourly.temperature_2m[i];
            if (typeof v === "number" && !isNaN(h)) hours.push({ h, t: v });
          }
        }
        const days = [];
        if (hasDaily && Array.isArray(daily?.time)) {
          for (let i = 0; i < daily.time.length && days.length < DAYS_N; i++) {
            const hi = daily.temperature_2m_max?.[i], lo = daily.temperature_2m_min?.[i];
            const wd = new Date(daily.time[i] + "T12:00:00").getDay();
            if (typeof hi === "number" && typeof lo === "number") days.push({ d: ctx.fmt.weekday(wd, true), hi, lo });
          }
        }
        inst.cards.cond.set({
          cond: skyOf(now.weather_code),
          tod: todOf(now.time, daily?.sunrise?.[0], daily?.sunset?.[0], isDay === 1),
          temp: now.temperature_2m,
          state: short ? [text, short] : text,
          city: place.name,
          hours,
          days,
        });
        lastOk = new Date();

        // 2. Публикация в шину значений
        const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
        ctx.entities.setMany({
          [`${prefix}temperature`]: now.temperature_2m,
          [`${prefix}apparent_temperature`]: now.apparent_temperature ?? null,
          [`${prefix}humidity`]: now.relative_humidity_2m ?? null,
          [`${prefix}pressure`]: press.val,
          [`${prefix}wind_speed`]: now.wind_speed_10m ?? null,
          [`${prefix}wind_dir`]: wDir || null,
          [`${prefix}condition`]: text,
          [`${prefix}is_day`]: isDay === 1,
          [`${prefix}temp_max`]: tMaxToday,
          [`${prefix}temp_min`]: tMinToday,
          [`${prefix}precipitation`]: hasDaily ? (daily?.precipitation_sum?.[0] ?? null) : null,
        });

        return `${place.name} · ${t}${deg}`;
      }
    });
  },
});
