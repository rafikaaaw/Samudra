import { getStore } from "@netlify/blobs";
import { expandIcs } from "./lib/ical.mjs";

// Server hanya menyimpan data terenkripsi per tim. Kunci dan isi tidak pernah
// dikirim ke server. "x-team" adalah ID tim turunan dari kode tim (tidak bisa
// ditebak), jadi hanya yang punya kode tim yang bisa membaca atau menulis.
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const TID = /^[0-9a-f]{32}$/;
const ID = /^[A-Za-z0-9_-]{6,40}$/;
const MAX_ITEMS = 500, MAX_MEMBERS = 50, MAX_B = 20000;

export default async (req) => {
  // Google Kalender: server mengambil alamat rahasia iCal milik pengguna (hanya host Google).
  if (req.method === "POST" && new URL(req.url).pathname === "/kopi-api/ical") {
    let u;
    try {
      const body = await req.json();
      u = new URL(String(body.url || "").trim().replace(/^webcal:\/\//i, "https://"));
    } catch { return json({ error: "Alamat tidak valid" }, 400); }
    const okHost = u.protocol === "https:" && (u.hostname === "calendar.google.com" || u.hostname === "www.google.com");
    if (!okHost || !u.pathname.startsWith("/calendar/ical/")) return json({ error: "Gunakan alamat rahasia iCal dari Google Kalender" }, 400);
    let text;
    try {
      const res = await fetch(u.toString(), { redirect: "error", signal: AbortSignal.timeout(10000), headers: { accept: "text/calendar" } });
      if (!res.ok) return json({ error: "Google menolak alamat ini. Salin ulang alamat rahasianya." }, 502);
      text = await res.text();
    } catch { return json({ error: "Tidak bisa mengambil kalender dari Google" }, 502); }
    if (text.length > 8_000_000) return json({ error: "Kalender terlalu besar" }, 413);
    try {
      const now = Date.now();
      return json({ events: expandIcs(text, now - 2 * 86400000, now + 120 * 86400000) });
    } catch { return json({ error: "Isi kalender tidak bisa dibaca" }, 422); }
  }

  const tid = req.headers.get("x-team") || "";
  if (!TID.test(tid)) return json({ error: "ID tim tidak valid" }, 400);
  const store = getStore({ name: "kopi", consistency: "strong" });
  const parts = new URL(req.url).pathname.replace(/^\/kopi-api\//, "").split("/").filter(Boolean);
  const kind = parts[0], id = parts[1];

  if (req.method === "GET" && kind === "all") {
    const read = async (sub) => {
      const { blobs } = await store.list({ prefix: `t/${tid}/${sub}/` });
      const rows = await Promise.all(
        blobs.map(async (b) => {
          const v = await store.get(b.key, { type: "json", consistency: "strong" });
          return v ? { id: b.key.split("/").pop(), b: v.b, t: v.t } : null;
        })
      );
      return rows.filter(Boolean);
    };
    const [items, members] = await Promise.all([read("i"), read("m")]);
    return json({ items, members });
  }

  if ((kind === "item" || kind === "member") && ID.test(id || "")) {
    const sub = kind === "item" ? "i" : "m";
    const key = `t/${tid}/${sub}/${id}`;
    if (req.method === "DELETE") {
      await store.delete(key);
      return json({ ok: true });
    }
    if (req.method === "PUT") {
      const text = await req.text();
      if (text.length > MAX_B + 100) return json({ error: "Data terlalu besar" }, 413);
      let b;
      try { b = JSON.parse(text).b; } catch { return json({ error: "Format salah" }, 400); }
      if (typeof b !== "string" || b.length > MAX_B) return json({ error: "Format salah" }, 400);
      const exists = await store.get(key, { type: "json", consistency: "strong" });
      if (!exists) {
        const { blobs } = await store.list({ prefix: `t/${tid}/${sub}/` });
        if (blobs.length >= (sub === "i" ? MAX_ITEMS : MAX_MEMBERS)) return json({ error: "Tim penuh" }, 413);
      }
      await store.setJSON(key, { b, t: Date.now() });
      return json({ ok: true });
    }
  }
  return json({ error: "Tidak ditemukan" }, 404);
};

export const config = { path: "/kopi-api/*" };
