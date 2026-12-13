import { getStore } from "@netlify/blobs";
import { timingSafeEqual, randomInt } from "node:crypto";

const ALPHA = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const gen = () => Array.from({ length: 8 }, () => ALPHA[randomInt(ALPHA.length)]).join("");
const norm = (c) => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

async function load(store) {
  let db = await store.get("db", { type: "json", consistency: "strong" });
  if (!db) {
    db = { students: [1, 2, 3].map((n) => ({ id: "s" + n, name: "Siswa " + n, code: gen(), tasks: [], materi: {} })) };
    await store.setJSON("db", db);
  }
  return db;
}

export default async (req) => {
  const master = (process.env.MASTER_CODE || "").trim();
  if (master.length < 8) return json({ error: "MASTER_CODE belum diatur (minimal 8 karakter)." }, 500);

  const code = (req.headers.get("x-code") || "").trim();
  const store = getStore({ name: "samudra", consistency: "strong" });
  const db = await load(store);

  let role = null, me = null;
  if (code && same(code, master)) role = "teacher";
  else {
    const n = norm(code);
    if (n) me = db.students.find((s) => same(s.code, n));
    if (me) role = "student";
  }
  if (!role) {
    await new Promise((r) => setTimeout(r, 600));
    return json({ error: "Kode salah" }, 401);
  }

  const path = new URL(req.url).pathname.replace(/\/+$/, "");

  if (req.method === "GET" && path === "/api/data") {
    if (role === "teacher") return json({ role, students: db.students });
    return json({ role, name: me.name, tasks: me.tasks, materi: me.materi, rem: me.rem || {} });
  }

  if (req.method === "POST" && path === "/api/submit") {
    if (role !== "student") return json({ error: "Hanya siswa yang bisa mengirim" }, 403);
    let body = {};
    try { body = await req.json(); } catch {}
    const t = me.tasks.find((x) => x.id === body.id);
    if (!t || t.type === "kegiatan") return json({ error: "Tugas tidak ditemukan" }, 404);
    if (t.done) return json({ error: "Sudah diterima" }, 409);
    if (body.cancel === true) { delete t.st; delete t.note; delete t.at; }
    else { t.st = "pending"; t.note = String(body.note || "").slice(0, 500); t.at = Date.now(); delete t.fb; }
    await store.setJSON("db", db);
    return json({ task: t });
  }

  if (role !== "teacher") return json({ error: "Hanya guru yang boleh mengubah data" }, 403);

  if (req.method === "POST" && path === "/api/review") {
    let body = {};
    try { body = await req.json(); } catch {}
    const st = db.students.find((s) => s.id === body.sid);
    const t = st && st.tasks.find((x) => x.id === body.id);
    if (!t) return json({ error: "Tugas tidak ditemukan" }, 404);
    const fb = String(body.fb || "").slice(0, 200);
    if (body.action === "accept") { t.done = true; t.st = "done"; t.acc = Date.now(); }
    else { t.done = false; t.st = "returned"; }
    if (fb) t.fb = fb; else delete t.fb;
    await store.setJSON("db", db);
    return json({ task: t });
  }

  if (req.method === "PUT" && path === "/api/data") {
    const text = await req.text();
    if (text.length > 1_000_000) return json({ error: "Data terlalu besar" }, 413);
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: "Format salah" }, 400); }
    const inc = new Map((Array.isArray(body.students) ? body.students : []).map((s) => [s.id, s]));
    db.students = db.students.map((s) => {
      const n = inc.get(s.id);
      if (!n) return s;
      return {
        ...s,
        name: String(n.name || s.name).slice(0, 40),
        tasks: Array.isArray(n.tasks)
          ? n.tasks.slice(0, 2000).map((t) => {
              const o = (s.tasks || []).find((x) => x.id === t.id);
              const r = { ...t };
              for (const k of ["st", "note", "at", "fb"]) { delete r[k]; if (o && o[k] !== undefined) r[k] = o[k]; }
              if (r.done) { if (r.st === "pending" || r.st === "returned") r.st = "done"; }
              else if (r.st === "done") delete r.st;
              return r;
            })
          : s.tasks,
        materi: n.materi && typeof n.materi === "object" ? n.materi : s.materi,
        rem: n.rem && typeof n.rem === "object"
          ? { title: String(n.rem.title || "").slice(0, 40), sub: String(n.rem.sub || "").slice(0, 80), note: String(n.rem.note || "").slice(0, 300) }
          : s.rem,
      };
    });
    await store.setJSON("db", db);
    return json({ ok: true });
  }

  if (req.method === "POST" && path === "/api/newcode") {
    let body = {};
    try { body = await req.json(); } catch {}
    const st = db.students.find((s) => s.id === body.id);
    if (!st) return json({ error: "Siswa tidak ditemukan" }, 404);
    st.code = gen();
    await store.setJSON("db", db);
    return json({ code: st.code });
  }

  return json({ error: "Tidak ditemukan" }, 404);
};

export const config = { path: "/api/*" };
