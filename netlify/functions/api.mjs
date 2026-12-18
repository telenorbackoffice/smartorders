import { getStore } from "@netlify/blobs";
import { timingSafeEqual, randomBytes, scryptSync, createHmac } from "node:crypto";
import seed from "../lib/seed.mjs";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BAD = new Set(["__proto__", "constructor", "prototype"]);
const clean = (n) => typeof n === "string" && n.trim() && n.length <= 80 && !BAD.has(n) && !/[\/\\~*\[\]?.]/.test(n);
const mk = (d) => "days-" + d.slice(0, 7);
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
class HttpErr extends Error { constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; } }
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

// ---- accounts. One admin, set with ADMIN_USERNAME / ADMIN_ACCESS_CODE in Netlify. Everyone else is a "user" the admin creates.
const adminName = () => (process.env.ADMIN_USERNAME || "admin").trim().toLowerCase();
const adminCode = () => process.env.ADMIN_ACCESS_CODE || "";
const hashCode = (code, salt) => scryptSync(code, salt, 32).toString("hex");
const makeUser = (code) => { const salt = randomBytes(16).toString("hex"); return { salt, hash: hashCode(code, salt), created: Date.now() }; };
const okCode = (u, code) => { const t = u || { salt: "00", hash: "00" }; const a = Buffer.from(hashCode(code, t.salt), "hex"), b = Buffer.from(t.hash, "hex"); return !!u && a.length === b.length && timingSafeEqual(a, b); };
const NAME = /^[a-z0-9][a-z0-9.-]{1,29}$/;
const pick = (o, k) => (Object.hasOwn(o, k) ? o[k] : null);
const getUsers = async (s) => (await s.get("users", { type: "json" })) || {};
const userList = (users) => Object.entries(users).map(([username, u]) => ({ username, created: u.created || 0 })).sort((a, b) => a.username.localeCompare(b.username));
async function getSecret(s) {
  let k = await s.get("secret");
  if (!k) { k = randomBytes(32).toString("hex"); await s.set("secret", k); }
  return k;
}
const sign = (payload, secret) => { const b = Buffer.from(JSON.stringify(payload)).toString("base64url"); return b + "." + createHmac("sha256", secret).update(b).digest("base64url"); };
async function authed(req, s) {
  const t = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
  const [b, sig] = t.split(".");
  const fail = () => new HttpErr(401, "Please sign in.");
  if (!b || !sig) throw fail();
  if (!same(sig, createHmac("sha256", await getSecret(s)).update(b).digest("base64url"))) throw fail();
  let p; try { p = JSON.parse(Buffer.from(b, "base64url").toString()); } catch { throw fail(); }
  if (typeof p.u !== "string" || !(p.exp > Date.now())) throw new HttpErr(401, "Your session ended. Please sign in again.");
  if (p.r === "admin") { if (p.u !== adminName() || !adminCode()) throw fail(); return { username: p.u, role: "admin" }; }
  if (!pick(await getUsers(s), p.u)) throw new HttpErr(401, "Your session ended. Please sign in again.");
  return { username: p.u, role: "user" };
}

