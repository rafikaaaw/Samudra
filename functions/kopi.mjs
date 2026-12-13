import { getStore } from "@netlify/blobs";

// Pembaca iCal sederhana: mengubah isi kalender Google menjadi daftar kejadian
// (termasuk kegiatan berulang) pada rentang waktu tertentu.
const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
const DAY = 86400000;

const unesc = (s) => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");

function parseLine(l) {
  const i = l.indexOf(":");
  if (i < 0) return null;
  const parts = l.slice(0, i).split(";"), params = {};
  for (const p of parts.slice(1)) {
    const [k, v] = p.split("=");
    params[k.toUpperCase()] = (v || "").replace(/"/g, "");
  }
  return { name: parts[0].toUpperCase(), params, val: l.slice(i + 1) };
}

function tzOff(tz, ts) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ts));
  const g = (t) => +f.find((p) => p.type === t).value;
  return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - ts;
}

function toUtc(y, m, d, h, mi, s, tz) {
  const g = Date.UTC(y, m, d, h, mi, s);
  if (!tz || tz === "UTC") return g;
  try {
    let u = g - tzOff(tz, g);
    u = g - tzOff(tz, u);
    return u;
  } catch {
    return g;
  }
}

function pdt(val, params = {}) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(String(val).trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, d = +m[3];
  if (m[4] === undefined) return { allDay: true, y, mo, d, h: 0, mi: 0, s: 0, tz: null };
  return { allDay: false, y, mo, d, h: +m[4], mi: +m[5], s: +m[6], tz: m[7] ? "UTC" : params.TZID || "UTC" };
}
const utc = (p) => (p.allDay ? Date.UTC(p.y, p.mo, p.d) : toUtc(p.y, p.mo, p.d, p.h, p.mi, p.s, p.tz));

function parseDuration(v) {
  const m = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v);
  if (!m) return 0;
  return ((+m[1] || 0) * 7 + (+m[2] || 0)) * DAY + (+m[3] || 0) * 3600000 + (+m[4] || 0) * 60000 + (+m[5] || 0) * 1000;
}

function parseEvents(text) {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const evs = [];
  let cur = null;
  for (const l of lines) {
    if (l === "BEGIN:VEVENT") { cur = { ex: [] }; continue; }
    if (l === "END:VEVENT") { if (cur && cur.st) evs.push(cur); cur = null; continue; }
    if (!cur) continue;
    const p = parseLine(l);
    if (!p) continue;
    if (p.name === "DTSTART") cur.st = pdt(p.val, p.params);
    else if (p.name === "DTEND") cur.en = pdt(p.val, p.params);
    else if (p.name === "DURATION") cur.dur = parseDuration(p.val);
    else if (p.name === "SUMMARY") cur.n = unesc(p.val);
    else if (p.name === "UID") cur.uid = p.val;
    else if (p.name === "STATUS") cur.status = p.val.toUpperCase();
    else if (p.name === "RRULE") cur.rr = Object.fromEntries(p.val.split(";").map((x) => x.split("=")));
    else if (p.name === "EXDATE") p.val.split(",").forEach((v) => { const d = pdt(v, p.params); if (d) cur.ex.push(utc(d)); });
    else if (p.name === "RECURRENCE-ID") { const d = pdt(p.val, p.params); if (d) cur.rid = utc(d); }
  }
  return evs;
}

const nth = (y, mo, d, n) => {
  if (n > 0) return Math.ceil(d / 7) === n;
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return Math.ceil((last - d + 1) / 7) === -n;
};

function expandIcs(text, from, to) {
  const evs = parseEvents(text);
  const out = [];
  const skip = new Map();
  for (const o of evs) if (o.rid !== undefined) {
    if (!skip.has(o.uid)) skip.set(o.uid, new Set());
    skip.get(o.uid).add(o.rid);
  }
  const add = (e, startUtc, dur) => {
    const n = e.n || "(Tanpa judul)";
    if (e.st.allDay) {
      const days = Math.max(1, Math.round(dur / DAY));
      for (let k = 0; k < days && k < 31; k++) {
        const t = startUtc + k * DAY;
        if (t >= from - DAY && t <= to) out.push({ s: new Date(t).toISOString().slice(0, 10), n, allDay: true });
      }
    } else if (startUtc + dur >= from && startUtc <= to) {
      out.push({ s: new Date(startUtc).toISOString(), n, allDay: false });
    }
  };
  for (const e of evs) {
    if (e.status === "CANCELLED") continue;
    const st = e.st, s0 = utc(st);
    const dur = e.en ? Math.max(0, utc(e.en) - s0) : e.dur !== undefined ? e.dur : st.allDay ? DAY : 0;
    if (e.rid !== undefined || !e.rr) { add(e, s0, dur); continue; }
    const r = e.rr, iv = +r.INTERVAL || 1, cnt = r.COUNT ? +r.COUNT : Infinity;
    let until = Infinity;
    if (r.UNTIL) { const u = pdt(r.UNTIL); if (u) until = utc(u) + (u.allDay ? DAY - 1 : 0); }
    const byday = (r.BYDAY || "").split(",").filter(Boolean).map((x) => { const m = /^([+-]?\d)?([A-Z]{2})$/.exec(x); return m ? { n: m[1] ? +m[1] : 0, d: DAYS[m[2]] } : null; }).filter(Boolean);
    const bymd = (r.BYMONTHDAY || "").split(",").filter(Boolean).map(Number);
    const start0 = Date.UTC(st.y, st.mo, st.d), startWd = new Date(start0).getUTCDay();
    const ex = new Set([...(e.ex || []), ...(skip.get(e.uid) || [])]);
    let n = 0;
    for (let day = start0, guard = 0; guard < 40000; day += DAY, guard++) {
      const dt = new Date(day), y = dt.getUTCFullYear(), mo = dt.getUTCMonth(), d = dt.getUTCDate(), wd = dt.getUTCDay();
      const diff = Math.round((day - start0) / DAY);
      let ok = false;
      if (r.FREQ === "DAILY") ok = diff % iv === 0;
      else if (r.FREQ === "WEEKLY") ok = Math.floor((diff + ((startWd + 6) % 7)) / 7) % iv === 0 && (byday.length ? byday.some((b) => b.d === wd) : wd === startWd);
      else if (r.FREQ === "MONTHLY") {
        if (((y - st.y) * 12 + (mo - st.mo)) % iv === 0) {
          const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
          if (bymd.length) ok = bymd.some((x) => (x > 0 ? d === x : d === last + x + 1));
          else if (byday.length) ok = byday.some((b) => b.d === wd && (b.n === 0 || nth(y, mo, d, b.n)));
          else ok = d === st.d;
        }
      } else if (r.FREQ === "YEARLY") ok = (y - st.y) % iv === 0 && mo === st.mo && d === st.d;
      const inst = st.allDay ? day : toUtc(y, mo, d, st.h, st.mi, st.s, st.tz);
      if (inst > to || inst > until) break;
      if (!ok) continue;
      if (++n > cnt) break;
      if (!ex.has(inst)) add(e, inst, dur);
    }
  }
  out.sort((a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : 0));
  return out.slice(0, 1500);
}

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
