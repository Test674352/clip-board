const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const num = (n) => Number(n).toLocaleString("en-US");
const short = (n) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(n);
const digits = (s) => Number(String(s).replace(/[,\s]/g, "") || NaN);

async function api(path, body) {
  let r;
  try {
    r = await fetch("/api/" + path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new Error("No connection. Try again."); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || "Something broke. Try again."), { status: r.status });
  return d;
}
// Slow hash in the browser, so the server never sees anyone's real password.
async function stretch(name, password) {
  const t = new TextEncoder(), key = name.trim().replace(/^@/, "").toLowerCase();
  const k = await crypto.subtle.importKey("raw", t.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: t.encode("clip-board:" + key), iterations: 300000 }, k, 256);
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
