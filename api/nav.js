// Vercel serverless function: latest NAV of Thai mutual funds from the SEC Thailand Open API (v2).
// GET /api/nav?symbols=ES-US500RMF,KFUSINDFXRMF
// The key stays on the server: set SEC_API_KEY (and optionally SEC_API_KEY_2) in Vercel → Settings → Environment Variables.

const BASE = "https://api.sec.or.th";
const MAX_SYMBOLS = 30;
const projCache = new Map(); // symbol -> { proj_id, fund_class_name, name } (lives while the function instance is warm)

function keys() {
  return [process.env.SEC_API_KEY, process.env.SEC_API_KEY_2].filter(Boolean);
}

async function secGet(path) {
  const ks = keys();
  let lastErr;
  for (const key of ks) {
    const res = await fetch(BASE + path, { headers: { "Ocp-Apim-Subscription-Key": key, Accept: "application/json" } });
    if (res.ok) return res.json();
    lastErr = new Error(`SEC API ${res.status}`);
    if (res.status !== 401 && res.status !== 403 && res.status !== 429) break; // only retry with the other key on auth/quota errors
  }
  throw lastErr || new Error("no key");
}

const norm = (s) => String(s || "").trim().toUpperCase();

// A symbol is either a fund's abbreviation (proj_abbr_name) or one of its share classes (fund_class_name, e.g. GOLD-RMF-A).
async function resolve(symbol) {
  if (projCache.has(symbol)) return projCache.get(symbol);
  const candidates = [symbol];
  const m = /^(.*)-[A-Z0-9]{1,4}$/.exec(symbol); // GOLD-RMF-A → also search GOLD-RMF
  if (m) candidates.push(m[1]);
  for (const q of candidates) {
    const data = await secGet(`/v2/fund/general-info/profiles?page_size=100&fund_status=Registered&project_info=${encodeURIComponent(q)}`);
    const items = data.items || [];
    const byClass = items.find((p) => norm(p.fund_class_name) === symbol);
    const byAbbr = items.find((p) => norm(p.proj_abbr_name) === symbol);
    const hit = byClass || byAbbr;
    if (hit) {
      const out = {
        proj_id: hit.proj_id,
        fund_class_name: byClass ? hit.fund_class_name : "",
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
  const params = new URLSearchParams({ page_size: "100", proj_id: info.proj_id, start_nav_date: isoDaysAgo(21), end_nav_date: isoDaysAgo(0) });
  if (info.fund_class_name) params.set("fund_class_name", info.fund_class_name);
  const data = await secGet(`/v2/fund/daily-info/nav?${params.toString()}`);
  let rows = (data.items || []).filter((r) => r.last_val != null);
  // A multi-class fund returns every class — keep the one that matches the symbol when we can tell.
  const classRows = rows.filter((r) => norm(r.fund_class_name) === symbol);
  if (classRows.length) rows = classRows;
  if (!rows.length) return null;
  rows.sort((a, b) => String(b.nav_date).localeCompare(String(a.nav_date)));
  return { nav: Number(rows[0].last_val), date: String(rows[0].nav_date).slice(0, 10) };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "s-maxage=1800, stale-while-revalidate=3600");
  if (!keys().length) {
    res.status(500).json({ error: "no_api_key", message: "ยังไม่ได้ตั้งค่า SEC_API_KEY ใน Vercel" });
    return;
  }
  const symbols = [...new Set(String(req.query.symbols || "").split(",").map(norm).filter(Boolean))].slice(0, MAX_SYMBOLS);
  if (!symbols.length) {
    res.status(400).json({ error: "no_symbols" });
    return;
  }
  const results = {};
  await Promise.all(
    symbols.map(async (sym) => {
      try {
        const info = await resolve(sym);
        if (!info) {
          results[sym] = { error: "not_found" };
          return;
        }
        const nav = await latestNav(info, sym);
        results[sym] = nav ? { ...nav, proj_id: info.proj_id, name: info.name } : { error: "no_nav", proj_id: info.proj_id };
      } catch (e) {
        results[sym] = { error: "api_error", message: String(e.message || e) };
      }
    })
  );
  res.status(200).json({ results, fetchedAt: new Date().toISOString() });
}
