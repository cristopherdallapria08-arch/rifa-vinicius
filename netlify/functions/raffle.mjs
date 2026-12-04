// Backend da Rifa Beneficente do Vinicius (Netlify Functions + Netlify Blobs)
// Variáveis no Netlify: ADMIN_PASSWORD (obrigatória p/ modo organizador), TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID (opcionais)
import { getStore } from "@netlify/blobs";
const KEY = "state", TOTAL = 350, PRICE = 10, HOLD = 15 * 60 * 1000, CLAIM = 48 * 3600 * 1000, HIST = 7 * 24 * 3600 * 1000;
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const brl = (n) => "R$ " + (n * PRICE).toFixed(2).replace(".", ",");
const fmt = (a) => [...a].sort((x, y) => x - y).map((n) => String(n).padStart(3, "0")).join(", ");

// Reservas vencidas saem da grade (ficam 7 dias no histórico p/ conferência).
const clean = (st, now) => {
  st.h ||= []; const ex = {};
  for (const [n, i] of Object.entries(st.n)) if (i.s === "r" && i.e < now) {
    (ex[i.o] ||= { o: i.o, name: i.name, phone: i.phone, nums: [], t: i.t || i.e - HOLD }).nums.push(+n);
    delete st.n[n];
  }
  for (const o of Object.values(ex)) { o.nums.sort((a, b) => a - b); st.h = st.h.filter((x) => x.o !== o.o); st.h.unshift(o); }
  st.h = st.h.filter((x) => x.t > now - HIST).slice(0, 300);
};
// Público: só status. Admin: com nome e telefone.
const pub = (st, admin = false) => {
  const numbers = {}, r = [], p = [];
  for (const [n, i] of Object.entries(st.n)) {
    const paid = i.s === "p";
    numbers[n] = admin ? { status: paid ? "paid" : "held", name: i.name || "", phone: i.phone || "" } : { status: paid ? "paid" : "held" };
    (paid ? p : r).push(+n);
  }
  return { numbers, r, p };
};
async function notify(text) {
  const t = process.env.TELEGRAM_BOT_TOKEN, c = process.env.TELEGRAM_CHAT_ID;
  if (!t || !c) return;
  try { await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: c, text }) }); } catch {}
}
// Escrita condicional: só grava se ninguém alterou no meio tempo (evita vender o mesmo número 2x).
async function mutate(store, fn) {
  for (let k = 0; k < 10; k++) {
    const cur = await store.getWithMetadata(KEY, { type: "json", consistency: "strong" });
    const st = cur?.data || { n: {} };
    const out = fn(st);
    if (out.noWrite) return out;
    const w = await store.setJSON(KEY, st, cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (w.modified) return out;
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 160));
  }
  return { error: "busy" };
}
export default async (req) => {
  const store = getStore({ name: "rifa-vinicius", consistency: "strong" });
  if (req.method === "GET") {
    const st = (await store.get(KEY, { type: "json", consistency: "strong" })) || { n: {} };
    clean(st, Date.now());
    return json(pub(st));
  }
  if (req.method !== "POST") return json({ error: "método inválido" }, 405);
  let b; try { b = await req.json(); } catch { return json({ error: "json inválido" }, 400); }
  const nums = [...new Set((Array.isArray(b.nums) ? b.nums : []).map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= TOTAL);
  const oid = String(b.orderId || "").slice(0, 40), now = Date.now();

  if (b.action === "reserve") {
    if (!oid || !nums.length || nums.length > 100) return json({ error: "pedido inválido" }, 400);
    const name = String(b.name || "").slice(0, 80), phone = String(b.phone || "").slice(0, 30);
    const out = await mutate(store, (st) => {
      clean(st, now);
      const c = nums.filter((n) => st.n[n]);
      if (c.length) return { noWrite: true, error: "conflict", conflicts: c, ...pub(st) };
      for (const n of nums) st.n[n] = { s: "r", o: oid, name, phone, t: now, e: now + HOLD };
      return { ok: true, ...pub(st) };
    });
    if (out.ok) await notify(`❤️ NOVO PEDIDO (Pix gerado)\nNome: ${name}\nTelefone: ${phone}\nNúmeros: ${fmt(nums)}\nTotal: ${brl(nums.length)}`);
    return json(out, out.error === "conflict" ? 409 : out.error ? 503 : 200);
  }
  if (b.action === "extend" || b.action === "cancel") {
    let info = null;
    const out = await mutate(store, (st) => {
      clean(st, now);
      const ns = []; let name = "", phone = "";
      for (const [n, i] of Object.entries(st.n)) if (i.o === oid && i.s === "r") {
        ns.push(+n); name = i.name; phone = i.phone;
        if (b.action === "cancel") delete st.n[n]; else { i.e = now + CLAIM; i.c = 1; }
      }
      info = { ns, name, phone };
      return { ok: true, ...pub(st) };
    });
    if (out.ok && b.action === "extend") {
      const had = info.ns.length > 0, ns = had ? info.ns : nums;
      if (ns.length) await notify(`✅ "JÁ PAGUEI" — confira o Pix no app do banco\nNome: ${had ? info.name : String(b.name || "").slice(0, 80)}\nTelefone: ${had ? info.phone : String(b.phone || "").slice(0, 30)}\nNúmeros: ${fmt(ns)}\nTotal: ${brl(ns.length)}${had ? "" : "\n⚠️ A reserva já tinha expirado: confira se os números ainda estão livres."}`);
    }
    return json(out, out.error ? 503 : 200);
  }
  if (b.action === "admin_list" || b.action === "admin_set") {
    const pw = process.env.ADMIN_PASSWORD;
    if (!pw) return json({ error: "Defina ADMIN_PASSWORD no Netlify." }, 403);
    if (req.headers.get("x-admin-password") !== pw) return json({ error: "Senha incorreta." }, 401);
  }
  if (b.action === "admin_list") {
    const st = (await store.get(KEY, { type: "json", consistency: "strong" })) || { n: {} };
    clean(st, now);
    const by = {};
    for (const [n, i] of Object.entries(st.n)) if (i.s === "r") {
      (by[i.o] ||= { o: i.o, name: i.name, phone: i.phone, nums: [], claimed: !!i.c, exp: i.e }).nums.push(+n);
    }
    const orders = Object.values(by).map((o) => ({ ...o, nums: o.nums.sort((x, y) => x - y) })).sort((a, b) => (b.claimed - a.claimed) || (a.exp - b.exp));
    return json({ ok: true, orders, hist: st.h || [], ...pub(st, true) });
  }
  if (b.action === "admin_set") {
    // status: "free" libera | "held" reserva por 48h | "paid" marca como pago
    const out = await mutate(store, (st) => {
      if (!["free", "held", "paid"].includes(b.status)) return { noWrite: true, error: "status inválido" };
      const who = b.name ? { o: oid, name: String(b.name).slice(0, 80), phone: String(b.phone || "").slice(0, 30) } : {};
      for (const n of nums) {
        if (b.status === "free") delete st.n[n];
        else if (b.status === "paid") { st.n[n] = { ...(st.n[n] || {}), s: "p", ...who }; delete st.n[n].e; }
        else st.n[n] = { ...(st.n[n] || {}), s: "r", o: st.n[n]?.o || "adm", t: now, e: now + CLAIM, c: 1, ...who };
      }
      return { ok: true, ...pub(st, true) };
    });
    return json(out, out.error ? 400 : 200);
  }
  return json({ error: "ação inválida" }, 400);
};
