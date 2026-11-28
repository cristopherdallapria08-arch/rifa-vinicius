import { getStore } from "@netlify/blobs";

const KEY = "state";
const TOTAL = 350;
// Números já pagos antes do site ficar online
const SEED_PAID = [2, 8, 13, 14, 16, 19, 20, 23, 29, 37, 39, 44, 46, 48, 67, 73, 74, 88, 100, 150, 175, 179, 250, 350];
const HOLD_MS = 15 * 60 * 1000;      // reserva enquanto paga
const CLAIM_MS = 48 * 3600 * 1000;   // depois de "Já paguei", segura até o organizador confirmar

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export default async (req) => {
  const store = getStore("rifa");
  const state = (await store.get(KEY, { type: "json" })) || { numbers: {} };
  const now = Date.now();
  let dirty = false;
  // Aplica cada número da lista inicial uma única vez (se o organizador liberar depois, não volta)
  const done = new Set(state.seededList || []);
  for (const n of SEED_PAID) {
    if (done.has(n)) continue;
    state.numbers[n] = { status: "paid" };
    done.add(n); dirty = true;
  }
  state.seededList = [...done];
  for (const [n, i] of Object.entries(state.numbers)) {
    if (i.status === "reserved" && i.expiresAt < now) { delete state.numbers[n]; dirty = true; }
  }
  const save = async () => { await store.setJSON(KEY, state); };
  const pub = () => ({
    numbers: Object.fromEntries(Object.entries(state.numbers).map(([n, i]) => [n, { status: i.status === "paid" ? "paid" : "taken" }])),
  });

  if (req.method === "GET") {
    if (dirty) await save();
    return json(pub());
  }
  if (req.method !== "POST") return json({ error: "método inválido" }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: "json inválido" }, 400); }
  const nums = Array.isArray(body.nums) ? [...new Set(body.nums.map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= TOTAL) : [];

  if (body.action === "reserve") {
    const orderId = String(body.orderId || "");
    if (!orderId || !nums.length || nums.length > 100) return json({ error: "pedido inválido" }, 400);
    const conflicts = nums.filter((n) => state.numbers[n]);
    if (conflicts.length) { if (dirty) await save(); return json({ error: "conflict", conflicts, ...pub() }, 409); }
    for (const n of nums) {
      state.numbers[n] = { status: "reserved", orderId, name: String(body.name || "").slice(0, 80), phone: String(body.phone || "").slice(0, 30), expiresAt: now + HOLD_MS };
    }
    await save();
    return json({ ok: true, ...pub() });
  }

  if (body.action === "extend" || body.action === "cancel") {
    const orderId = String(body.orderId || "");
    for (const [n, i] of Object.entries(state.numbers)) {
      if (i.orderId === orderId && i.status === "reserved") {
        if (body.action === "cancel") delete state.numbers[n];
        else i.expiresAt = now + CLAIM_MS;
      }
    }
    await save();
    return json({ ok: true, ...pub() });
  }

  // ações do organizador
  const pass = process.env.ADMIN_PASSWORD;
  if (!pass) return json({ error: "Defina a variável ADMIN_PASSWORD no Netlify." }, 403);
  if (req.headers.get("x-admin-password") !== pass) return json({ error: "Senha incorreta." }, 401);

  if (body.action === "admin_list") {
    return json({ ok: true, numbers: state.numbers });
  }
  if (body.action === "admin_set") {
    const status = body.status; // free | held | paid
    for (const n of nums) {
      if (status === "free") delete state.numbers[n];
      else state.numbers[n] = { ...(state.numbers[n] || {}), status: status === "paid" ? "paid" : "held" };
      if (state.numbers[n]) delete state.numbers[n].expiresAt;
    }
    await save();
    return json({ ok: true, numbers: state.numbers });
  }
  return json({ error: "ação inválida" }, 400);
};
