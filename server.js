// Runs the same site as a plain Node server, for hosts other than Vercel.
import http from "node:http";
import { readFileSync } from "node:fs";
import { GET, POST } from "./api/index.js";

const page = (file, type) => ({ body: readFileSync(new URL("public/" + file, import.meta.url)), type });
const files = {
  "/": page("index.html", "text/html; charset=utf-8"),
  "/admin": page("admin.html", "text/html; charset=utf-8"),
  "/style.css": page("style.css", "text/css"),
  "/common.js": page("common.js", "text/javascript"),
};

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, "http://site");
    if (pathname.startsWith("/api/")) {
      const handler = { GET, POST }[req.method];
      if (!handler) return res.writeHead(405).end();
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        if ((size += c.length) > 20000) return res.writeHead(413).end();
        chunks.push(c);
      }
      const headers = new Headers();
      for (const k of ["cookie", "content-type"]) if (req.headers[k]) headers.set(k, req.headers[k]);
      headers.set("x-real-ip", String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress));
      const r = await handler(new Request("http://site" + pathname, { method: req.method, headers, body: req.method === "POST" ? Buffer.concat(chunks) : undefined }));
      return res.writeHead(r.status, Object.fromEntries(r.headers)).end(await r.text());
    }
    const f = files[pathname];
    if (!f) return res.writeHead(404).end("Not found");
    res.writeHead(200, { "content-type": f.type }).end(f.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(process.env.PORT || 3000, "0.0.0.0");
