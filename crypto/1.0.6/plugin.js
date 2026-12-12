// @ts-check
/// <reference path="../../usee-plugin-template/sdk/usee-plugin.d.ts" />
// Котировки криптовалют для Usee (SDK 28) — CoinGecko API (бесплатно, без ключа).
// Карточки: «котировка» (value — «Значение»: курс крупно, изменение за сутки, линия суток и пунктир «сутки назад»),
// «тикер» (status) и «график 24ч» (spark).

const API_ROOT = "https://api.coingecko.com/api/v3";
const HEADERS = { "User-Agent": "Usee/1.0" };

const POPULAR_COINS = [
  { id: "bitcoin", name: "Bitcoin", symbol: "BTC" },
  { id: "ethereum", name: "Ethereum", symbol: "ETH" },
  { id: "solana", name: "Solana", symbol: "SOL" },
  { id: "the-open-network", name: "Toncoin", symbol: "TON" },
  { id: "binancecoin", name: "BNB", symbol: "BNB" },
  { id: "ripple", name: "XRP", symbol: "XRP" },
  { id: "dogecoin", name: "Dogecoin", symbol: "DOGE" },
  { id: "cardano", name: "Cardano", symbol: "ADA" },
  { id: "avalanche-2", name: "Avalanche", symbol: "AVAX" },
  { id: "polkadot", name: "Polkadot", symbol: "DOT" },
  { id: "chainlink", name: "Chainlink", symbol: "LINK" },
  { id: "near", name: "NEAR Protocol", symbol: "NEAR" },
  { id: "sui", name: "Sui", symbol: "SUI" },
  { id: "litecoin", name: "Litecoin", symbol: "LTC" },
];

const ALIASES = {
  "btc": "bitcoin",
  "bitcoin": "bitcoin",
  "биткоин": "bitcoin",
  "биткойн": "bitcoin",
  "eth": "ethereum",
  "ethereum": "ethereum",
  "эфир": "ethereum",
  "эфириум": "ethereum",
  "sol": "solana",
  "solana": "solana",
  "солана": "solana",
  "ton": "the-open-network",
  "toncoin": "the-open-network",
  "тон": "the-open-network",
  "тонкоин": "the-open-network",
  "the-open-network": "the-open-network",
  "bnb": "binancecoin",
  "binancecoin": "binancecoin",
  "xrp": "ripple",
  "ripple": "ripple",
  "doge": "dogecoin",
  "dogecoin": "dogecoin",
  "доги": "dogecoin",
  "догикоин": "dogecoin",
  "ada": "cardano",
  "cardano": "cardano",
  "avax": "avalanche-2",
  "avalanche": "avalanche-2",
  "dot": "polkadot",
  "polkadot": "polkadot",
  "link": "chainlink",
  "chainlink": "chainlink",
  "near": "near",
  "sui": "sui",
  "ltc": "litecoin",
  "litecoin": "litecoin",
};

// SDK 31: тексты — на языке прибора (ctx.t, locales/<язык>.json); помощникам вне activate ctx кладёт L
const L = { ctx: null };

const CURRENCY_SYMBOLS = {
  "usd": "$",
  "eur": "€",
  "rub": "₽",
};

function currencySign(cur) {
  return CURRENCY_SYMBOLS[String(cur || "").toLowerCase()] || "$";
}

function formatPrice(p) {
  if (typeof p !== "number" || isNaN(p)) return "—";
  if (p >= 1000) {
    const rounded = Math.round(p);
    return rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  }
  if (p >= 10) return p.toFixed(2);
  if (p >= 1) return p.toFixed(3);
  if (p >= 0.01) return p.toFixed(4);
  return p.toFixed(6);
}

// Курс для «Значения»: разделители — языка прибора (ru: тысячи неразрывным пробелом, дробь запятой — «97 412», «3,142»)
function formatPriceRu(p) {
  return formatPrice(p).replace(/ /g, L.ctx.t("num.group")).replace(".", L.ctx.t("num.decimal"));
}

