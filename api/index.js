import pg from "pg";

// Change the money rules here.
const RULES = { minViews: 10000, perVideo: 3, prizes: [100, 51, 25] };

const DAY = 864e5;
const HOSTS = { "tiktok.com": "TikTok", "instagram.com": "Instagram", "youtube.com": "YouTube", "youtu.be": "YouTube" };

class Oops extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const json = (data, status = 200, headers = {}) =>
  Response.json(data, { status, headers: { "cache-control": "no-store", ...headers } });
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

function cleanName(raw) {
  const name = String(raw ?? "").trim().replace(/^@/, "");
  if (!/^[\w.]{2,32}(#\d{4})?$/.test(name))
    throw new Oops("Use your Discord username: letters, numbers, dots and underscores.");
  return name;
}
// The browser sends a PBKDF2 hash, never the password itself.
function cleanHash(raw) {
  if (!/^[0-9a-f]{64}$/.test(raw ?? "")) throw new Oops("Something went wrong with the password. Reload and try again.");
  return raw;
}
function cleanViews(raw) {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > 5e9) throw new Oops("Enter the views as a whole number.");
  if (n < RULES.minViews) throw new Oops(`A video needs at least ${RULES.minViews.toLocaleString("en-US")} views.`);
  return n;
}
// Same video, same key, whatever tracking junk is on the link.
function cleanLink(raw) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw); } catch { throw new Oops("That doesn't look like a link."); }
  const host = u.hostname.toLowerCase();
  const base = Object.keys(HOSTS).find((h) => host === h || host.endsWith("." + h));
  if (!base) throw new Oops("Use a TikTok, Instagram or YouTube link.");
  const platform = HOSTS[base], p = u.pathname.replace(/\/+$/, "");
  let id;
  if (platform === "YouTube")
    id = base === "youtu.be" ? p.slice(1) : u.searchParams.get("v") || p.match(/^\/(?:shorts|live|embed)\/([\w-]+)/)?.[1];
  else if (platform === "Instagram") id = p.match(/\/(?:p|reels?|tv)\/([\w-]+)/)?.[1] || p.match(/^\/share\/.+/)?.[0];
  else id = p.match(/\/(?:video|photo)\/(\d+)/)?.[1] || (/^(vm|vt)\./.test(host) || p.startsWith("/t/") ? p : null);
  if (!id) throw new Oops("Link to the video itself, not a profile.");
  const url = platform === "YouTube" ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : `https://${host}${p}`;
  return { url, platform, key: platform + ":" + id };
}


pg.types.setTypeParser(20, Number); // BIGINT as a normal number
const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
const pool = url && new pg.Pool({ connectionString: url, max: 3 });
pool?.on("error", (e) => console.error(e));

const SCHEMA = `
  SELECT pg_advisory_xact_lock(7201);
  CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, name TEXT NOT NULL, key TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS videos(id SERIAL PRIMARY KEY, uid INTEGER NOT NULL REFERENCES users ON DELETE CASCADE, url TEXT NOT NULL, key TEXT UNIQUE NOT NULL, platform TEXT NOT NULL,
    claimed BIGINT NOT NULL, views BIGINT NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', paid INTEGER NOT NULL DEFAULT 0, created BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid INTEGER NOT NULL, expires BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS tries(bucket TEXT PRIMARY KEY, n INTEGER NOT NULL, reset BIGINT NOT NULL);`;
let ready;

