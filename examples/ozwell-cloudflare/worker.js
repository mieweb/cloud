import { DurableObject } from "cloudflare:workers";

const idleTimeout = 10 * 60 * 1000;

export class OzwellDesktop extends DurableObject {
  starting;

  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container.running) {
      ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(idleTimeout));
    }
  }

  async ready() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.desktop,
        instance: "standard-3",
        enableInternet: true,
        env: { OZWELL_COMPUTER_TOKEN: this.env.OZWELL_COMPUTER_TOKEN },
      });
    }
    await container.setInactivityTimeout(idleTimeout);
    const port = container.getTcpPort(8080);
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        const res = await port.fetch("http://desktop/health", {
          headers: { connection: "close" }, signal: AbortSignal.timeout(1500),
        });
        await res.body?.cancel();
        if (res.status === 204) return;
      } catch {
        // The port is unavailable while the desktop boots.
      }
      await scheduler.wait(500);
    }
    throw new Error("Ozwell did not become ready on port 8080");
  }

  async fetch(request) {
    if (!this.ctx.container.running || this.starting) {
      this.starting ??= this.ready().finally(() => { this.starting = undefined; });
      try {
        await this.starting;
      } catch (error) {
        console.error("Desktop startup failed", error);
        return new Response("Desktop is starting or failed to start. Retry, then check Wrangler logs.", {
          status: 503, headers: { "Retry-After": "5" },
        });
      }
    }
    const url = new URL(request.url);
    const scheme = url.protocol.slice(0, -1);
    url.protocol = "http:";
    url.hostname = "desktop";
    url.port = "";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    if (!forwarded.headers.has("upgrade")) forwarded.headers.set("connection", "close");
    forwarded.headers.set("x-forwarded-proto", scheme);
    const port = this.ctx.container.getTcpPort(8080);
    try {
      return await port.fetch(forwarded);
    } catch (error) {
      // A reused local Wrangler connection can close between requests.
      if (forwarded.headers.has("upgrade") || !["GET", "HEAD"].includes(request.method)) throw error;
      return port.fetch(new Request(url, { method: request.method, headers: forwarded.headers }));
    }
  }
}

export default {
  async fetch(request, env) {
    const token = env.OZWELL_COMPUTER_TOKEN;
    if (!token) return new Response("Desktop secret missing", { status: 503 });
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/login") {
      const form = new URLSearchParams(await request.text());
      if (form.get("token") !== token) return new Response("Incorrect desktop token", { status: 401 });
      const secure = url.protocol === "https:" ? "; Secure" : "";
      return new Response(null, { status: 303, headers: {
        Location: "/",
        "set-cookie": `ozwell_computer_token=${token}; Path=/; HttpOnly; SameSite=Lax${secure}`,
        "cache-control": "no-store",
      } });
    }
    const cookie = (request.headers.get("cookie") || "").split(";").map(part => part.trim());
    if (!cookie.includes(`ozwell_computer_token=${token}`) &&
        request.headers.get("authorization") !== `Bearer ${token}`) {
      if (request.method === "GET" && url.pathname === "/") {
        return new Response('<!doctype html><title>Ozwell trial</title><form action="/login" method="post"><label>Desktop token <input name="token" type="password" required autofocus></label> <button>Open desktop</button></form>', {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" },
        });
      }
      return new Response("Desktop token required", { status: 401 });
    }
    return env.DESKTOP.getByName("trial").fetch(request);
  },
};