// Изменение за сутки вариантами от длинного к короткому: «▼ 2,1 % за 24 ч» и «−2,1 %» (прибор берёт, что входит)
function changeVariants(change) {
  const abs = Math.abs(change).toFixed(1).replace(".", L.ctx.t("num.decimal"));
  if (Number(Math.abs(change).toFixed(1)) === 0) return [L.ctx.t("chg.day", { arrow: "", n: abs }).trim(), abs + "\u00a0%"];
  const up = change > 0;
  return [L.ctx.t("chg.day", { arrow: up ? "▲" : "▼", n: abs }), `${up ? "+" : "\u2212"}${abs}\u00a0%`];
}

function formatShortNum(p, sym) {
  if (typeof p !== "number" || isNaN(p)) return "—";
  const s = sym || "";
  if (p >= 1000000) return s + (p / 1000000).toFixed(1) + "M";
  if (p >= 1000) return s + (p / 1000).toFixed(1) + "k";
  if (p >= 1) return s + p.toFixed(1);
  return s + p.toFixed(3);
}

function formatVolume(v, sym) {
  if (typeof v !== "number" || isNaN(v)) return "";
  const s = sym || "";
  if (v >= 1e9) return s + (v / 1e9).toFixed(1) + "B";
  if (v >= 1e6) return s + (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return s + (v / 1e3).toFixed(0) + "k";
  return s + Math.round(v);
}

// Растягивает массив цен до 90 точек (полная ширина HISTORY_SIZE карточки spark)
function resampleTo90(prices) {
  if (!Array.isArray(prices) || prices.length === 0) return [];
  if (prices.length === 1) return new Array(90).fill(prices[0]);
  const result = new Array(90);
  const n = prices.length;
  for (let i = 0; i < 90; i++) {
    const t = (i / 89) * (n - 1);
    const idx0 = Math.floor(t);
    const idx1 = Math.min(idx0 + 1, n - 1);
    const frac = t - idx0;
    result[i] = prices[idx0] * (1 - frac) + prices[idx1] * frac;
  }
  return result;
}

async function searchCoinGecko(q) {
  const r = await fetch(`${API_ROOT}/search?query=${encodeURIComponent(q)}`, { headers: HEADERS });
  if (!r.ok) throw new Error("search: HTTP " + r.status);
  const data = await r.json();
  return (data && Array.isArray(data.coins)) ? data.coins : [];
}

async function resolveCoin(ctx, raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (!key) return "bitcoin";

  if (ALIASES[key]) return ALIASES[key];

  const cached = ctx.storage.get("id:" + key);
  if (typeof cached === "string" && cached.length > 0) return cached;

  try {
    const list = await searchCoinGecko(key);
    if (list.length > 0 && typeof list[0]?.id === "string") {
      const best = list[0].id;
      ctx.storage.set("id:" + key, best);
      return best;
    }
  } catch (err) {
    ctx.log.warn("ошибка поиска монеты " + key + ": " + err);
  }

  return key;
}

async function fetchMarkets(ids, currency) {
  const url = `${API_ROOT}/coins/markets?vs_currency=${encodeURIComponent(currency)}&ids=${encodeURIComponent(ids.join(","))}&sparkline=true&price_change_percentage=24h`;
  const r = await fetch(url, { headers: HEADERS });
  if (!r.ok) throw new Error("markets: HTTP " + r.status);
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error(L.ctx.t("err.bad_markets"));
  return data;
}

definePlugin({
  cards: {
    quote: { label: "Котировка (quote)", type: "value" },
    ticker: { label: "Тикер (ticker)", type: "status" },
    chart: { label: "График 24ч (chart)", type: "spark" },
  },

  activate(ctx) {
    L.ctx = ctx;
    const currency = String(ctx.settings.get("currency") || "usd").toLowerCase();
    const sym = currencySign(currency);
    const intervalMin = Math.max(1, Number(ctx.settings.get("intervalMin")) || 2);

    // Собираем ссылки на все активные экземпляры
    const activeInstances = [];
    const entitiesList = [];

    ctx.instances.each(inst => {
      activeInstances.push(inst);
      const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
      const nameSuffix = inst.name ? ` (${inst.name})` : "";
      entitiesList.push(
        { id: `${prefix}price`, label: ctx.t("entity.price") + nameSuffix, kind: "number", unit: sym },
        { id: `${prefix}change_24h`, label: ctx.t("entity.change") + nameSuffix, kind: "number", unit: "%" },
        { id: `${prefix}high_24h`, label: ctx.t("entity.high") + nameSuffix, kind: "number", unit: sym },
        { id: `${prefix}low_24h`, label: ctx.t("entity.low") + nameSuffix, kind: "number", unit: sym },
        { id: `${prefix}volume`, label: ctx.t("entity.volume") + nameSuffix, kind: "number", unit: sym }
      );
    });
    ctx.entities.declare(entitiesList);

    // Кэш рынка для пакетных запросов
    let cachedMarkets = null;
    let lastMarketsFetchAt = 0;
    let pendingFetch = null;

    async function getMarkets() {
      const now = Date.now();
      if (cachedMarkets && (now - lastMarketsFetchAt < 30000)) {
        return cachedMarkets;
      }
      if (pendingFetch) return pendingFetch;

      pendingFetch = (async () => {
        try {
          const coinPromises = activeInstances.map(i => resolveCoin(ctx, i.settings.get("coin")));
          const resolved = await Promise.all(coinPromises);
          const coinIds = Array.from(new Set(resolved.filter(Boolean)));
          const list = await fetchMarkets(coinIds.length > 0 ? coinIds : ["bitcoin"], currency);
          cachedMarkets = list;
          lastMarketsFetchAt = Date.now();
          ctx.storage.set("cache_markets", list);
          return list;
        } catch (err) {
          ctx.log.warn("ошибка загрузки рынка: " + err);
          const fromStore = ctx.storage.get("cache_markets");
          if (Array.isArray(fromStore) && fromStore.length > 0) {
            return fromStore;
          }
          throw err;
        } finally {
          pendingFetch = null;
        }
      })();

      return pendingFetch;
    }

    ctx.instances.each(inst => {
      inst.poll(async () => {
        const rawCoin = String(inst.settings.get("coin") || "bitcoin").trim();
        const resolvedId = await resolveCoin(ctx, rawCoin);

        const marketList = await getMarkets();
        const lowerResolved = String(resolvedId || "").toLowerCase();
        const coin = marketList.find(c => c && (c.id === resolvedId || String(c.symbol || "").toLowerCase() === lowerResolved));

        if (!coin) {
          inst.cards.quote.remove();
          inst.cards.ticker.remove();
          inst.cards.chart.remove();
          throw new Error(ctx.t("err.no_coin", { coin: rawCoin }));
        }

        const price = Number(coin.current_price);
        if (!Number.isFinite(price) || price < 0) {
          throw new Error(ctx.t("err.no_quote", { coin: rawCoin }));
        }
        const change24 = typeof coin.price_change_percentage_24h === "number"
          ? coin.price_change_percentage_24h
          : 0;
        const high24 = coin.high_24h ?? price;
        const low24 = coin.low_24h ?? price;
        const vol24 = coin.total_volume ?? 0;
        const ticker = String(coin.symbol || resolvedId).toUpperCase();
        const priceStr = formatPrice(price);
        const changeStr = (change24 >= 0 ? "+" : "") + change24.toFixed(1) + "%";

        // История за сутки: почасовые цены 7-дневной линии CoinGecko, последние 24
        const rawPrices = (Array.isArray(coin.sparkline_in_7d?.price) ? coin.sparkline_in_7d.price : [])
          .filter(p => typeof p === "number" && !isNaN(p));
        const sparkPrices = rawPrices.length > 24 ? rawPrices.slice(-24) : rawPrices;

        // 1. Карточка «Котировка» (value): курс крупно, изменение за сутки цветом (рост — к добру), линия суток и
        // пунктир — цена сутки назад
        const dayAgo = change24 > -100 ? price / (1 + change24 / 100) : undefined;
        inst.cards.quote.set({
          label: ticker,
          sub: String(coin.name || ticker),
          text: formatPriceRu(price),
          unit: sym,
          delta: changeVariants(change24),
          mood: change24 > 0 ? "good" : change24 < 0 ? "bad" : "neutral",
          history: sparkPrices.length >= 2 ? sparkPrices.concat([price]) : undefined,
          base: sparkPrices.length >= 2 && dayAgo !== undefined && Number.isFinite(dayAgo) ? dayAgo : undefined,
        });

        // 2. Карточка «Тикер» (status)
        const line2Variants = [
          ctx.t("line.day", { chg: changeStr }) + ` · H: ${formatShortNum(high24, sym)} · L: ${formatShortNum(low24, sym)}`,
          ctx.t("line.day", { chg: changeStr }) + ` · ${formatShortNum(low24, sym)}…${formatShortNum(high24, sym)}`,
          ctx.t("line.day", { chg: changeStr }),
        ];

        inst.cards.ticker.set({
          icon: "sparkle",
          line1: `${ticker} · ${sym}${priceStr}`,
          state: priceStr,
          number: price,
          badge: changeStr,
          on: change24 >= 0,                       // рост за сутки — плита горит (прибор 4.x)
          line2: line2Variants,
          detail: vol24 > 0 ? ctx.t("detail.volume", { v: formatVolume(vol24, sym) }) : undefined,
        });

        // 3. Карточка «График 24ч» (spark)
        // Для цены >= 1 млн масштабируем в миллионы (M), для >= 30000 — в тысячи (k),
        // для < 1 — в центы (c).
        // Символы валют ($, €, ₽) отсутствуют в шрифте FONT_MICRO (отображаются квадратом),
        // а валюта уже указана в заголовке карточки (напр. BTC/USD).
        const isMillions = price >= 1000000;
        const isThousands = !isMillions && price >= 30000;
        const isCents = !isMillions && price < 1;
        const sparkNum = isMillions ? Math.min(32767, Math.round(price / 1000000))
          : isThousands ? Math.min(32767, Math.round(price / 1000))
          : isCents ? (price > 0 && price < 0.005 ? 1 : Math.min(32767, Math.round(price * 100)))
          : Math.min(32767, Math.round(price));
        const sparkUnit = isMillions ? "M" : isThousands ? "k" : isCents ? "c" : "";

        inst.cards.chart.set({
          label: `${ticker}/${currency.toUpperCase()}`,
          number: sparkNum,
          unit: sparkUnit,
          windowSec: 0,
        });

        const points90 = resampleTo90(sparkPrices);

        if (points90.length === 90) {
          let minP = points90[0], maxP = points90[0];
          for (let i = 1; i < 90; i++) {
            if (points90[i] < minP) minP = points90[i];
            if (points90[i] > maxP) maxP = points90[i];
          }
          const span = maxP - minP;
          for (let i = 0; i < 90; i++) {
            const pt = span > 0
              ? Math.max(15, Math.min(240, Math.round(15 + ((points90[i] - minP) / span) * 225)))
              : 128;
            inst.cards.chart.history(pt);
          }
        }

        // 4. Сущности в шину
        const prefix = inst.id && inst.id !== "1" ? `${inst.id}.` : "";
        ctx.entities.setMany({
          [`${prefix}price`]: price,
          [`${prefix}change_24h`]: change24,
          [`${prefix}high_24h`]: high24,
          [`${prefix}low_24h`]: low24,
          [`${prefix}volume`]: vol24,
        });

        return `${ticker}: ${sym}${priceStr} (${changeStr})`;
      }, { everySec: intervalMin * 60 });
    });
  },

  providers: {
    async searchCoin(ctx, form) {
      const q = String((form && form.coin) || "").trim().toLowerCase();
      if (q.length < 2) {
        return POPULAR_COINS.map(c => ({
          id: c.id,
          label: `${c.name} (${c.symbol})`,
          detail: c.symbol,
        }));
      }

      // Сначала проверяем точные синонимы/тикеры
      if (ALIASES[q]) {
        const id = ALIASES[q];
        const pop = POPULAR_COINS.find(p => p.id === id);
        return [{
          id,
          label: pop ? `${pop.name} (${pop.symbol})` : id,
          detail: q.toUpperCase(),
        }];
      }

      try {
        const list = await searchCoinGecko(q);
        return list.slice(0, 8).map(c => ({
          id: c.id,
          label: `${c.name} (${String(c.symbol || "").toUpperCase()})`,
          detail: c.market_cap_rank ? `#${c.market_cap_rank}` : "",
        }));
      } catch (err) {
        ctx.log.warn("searchCoin error: " + err);
        return POPULAR_COINS
          .filter(c => c.name.toLowerCase().includes(q) || c.symbol.toLowerCase().includes(q))
          .map(c => ({
            id: c.id,
            label: `${c.name} (${c.symbol})`,
            detail: c.symbol,
          }));
      }
    },
  },
});