const board = {
  async all(q, ...a) { let i = 0; return (await pool.query(q.replace(/\?/g, () => "$" + ++i), a)).rows; },
  async one(q, ...a) { return (await this.all(q, ...a))[0]; },

  // Counts one attempt; call clear() after a success.
  async limit(bucket, max, ms) {
    const now = Date.now();
    await this.all("DELETE FROM tries WHERE reset < ?", now);
    const t = await this.one("INSERT INTO tries VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n = tries.n + 1 RETURNING n", bucket, now + ms);
    if (t.n > max) throw new Oops("Too many tries. Wait 15 minutes.", 429);
  },
  clear(bucket) { return this.all("DELETE FROM tries WHERE bucket = ?", bucket); },

  // user 0 is the owner's admin session
  async session(user, cookie) {
    const token = random(), age = user ? 60 : 7;
    await this.all("DELETE FROM sessions WHERE expires < ?", Date.now());
    await this.all("INSERT INTO sessions VALUES(?,?,?)", await sha(token), user, Date.now() + age * DAY);
    return json({ ok: true }, 200, { "set-cookie": `${cookie}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age * 86400}` });
  },
  async who(req, cookie) {
    const token = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|; )${cookie}=([0-9a-f]{64})`))?.[1];
    const s = token && await this.one("SELECT * FROM sessions WHERE token = ? AND expires > ?", await sha(token), Date.now());
    return s ? { user: s.uid, token: s.token } : null;
  },

  async ranking() {
    const rows = await this.all(`SELECT u.id, u.name, u.created, COALESCE(SUM(v.views),0)::bigint views, COUNT(v.id) videos, COALESCE(SUM(1 - v.paid),0) unpaid
      FROM users u LEFT JOIN videos v ON v.uid = u.id AND v.status = 'approved'
      GROUP BY u.id ORDER BY views DESC, u.created ASC, u.id ASC`);
    return rows.map((r, i) => {
      const bonus = r.views > 0 ? RULES.prizes[i] || 0 : 0;
      return { ...r, rank: i + 1, bonus, earned: r.videos * RULES.perVideo + bonus, owed: r.videos ? r.unpaid * RULES.perVideo : 0 };
    });
  },

  async fetch(req) {
    try {
      if (!pool) throw new Oops("No database yet. Add a Postgres database to this project in Vercel, then redeploy.", 503);
      await (ready ??= pool.query(SCHEMA).catch((e) => { ready = null; throw e; }));
      return await this.route(req);
    } catch (e) {
      if (e.code === "23505") return json({ error: "That was already taken or sent in." }, 409); // two at the same moment
      if (e instanceof Oops) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Something broke. Try again." }, 500);
    }
  },

  async route(req) {
    const u0 = new URL(req.url), path = u0.searchParams.get("p") ?? u0.pathname.slice(5), post = req.method === "POST";
    const ip = req.headers.get("x-real-ip") || "local";
    let b = {};
    if (post) {
      // JSON only, so other sites can't submit forms as a logged-in user
      if (!req.headers.get("content-type")?.startsWith("application/json")) throw new Oops("Bad request.");
      b = await req.json().catch(() => null);
      if (!b || typeof b !== "object") throw new Oops("Bad request.");
    }
    if (path.startsWith("admin/")) return this.admin(req, path.slice(6), post, b, ip);

    if (path === "board" && !post) {
      const s = await this.who(req, "clip");
      const board = (await this.ranking()).map(({ id, name, rank, views, videos, earned }) => ({ name, rank, views, videos, earned, me: id === s?.user }));
      const me = s && await this.one("SELECT name FROM users WHERE id = ?", s.user);
      const mine = me ? await this.all("SELECT id,url,platform,claimed,views,status FROM videos WHERE uid = ? ORDER BY id DESC", s.user) : [];
      return json({ rules: RULES, board, me: me || null, mine });
    }
    if (path === "signup" && post) {
      const name = cleanName(b.name), key = name.toLowerCase(), pass = cleanHash(b.pass);
      await this.limit("signup:" + ip, 10, 9e5);
      const salt = random(), hash = await sha(salt + pass);
      if (await this.one("SELECT 1 FROM users WHERE key = ?", key)) throw new Oops("That Discord name already has an account. Log in instead.", 409);
      const u = await this.one("INSERT INTO users(name,key,salt,hash,created) VALUES(?,?,?,?,?) RETURNING id", name, key, salt, hash, Date.now());
      return this.session(u.id, "clip");
    }
    if (path === "login" && post) {
      const key = cleanName(b.name).toLowerCase(), pass = cleanHash(b.pass), bucket = `login:${ip}:${key}`;
      await this.limit(bucket, 10, 9e5);
      const u = await this.one("SELECT * FROM users WHERE key = ?", key);
      if (!u || (await sha(u.salt + pass)) !== u.hash) throw new Oops("Wrong Discord name or password.", 401);
      await this.clear(bucket);
      return this.session(u.id, "clip");
    }

    const s = await this.who(req, "clip");
    if (!s) throw new Oops("Log in first.", 401);
    if (path === "logout" && post) {
      await this.all("DELETE FROM sessions WHERE token = ?", s.token);
      return json({ ok: true });
    }
    if (path === "submit" && post) {
      const link = cleanLink(String(b.url ?? "").trim()), views = cleanViews(b.views);
      if ((await this.one("SELECT COUNT(*) n FROM videos WHERE uid = ? AND status = 'pending'", s.user)).n >= 50) throw new Oops("You have 50 videos waiting. Let those get checked first.");
      if (await this.one("SELECT 1 FROM videos WHERE key = ?", link.key)) throw new Oops("That video was already sent in.", 409);
      await this.all("INSERT INTO videos(uid,url,key,platform,claimed,created) VALUES(?,?,?,?,?,?)", s.user, link.url, link.key, link.platform, views, Date.now());
      return json({ ok: true });
    }
    const v = await this.one("SELECT * FROM videos WHERE id = ? AND uid = ?", Number(b.id) || 0, s.user);
    if (path === "update" && post) {
      if (!v) throw new Oops("Video not found.", 404);
      const views = cleanViews(b.views);
      if (v.status === "approved" && views <= v.views) throw new Oops("Enter more views than it has now.");
      await this.all("UPDATE videos SET claimed = ?, status = ? WHERE id = ?", views, v.status === "approved" ? "approved" : "pending", v.id);
      return json({ ok: true });
    }
    if (path === "remove" && post) {
      if (!v) throw new Oops("Video not found.", 404);
      if (v.status === "approved") throw new Oops("Approved videos stay on the board.");
      await this.all("DELETE FROM videos WHERE id = ?", v.id);
      return json({ ok: true });
    }
    throw new Oops("Not found.", 404);
  },

  async admin(req, path, post, b, ip) {
    if (path === "login" && post) {
      if (!process.env.ADMIN_PASSWORD) throw new Oops("Add the ADMIN_PASSWORD environment variable in Vercel, then redeploy.", 503);
      await this.limit("admin:" + ip, 10, 9e5);
      if ((await sha(String(b.password))) !== (await sha(process.env.ADMIN_PASSWORD))) throw new Oops("Wrong password.", 401);
      await this.clear("admin:" + ip);
      return this.session(0, "clipadmin");
    }
    const s = await this.who(req, "clipadmin");
    if (!s || s.user !== 0) throw new Oops("Log in first.", 401);

    if (path === "data" && !post)
      return json({
        rules: RULES,
        clippers: await this.ranking(),
        queue: await this.all(`SELECT v.*, u.name FROM videos v JOIN users u ON u.id = v.uid
          WHERE v.status = 'pending' OR (v.status = 'approved' AND v.claimed > v.views) ORDER BY v.id`),
        done: await this.all(`SELECT v.*, u.name FROM videos v JOIN users u ON u.id = v.uid WHERE v.status = 'approved' ORDER BY v.id DESC LIMIT 200`),
      });
    if (!post) throw new Oops("Not found.", 404);
    const id = Number(b.id) || 0;
    if (path === "logout") await this.all("DELETE FROM sessions WHERE token = ?", s.token);
    else if (path === "approve") {
      const views = cleanViews(b.views);
      await this.all("UPDATE videos SET status = 'approved', views = ?, claimed = ? WHERE id = ?", views, views, id);
    } else if (path === "reject")
      // Rejecting a view update keeps the video at its last approved count
      await this.all("UPDATE videos SET status = CASE status WHEN 'approved' THEN 'approved' ELSE 'rejected' END, claimed = CASE status WHEN 'approved' THEN views ELSE claimed END WHERE id = ?", id);
    else if (path === "remove") await this.all("UPDATE videos SET status = 'rejected', views = 0 WHERE id = ?", id);
    else if (path === "paid") {
      // Only the count the owner saw, so a video approved meanwhile isn't swallowed
      const n = (await this.one("SELECT COUNT(*) n FROM videos WHERE uid = ? AND status = 'approved' AND paid = 0", id)).n;
      if (n !== b.count) throw new Oops("That amount changed. Check it again.", 409);
      await this.all("UPDATE videos SET paid = 1 WHERE uid = ? AND status = 'approved'", id);
    } else if (path === "password") {
      const salt = random(), hash = await sha(salt + cleanHash(b.pass));
      await this.all("UPDATE users SET salt = ?, hash = ? WHERE id = ?", salt, hash, id);
      await this.all("DELETE FROM sessions WHERE uid = ? AND uid != 0", id);
    } else if (path === "delete") {
      await this.all("DELETE FROM sessions WHERE uid = ? AND uid != 0", id);
      await this.all("DELETE FROM users WHERE id = ?", id); // their videos go with them
    } else throw new Oops("Not found.", 404);
    return json({ ok: true });
  },
};

export const GET = (req) => board.fetch(req);
export const POST = (req) => board.fetch(req);
