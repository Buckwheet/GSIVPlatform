import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { describe, expect, it } from "vitest";
import { Auth } from "../../src/core/auth.js";
import { CoreDb } from "../../src/core/db.js";
import { InMemoryKV } from "../../src/core/kv.js";
import { Registry } from "../../src/core/registry.js";
import { createApp } from "../../src/core/server.js";
import type { Module } from "../../src/core/types.js";
import { EventBus } from "../../src/core/ws.js";
import { healthModule } from "../../src/modules/health/index.js";

/** Second no-op module so tests can prove rate-limit isolation between routes. */
const pingRoute = createRoute({
  method: "get",
  path: "/ping",
  responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.boolean() }) } }, description: "ok" } },
});
const pingModule: Module = {
  name: "ping",
  prefix: "/api/modules/ping",
  scopes: [{ name: "ping.read", description: "Read ping" }],
  routeScopes: { "GET /ping": ["ping.read"] },
  registerRoutes(router: OpenAPIHono): void {
    router.openapi(pingRoute, (c) => c.json({ ok: true }));
  },
};

/** Stand-in for the Lich module (same prefix) so the per-module budget is testable without its deps. */
const lichPingRoute = createRoute({
  method: "get",
  path: "/publish",
  responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.boolean() }) } }, description: "ok" } },
});
const lichModule: Module = {
  name: "lich-ping",
  prefix: "/api/modules/lich",
  scopes: [{ name: "lich.read", description: "Read Lich state" }],
  routeScopes: { "GET /publish": ["lich.read"] },
  registerRoutes(router: OpenAPIHono): void {
    router.openapi(lichPingRoute, (c) => c.json({ ok: true }));
  },
};

describe("createApp", () => {
  it("serves public health and authed module status with scope enforcement", async () => {
    const registry = new Registry();
    registry.register(healthModule);
    registry.validate();
    const auth = new Auth(new InMemoryKV());
    auth.loadFromEnv("admin:tok:*");
    const db = new CoreDb(":memory:");
    const app = createApp({ registry, kv: new InMemoryKV(), db, auth, eventBus: new EventBus() });

    const pub = await app.request("/health");
    expect(pub.status).toBe(200);

    const noAuth = await app.request("/api/modules/health/status");
    expect(noAuth.status).toBe(401);

    const ok = await app.request("/api/modules/health/status", { headers: { Authorization: "Bearer tok" } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).status).toBe("ok");

    const spec = await app.request("/api/spec", { headers: { Authorization: "Bearer tok" } });
    expect(spec.status).toBe(200);
    expect((await spec.json()).paths["/api/modules/health/status"]).toBeDefined();
  });
});

describe("rate limiting", () => {
  it("does not let one route's traffic starve another route for the same token", async () => {
    const registry = new Registry();
    registry.register(healthModule);
    registry.register(pingModule);
    registry.validate();
    const auth = new Auth(new InMemoryKV());
    auth.loadFromEnv("admin:tok:*");
    const db = new CoreDb(":memory:");
    const app = createApp({ registry, kv: new InMemoryKV(), db, auth, eventBus: new EventBus() });
    const headers = { Authorization: "Bearer tok" };

    for (let i = 0; i < 120; i++) {
      const res = await app.request("/api/modules/health/status", { headers });
      expect(res.status).toBe(200);
    }
    expect((await app.request("/api/modules/health/status", { headers })).status).toBe(429);

    const ping = await app.request("/api/modules/ping/ping", { headers });
    expect(ping.status).toBe(200);
  });

  it("gives the Lich module headroom for its ~160 req/min of publisher traffic", async () => {
    const registry = new Registry();
    registry.register(healthModule);
    registry.register(lichModule);
    registry.validate();
    const auth = new Auth(new InMemoryKV());
    auth.loadFromEnv("machine:tok:lich.read");
    const db = new CoreDb(":memory:");
    const app = createApp({ registry, kv: new InMemoryKV(), db, auth, eventBus: new EventBus() });
    const headers = { Authorization: "Bearer tok" };

    // The four publisher loops alone produce ~160 req/min; the old 120/min cap
    // starved one character for 30-50s and made the watchdog restart it.
    for (let i = 0; i < 200; i++) {
      const res = await app.request("/api/modules/lich/publish", { headers });
      expect(res.status).toBe(200);
    }

    // Still bounded: the 601st request inside the 60s window is rejected.
    for (let i = 200; i < 600; i++) {
      const res = await app.request("/api/modules/lich/publish", { headers });
      expect(res.status).toBe(200);
    }
    expect((await app.request("/api/modules/lich/publish", { headers })).status).toBe(429);
  });
});

describe("identity endpoint", () => {
  it("/api/me returns the token name and scopes", async () => {
    const db = new CoreDb(":memory:");
    const registry = new Registry();
    registry.register(healthModule);
    registry.validate();
    const auth = new Auth(new InMemoryKV());
    auth.loadFromEnv("limited:tok:gems.read");
    const app = createApp({ registry, kv: new InMemoryKV(), db, auth, eventBus: new EventBus() });

    const res = await app.request("/api/me", { headers: { Authorization: "Bearer tok" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "limited", scopes: ["gems.read"] });
    expect((await app.request("/api/me")).status).toBe(401);
  });
});
