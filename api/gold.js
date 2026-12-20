// Vercel serverless function: latest Thai gold prices announced by the Gold Traders Association
// (สมาคมค้าทองคำ, 96.5% gold, baht per baht-weight).
// GET /api/gold → { ok, source, updated, bar: { buy, sell }, ornament: { buy, sell } }
// Reads the association's public price page; falls back to the open thai-gold-api, which mirrors it.

export const config = { maxDuration: 20 };

const num = (v) => {
  const n = parseFloat(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 1000 ? n : null;
};

async function fromGoldTraders() {
  const res = await fetch("https://www.goldtraders.or.th/", {
    headers: { "User-Agent": "Mozilla/5.0 (WealthVitality personal dashboard)", Accept: "text/html" },
  });
  if (!res.ok) throw new Error(`goldtraders ${res.status}`);
  const html = await res.text();
  // The page labels each price with an element id ending in lblBLBuy / lblBLSell / lblOMBuy / lblOMSell.
  const pick = (suffix) => {
    const m = new RegExp(`id="[^"]*${suffix}"[^>]*>([^<]+)<`, "i").exec(html);
    return m ? num(m[1]) : null;
  };
  const bar = { buy: pick("lblBLBuy"), sell: pick("lblBLSell") };
  const ornament = { buy: pick("lblOMBuy"), sell: pick("lblOMSell") };
  const asOf = (/id="[^"]*lblAsTime"[^>]*>([^<]+)</i.exec(html) || [])[1];
  if (!bar.buy || !ornament.buy) throw new Error("goldtraders: prices not found on page");
  return { source: "goldtraders.or.th", updated: asOf ? asOf.trim() : null, bar, ornament };
}

async function fromThaiGoldApi() {
  const res = await fetch("https://api.chnwt.dev/thai-gold-api/latest", { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`thai-gold-api ${res.status}`);
  const j = await res.json();
  const p = j?.response?.price;
  const bar = { buy: num(p?.gold_bar?.buy), sell: num(p?.gold_bar?.sell) };
  const ornament = { buy: num(p?.gold?.buy), sell: num(p?.gold?.sell) };
  if (!bar.buy || !ornament.buy) throw new Error("thai-gold-api: no prices");
  const r = j.response;
  return { source: "thai-gold-api (ข้อมูลจาก goldtraders.or.th)", updated: [r.update_date, r.update_time].filter(Boolean).join(" "), bar, ornament };
}

export default async function handler(req, res) {
  const errors = [];
  for (const get of [fromGoldTraders, fromThaiGoldApi]) {
    try {
      const data = await get();
      res.setHeader("Cache-Control", "s-maxage=600, stale-while-revalidate=1800");
      return res.status(200).json({ ok: true, ...data, fetchedAt: new Date().toISOString() });
    } catch (e) {
      errors.push(String(e.message || e));
    }
  }
  res.setHeader("Cache-Control", "no-store");
  return res.status(502).json({ ok: false, errors });
}
