import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler, Next } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Auth, AuthedUser } from "./auth.js";
import type { CoreDb } from "./db.js";
import type { KV } from "./kv.js";
import { rateLimit } from "./rate-limit.js";
import type { Registry } from "./registry.js";
import { buildSpec } from "./spec.js";
import type { EventBus } from "./ws.js";

export interface AppDeps {
  registry: Registry;
  kv: KV;
  db: CoreDb;
  auth: Auth;
  eventBus: EventBus;
}

/** Default sliding-window budget: 120 requests / 60s per token + module. */
const DEFAULT_RATE_LIMIT = 120;

/**
 * Per-module rate-limit overrides (requests / 60s).
 *
 * The Lich module carries four publisher loops that each POST state and poll
 * commands every 3s (~160 req/min total) on the shared machine token, plus the
 * 60s watchdog timer and UI reads. With the 120/min default the sliding window
 * starved one publisher at a time for 30-50s, so the watchdog saw the
 * character as offline and restarted a healthy session (Fisternar/Neleourg
 * relogs, 2026-12-13). Keep this above the publisher floor (sessions * 40/min)
 * with headroom, but bounded.
 */
const MODULE_RATE_LIMITS: Readonly<Record<string, number>> = {
  "/api/modules/lich": 600,
};

function pathMatches(pattern: string, path: string): boolean {
  const pSegs = pattern.split("/").filter(Boolean);
  const rSegs = path.split("/").filter(Boolean);
  if (pSegs.length !== rSegs.length) return false;
  for (let i = 0; i < pSegs.length; i++) {
    if (pSegs[i].startsWith(":")) continue;
    if (pSegs[i] !== rSegs[i]) return false;
  }
  return true;
}

function scopeGuard(m: import("./types.js").Module): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const user = c.get("user") as AuthedUser | undefined;
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (user.scopes.includes("*")) return next();
    const rel = c.req.path.slice(m.prefix.length).split("?")[0];
    const method = c.req.method.toUpperCase();
    // Prefer literal segments over :param patterns (most-specific match wins).
    let allowed: string[] | undefined;
    let bestScore = -1;
    for (const [key, scopes] of Object.entries(m.routeScopes)) {
      const [kmethod, kpath] = key.split(" ");
      if (kmethod !== method || !pathMatches(kpath, rel)) continue;
      const literalCount = kpath.split("/").filter((seg) => seg && !seg.startsWith(":")).length;
      if (literalCount > bestScore) {
        bestScore = literalCount;
        allowed = scopes;
      }
    }
    if (!allowed) return c.json({ error: "forbidden", route: `${method} ${rel}` }, 403);
    if (allowed.some((sc) => user.scopes.includes(sc))) return next();
    return c.json({ error: "forbidden", route: `${method} ${rel}` }, 403);
  };
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const moduleDeps = { kv: deps.kv, db: deps.db, eventBus: deps.eventBus };

  app.get("/health", (c) => c.json({ status: "ok", ts: Date.now() }));

  // Identity: the authenticated token's name + scopes (drives frontend scope gating).
  app.get("/api/me", deps.auth.authMiddleware(), (c: Context<{ Variables: { user: AuthedUser } }>) =>
    c.json({ name: c.get("user").name, scopes: c.get("user").scopes }),
  );

  for (const m of deps.registry.list()) {
    const router = new OpenAPIHono();
    router.use("*", deps.auth.authMiddleware());
    // Global request-body cap: bounds memory on multipart uploads and all bodies.
    router.use("*", bodyLimit({ maxSize: 50 * 1024 * 1024 }));
    router.use(
      "*",
      rateLimit({
        kv: deps.kv,
        windowMs: 60_000,
        max: MODULE_RATE_LIMITS[m.prefix] ?? DEFAULT_RATE_LIMIT,
        // Per user + module, not just per user: a chatty producer on one module
        // (e.g. Lich's continuous state publisher) must not starve every other
        // module sharing the same machine token (see #85).
        keyFn: (c) => `${(c.get("user") as { name: string }).name}:${m.prefix}`,
      }),
    );
    router.use("*", scopeGuard(m));
    m.registerRoutes(router, moduleDeps);
    app.route(m.prefix, router);
  }

  app.get("/api/spec", deps.auth.authMiddleware(), async (c) => {
    const spec = await buildSpec(deps.registry);
    return c.json(spec);
  });

  return app;
}
