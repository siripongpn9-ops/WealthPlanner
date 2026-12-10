// Vercel serverless function: latest NAV of Thai mutual funds from the SEC Thailand Open API (v2).
// GET /api/nav?symbols=ES-US500RMF,KFUSINDFXRMF
// The key stays on the server: set SEC_API_KEY (and optionally SEC_API_KEY_2) in Vercel → Settings → Environment Variables.

const BASE = "https://api.sec.or.th";
const MAX_SYMBOLS = 30;
const projCache = new Map(); // symbol -> { proj_id, fund_class_name, name } (lives while the function instance is warm)

function keys() {
  return [process.env.SEC_API_KEY, process.env.SEC_API_KEY_2].filter(Boolean);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// GET with the primary key, then the secondary one on auth/quota errors. An empty body
// (the API sends one when there is no data, or when it is busy) is retried twice, then read as "no items".
async function secGet(path) {
  const ks = keys();
  let lastErr;
  for (const key of ks) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(BASE + path, { headers: { "Ocp-Apim-Subscription-Key": key, Accept: "application/json" } });
      if (res.status === 429) { lastErr = new Error("SEC API 429"); await sleep(800 * (attempt + 1)); continue; }
      if (!res.ok) { lastErr = new Error(`SEC API ${res.status}`); break; }
      const text = await res.text();
      if (text.trim()) return JSON.parse(text);
      if (res.status === 204 || attempt === 2) return { items: [] };
      await sleep(400 * (attempt + 1));
    }
    if (lastErr && !/40[13]|429/.test(lastErr.message)) break;
  }
  if (lastErr) throw lastErr;
  return { items: [] };
}

// Follow next_cursor for up to `maxPages` pages.
async function secGetAll(path, maxPages = 6) {
  let items = [];
  let cursor = "";
  for (let i = 0; i < maxPages; i++) {
    const data = await secGet(path + (cursor ? `&next_cursor=${encodeURIComponent(cursor)}` : ""));
    items = items.concat(data.items || []);
    cursor = data.next_cursor || "";
    if (!cursor) break;
  }
  return items;
}

const norm = (s) => String(s || "").trim().toUpperCase();

// ---- Finnomena (daily, but not an official API — may change without notice) ----
const FN = "https://www.finnomena.com/fn3/api/fund/v2/public";
const FN_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Mozilla/5.0 (WealthVitality personal dashboard)",
  Referer: "https://www.finnomena.com/",
};
let fnIndex = null; // short_code -> fund_id
let fnIndexAt = 0;

async function fnFundId(symbol) {
  if (!fnIndex || Date.now() - fnIndexAt > 12 * 3600 * 1000) {
    const res = await fetch(`${FN}/funds`, { headers: FN_HEADERS });
    if (!res.ok) throw new Error(`Finnomena ${res.status}`);
    const body = await res.json();
    fnIndex = new Map((body.data || []).map((f) => [norm(f.short_code), f.fund_id]));
    fnIndexAt = Date.now();
  }
  return fnIndex.get(symbol) || null;
}

async function fnLatest(symbol) {
  const id = await fnFundId(symbol);
  if (!id) return null;
  const res = await fetch(`${FN}/funds/${id}/latest`, { headers: FN_HEADERS });
  if (!res.ok) throw new Error(`Finnomena ${res.status}`);
  const d = (await res.json()).data;
  if (!d || d.value == null) return null;
  return { nav: Number(d.value), date: String(d.date).slice(0, 10), source: "finnomena" };
}

// A symbol is either a fund's abbreviation (proj_abbr_name) or one of its share classes (fund_class_name, e.g. GOLD-RMF-A).
async function resolve(symbol) {
  if (projCache.has(symbol)) return projCache.get(symbol);
  const candidates = [symbol];
  const m = /^(.*)-[A-Z0-9]{1,4}$/.exec(symbol); // GOLD-RMF-A → also search GOLD-RMF
  if (m) candidates.push(m[1]);
  for (const q of candidates) {
    const items = await secGetAll(`/v2/fund/general-info/profiles?page_size=100&fund_status=Registered&project_info=${encodeURIComponent(q)}`, 3);
    const byClass = items.find((p) => norm(p.fund_class_name) === symbol);
    const byAbbr = items.filter((p) => norm(p.proj_abbr_name) === symbol);
    const hit = byClass || byAbbr[0];
    if (hit) {
      // Matched by fund name: if the fund has several classes, remember them so the NAV step can pick one.
      const classes = byClass ? [] : [...new Set(byAbbr.map((p) => p.fund_class_name).filter(Boolean))];
      const out = {
        proj_id: hit.proj_id,
        fund_class_name: byClass ? hit.fund_class_name : "",
        classes,
        name: hit.proj_name_th || hit.proj_name_en || symbol,
      };
      projCache.set(symbol, out);
      return out;
    }
  }
  return null;
}

function isoDaysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.toISOString().slice(0, 10);
}

async function latestNav(info, symbol) {
  const params = new URLSearchParams({ page_size: "100", proj_id: info.proj_id, start_nav_date: isoDaysAgo(45), end_nav_date: isoDaysAgo(0) });
  if (info.fund_class_name) params.set("fund_class_name", info.fund_class_name);
  let rows = (await secGetAll(`/v2/fund/daily-info/nav?${params.toString()}`)).filter((r) => r.last_val != null);
  // A multi-class fund returns every class — keep the one that matches the symbol when we can tell.
  const classRows = rows.filter((r) => norm(r.fund_class_name) === symbol);
  if (classRows.length) rows = classRows;
  const classesSeen = [...new Set(rows.map((r) => r.fund_class_name).filter(Boolean))];
  if (!info.fund_class_name && !classRows.length && classesSeen.length > 1) {
    return { ambiguous: classesSeen };
  }
  if (!rows.length) return null;
  rows.sort((a, b) => String(b.nav_date).localeCompare(String(a.nav_date)));
  return { nav: Number(rows[0].last_val), date: String(rows[0].nav_date).slice(0, 10) };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=1800, stale-while-revalidate=3600");
  const symbols = [...new Set(String(req.query.symbols || "").split(",").map(norm).filter(Boolean))].slice(0, MAX_SYMBOLS);
  if (!symbols.length) {
    res.status(400).json({ error: "no_symbols" });
    return;
  }
  const results = {};
  // One symbol at a time — the SEC API answers parallel bursts with empty responses.
  for (const sym of symbols) {
    // 1) Finnomena: daily NAV
    let fnError = "";
    try {
      const fn = await fnLatest(sym);
      if (fn) {
        results[sym] = fn;
        continue;
      }
      fnError = "not listed";
    } catch (e) {
      fnError = String(e.message || e);
    }
    // 2) SEC Thailand (official, but lags about two weeks and misses some funds)
    if (!keys().length) {
      if (!results[sym]) results[sym] = { error: "not_found" };
      continue;
    }
    try {
      const info = await resolve(sym);
      if (!info) {
        results[sym] = { error: "not_found" };
        continue;
      }
      const nav = await latestNav(info, sym);
      if (nav?.ambiguous) results[sym] = { error: "ambiguous_class", classes: nav.ambiguous, proj_id: info.proj_id };
      else results[sym] = nav ? { ...nav, source: "sec", proj_id: info.proj_id, name: info.name } : { error: "no_nav", proj_id: info.proj_id };
      if (fnError) results[sym].finnomena = fnError;
    } catch (e) {
      results[sym] = { error: "api_error", message: String(e.message || e) };
    }
  }
  res.status(200).json({ results, fetchedAt: new Date().toISOString() });
}

export const config = { maxDuration: 60 };