// ---- activity log: who changed what, kept per month
async function writeLog(s, user, entries) {
  try {
    const k = "log-" + new Date().toISOString().slice(0, 7);
    let l = (await s.get(k, { type: "json" })) || [];
    const t = Date.now();
    for (const e of entries) l.push({ t, u: user, a: e.a, x: e.x });
    if (l.length > 8000) l = l.slice(-8000);
    await s.setJSON(k, l);
  } catch (e) { console.error("log failed", e); }
}
async function readLog(s, limit) {
  const { blobs } = await s.list({ prefix: "log-" });
  const keys = blobs.map((b) => b.key).sort().reverse();
  let out = [];
  for (const k of keys) {
    out = out.concat(((await s.get(k, { type: "json" })) || []).slice().reverse());
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

const readMonth = async (s, key) => (await s.get(key, { type: "json" })) || {};

async function getLists(s) {
  let l = await s.get("lists", { type: "json" });
  if (!l) {
    l = seed.lists;
    await s.setJSON("lists", l);
    const by = {};
    for (const [d, v] of Object.entries(seed.days)) (by[mk(d)] ??= {})[d] = v;
    for (const [k, v] of Object.entries(by)) await s.setJSON(k, v);
  }
  return l;
}

async function fullState(s) {
  const lists = await getLists(s);
  const { blobs } = await s.list({ prefix: "days-" });
  const out = {};
  await Promise.all(blobs.map(async (b) => Object.assign(out, await readMonth(s, b.key))));
  const days = Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { lists, days };
}

function checkLists(x) {
  if (!x || ![x.emps, x.stores, x.former].every(Array.isArray)) return null;
  const emps = x.emps.map((v) => String(v).trim()), former = x.former.map((v) => String(v).trim()), stores = x.stores.map((v) => String(v).trim());
  const all = [...emps, ...former];
  if (emps.length > 500 || former.length > 500 || stores.length > 200) return null;
  if (![...all, ...stores].every(clean)) return null;
  const low = (a) => a.map((v) => v.toLowerCase());
  if (new Set(low(all)).size !== all.length || new Set(low(stores)).size !== stores.length || low(stores).includes("off")) return null;
  const info = {};
  for (const n of all) {
    const w = x.info && Object.hasOwn(x.info, n) && x.info[n] && Array.isArray(x.info[n].was) ? x.info[n].was.map(String).filter(clean).slice(0, 20) : [];
    if (w.length) info[n] = { was: w };
  }
  return { emps, stores, former, info };
}

// Every schedule write goes through here. A day is a map of employee -> store, so one person can never hold two stores on a date.
// Returns the list of real changes, for the activity log.
async function applyChanges(s, lists, changes, mode) {
  if (!Array.isArray(changes) || changes.length > 3000) throw new HttpErr(400, "Invalid request.");
  const known = new Set([...lists.emps, ...lists.former]), stores = new Set(["Off", ...lists.stores]), by = {}, diffs = [];
  for (const c of changes) {
    if (!c || !DATE.test(c.date) || isNaN(Date.parse(c.date)) || typeof c.emp !== "string" || typeof c.store !== "string" || c.emp.length > 80 || BAD.has(c.emp)) throw new HttpErr(400, "Invalid change.");
    if (c.store !== "" && (!known.has(c.emp) || !stores.has(c.store))) throw new HttpErr(400, `Unknown employee or store: ${c.emp} / ${c.store}`);
    (by[mk(c.date)] ??= []).push(c);
  }
  for (const [key, list] of Object.entries(by)) {
    const m = await readMonth(s, key);
    for (const c of list) {
      const day = (m[c.date] ??= {});
      const cur = day[c.emp] || "";
      if (mode === "add" && cur && cur !== "Off" && cur[0] !== "?" && cur !== c.store) throw new HttpErr(409, `${c.emp} is already at ${cur} on this date.`, { current: cur });
      if (cur !== c.store) diffs.push({ date: c.date, emp: c.emp, from: cur, to: c.store });
      if (c.store === "") delete day[c.emp]; else day[c.emp] = c.store;
      if (!Object.keys(day).length) delete m[c.date];
    }
    await s.setJSON(key, m);
  }
  return diffs;
}

const REASONS = { upload: "Excel upload", copy: "Copy previous 2 weeks", clear: "All Clear", "remove-employee": "Employee removed (future shifts cleared)" };
const list = (a) => a.join(", ");

export default async (req) => {
  try {
    const url = new URL(req.url), route = url.pathname.replace(/^\/api\/?/, "");
    const s = getStore({ name: "schedule", consistency: "strong" });
    const readBody = async () => { try { return await req.json(); } catch { throw new HttpErr(400, "Invalid request."); } };

    if (req.method === "POST" && route === "login") {
      if (!adminCode()) throw new HttpErr(500, "Setup needed: add ADMIN_ACCESS_CODE in Netlify under Environment variables, then redeploy.");
      const b = await readBody(), name = String(b.username || "").trim().toLowerCase(), code = String(b.code || "");
      let role = null;
      if (name === adminName()) { if (same(code, adminCode())) role = "admin"; }
      else if (okCode(pick(await getUsers(s), name), code)) role = "user";
      if (!role) { await new Promise((r) => setTimeout(r, 700)); throw new HttpErr(401, "Wrong username or access code."); }
      await writeLog(s, name, [{ a: "Login", x: "" }]);
      return json({ token: sign({ u: name, r: role, exp: Date.now() + 12 * 3600e3 }, await getSecret(s)), username: name, role });
    }

    const me = await authed(req, s);
    const admin = () => { if (me.role !== "admin") throw new HttpErr(403, "Only the admin can do that."); };

    if (req.method === "GET") {
      if (route === "state") return json(await fullState(s));
      if (route === "users") { admin(); return json({ users: userList(await getUsers(s)) }); }
      if (route === "log") { admin(); return json({ log: await readLog(s, Math.min(5000, Math.max(1, Number(url.searchParams.get("limit")) || 500))) }); }
      throw new HttpErr(404, "Not found.");
    }
    if (req.method !== "POST") throw new HttpErr(405, "Not allowed.");
    const body = await readBody();

    if (route === "logout") { await writeLog(s, me.username, [{ a: "Logout", x: "" }]); return json({ ok: true }); }
    if (route === "export") { admin(); await writeLog(s, me.username, [{ a: "Excel export", x: "" }]); return json({ ok: true }); }

    if (route.startsWith("user-")) {
      admin();
      const users = await getUsers(s), name = String(body.username || "").trim().toLowerCase();
      const codeOk = typeof body.code === "string" && body.code.length >= 6 && body.code.length <= 100;
      if (route === "user-add") {
        if (!NAME.test(name) || name === adminName() || pick(users, name)) throw new HttpErr(400, "Username must be 2 to 30 letters, numbers, dots or dashes, and not already used.");
        if (!codeOk) throw new HttpErr(400, "Access code must be at least 6 characters.");
        users[name] = makeUser(body.code);
        await writeLog(s, me.username, [{ a: "User created", x: name }]);
      } else if (route === "user-code") {
        if (!pick(users, name)) throw new HttpErr(404, "No such user.");
        if (!codeOk) throw new HttpErr(400, "Access code must be at least 6 characters.");
        users[name] = { ...makeUser(body.code), created: users[name].created };
        await writeLog(s, me.username, [{ a: "Access code reset", x: name }]);
      } else if (route === "user-remove") {
        if (!pick(users, name)) throw new HttpErr(404, "No such user.");
        delete users[name];
        await writeLog(s, me.username, [{ a: "User removed", x: name }]);
      } else throw new HttpErr(404, "Not found.");
      await s.setJSON("users", users);
      return json({ users: userList(users) });
    }

    const lists = await getLists(s);
    if (route === "assign") {
      const diffs = await applyChanges(s, lists, [{ date: body.date, emp: body.emp, store: body.store }], body.mode === "add" ? "add" : "set");
      await writeLog(s, me.username, diffs.map((d) => ({ a: "Schedule", x: `${d.emp}, ${d.date}: ${d.from || "(blank)"} → ${d.to || "(cleared)"}` })));
    } else if (route === "bulk") {
      admin();
      const diffs = await applyChanges(s, lists, body.changes, "set");
      if (diffs.length) {
        const ds = diffs.map((d) => d.date).sort();
        await writeLog(s, me.username, [{ a: REASONS[body.reason] || "Bulk update", x: `${diffs.length} entries changed, ${ds[0]} to ${ds[ds.length - 1]}` }]);
      }
    } else if (route === "lists") {
      admin();
      const nl = checkLists(body.lists);
      if (!nl) throw new HttpErr(400, "Invalid list. Names must be unique and cannot contain . / \\ ~ * [ ] ?");
      const oldAll = [...lists.emps, ...lists.former], newAll = [...nl.emps, ...nl.former], ev = [];
      const added = newAll.filter((e) => !oldAll.includes(e)), removed = nl.former.filter((e) => !lists.former.includes(e)), restored = lists.former.filter((e) => nl.emps.includes(e)), stAdded = nl.stores.filter((e) => !lists.stores.includes(e));
      if (added.length) ev.push({ a: "Employee added", x: list(added) });
      if (removed.length) ev.push({ a: "Employee removed", x: list(removed) });
      if (restored.length) ev.push({ a: "Employee restored", x: list(restored) });
      if (stAdded.length) ev.push({ a: "Store added", x: list(stAdded) });
      await s.setJSON("lists", nl);
      await writeLog(s, me.username, ev);
    } else if (route === "rename") {
      admin();
      const { old, newName } = body, all = [...lists.emps, ...lists.former];
      if (!all.includes(old) || !clean(newName) || all.some((e) => e !== old && e.toLowerCase() === newName.toLowerCase())) throw new HttpErr(400, "That name is invalid or already on the list.");
      const sw = (a) => a.map((e) => (e === old ? newName : e)), info = { ...lists.info };
      const was = [...((info[old] && info[old].was) || []), old]; delete info[old]; info[newName] = { was };
      await s.setJSON("lists", { emps: sw(lists.emps), stores: lists.stores, former: sw(lists.former), info });
      const { blobs } = await s.list({ prefix: "days-" });
      for (const b of blobs) {
        const m = await readMonth(s, b.key); let hit = false;
        for (const day of Object.values(m)) if (Object.hasOwn(day, old)) { day[newName] = day[old]; delete day[old]; hit = true; }
        if (hit) await s.setJSON(b.key, m);
      }
      await writeLog(s, me.username, [{ a: "Employee renamed", x: `${old} → ${newName}` }]);
    } else throw new HttpErr(404, "Not found.");
    return json(await fullState(s));
  } catch (e) {
    if (e instanceof HttpErr) return json({ error: e.message, ...e.extra }, e.status);
    console.error(e);
    return json({ error: "Server error. Try again." }, 500);
  }
};

export const config = { path: "/api/*" };
