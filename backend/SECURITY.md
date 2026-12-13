# GSIVPlatform — Security Model

> **2026-09-10 security review** — findings from the Cloudflare/deployment review are documented in
> [`docs/security/2026-09-10-security-review.md`](../docs/security/2026-09-10-security-review.md):
> 2 critical (live API tokens published in this public repo; Cloudflare `Flexible` SSL with no TLS at
> the origin), 4 high (origin bypasses Cloudflare; no WAF/rate-limiting/bot protection; no HSTS with a
> TLS 1.0 floor; `NOPASSWD: ALL` sudo behind admin-scoped file/exec endpoints).
> **Phase 0 — rotating the published `AUTH_TOKENS` — has NOT been started.** Until it is done, treat
> every token value that appears anywhere in this repo as compromised.

## Auth
- Bearer tokens from `AUTH_TOKENS` env (`name:token[:scope1,scope2]`).
- Missing scopes => full admin (`*`). This is intentional and documented;
  scope-less tokens are the bootstrap/admin path. Real friend tokens must
  declare explicit scopes.
- Constant-time token comparison (`crypto.timingSafeEqual`).
- Per-token scope lists enforced per route via `scopeGuard` (derived from the
  module's `routeScopes` map) — **enforced at request time, not just validated
  at boot**.
- KV audit keys are full SHA-256 hashes of the token — never the token itself.

## Scopes
- Every route MUST declare a scope; scopeGuard enforces at request time (fail-closed 403), and buildSpec throws when serving /api/spec if any route is missing from routeScopes (registry.validate() checks scope usage/key format at boot).
- Admin `*` bypasses scope checks.
- A route whose path matches no `routeScopes` entry returns 403 (fail closed).
- No route may be public unless explicitly mounted outside `/api/modules/*`
  (only `/health` is public today).

## Rate limiting
- Sliding window per authed user **and module** (keyed by token owner name +
  module prefix), applied at module mount. Keyed by authenticated user — not by
  client-supplied headers — so it cannot be spoofed. The per-module split keeps
  a chatty producer (the Lich publisher) from starving other modules that share
  the same machine token.
- Default 120 req/min. `MODULE_RATE_LIMITS` in `core/server.ts` raises the
  **Lich** module to 600 req/min: four Lich sessions each publish state and poll
  commands every 3s (~160 req/min) on the machine token, plus the 60s watchdog
  timer and UI reads. At 120/min the limiter starved one publisher for 30–50s,
  the watchdog saw it as offline, and restarted a healthy session (2026-12-13).
- Public endpoints (`/health`) have no rate limit; keep them side-effect-free.

## Data
- All SQL through better-sqlite3 prepared statements.
- No shell execution, no eval. (Future modules that need Ruby entry.yaml
  access must go through a dedicated, review-gated core capability.)

## Secrets
- `.env` gitignored. `.env.example` contains placeholders only.
- No secrets in tests or docs. Lockfiles are committed (they pin versions)
  but contain no credentials.
- The `admin:changeme:*` value in `.env.example` is a placeholder — replace it
  with a real generated token (UUID) in `.env`, never commit `.env`.

## Future module gate
Every module plan MUST include: scopes declared and used, routeScopes coverage
(so `scopeGuard` can enforce), rate-limit appropriateness, a `SECURITY.md`
delta, and a security_review pass before merge.

## Module: inventory (first feature module)
- Read-only SQLite over the production `inv.db3` (opened `{ readonly: true }`).
- Single scope `inventory.read` on all 7 GET routes (enforced by scopeGuard).
- DB path from `INV_DB_PATH` env, never hardcoded in commits.
- Server boots without inventory if the DB is missing (module skipped with a warning) — availability never depends on inv.db3.
- No write queries, no shell execution.

## Module: pricing (sales-tracker fold-in)
- Scopes: `pricing.read` (sales/intelligence/listings read), `pricing.write` (POST /listings), `pricing.scrape` (POST /scrape). All enforced by scopeGuard.
- Scraper fetches public data from `https://shops.elanthia.online/data/removed_items.json` — no credentials; ETag cached in scrape_state to avoid redundant fetches. External host is rate-limited by the module-level limiter plus the operator's manual trigger cadence (no scheduled auto-scrape by default).
- All SQL prepared statements; the only free-text input (`q` in /sales, gem_type in /gems/*) is bound via named parameters — LIKE wildcards are not escaped (matches v1 behavior; filter-only, not injection).
- Pricing DB is a core service: open failure is fatal (server does not boot silently degraded, unlike optional inventory).

## Module: gems (jar pipeline)
- Scopes: `gems.read` (jar statuses, queue reads), `gems.write` (publish jar status, claim/clear, queue join/done). All enforced by scopeGuard.
- State is KV-backed operational data (`gems:jars:*`, `gems:queue:*`) — ephemeral like v1's Redis, not durable records; no SQL, no shell execution.
- Queues are FIFO by join order with dedupe (already-queued returns `position: "already_queued"`); char names are lowercased for storage and keys.
- Queue join/done is a non-atomic KV read-modify-write (single-key JSON array). v1 used atomic Redis sorted sets; at this scale (one mule, a handful of characters) lost updates are an accepted, documented trade-off rather than a risk.
- WS events emitted on the core EventBus: `jars_update`, `jars_claimed`, `queue_update` — server-authoritative state; REST remains the source of truth (per ws-data-pattern.md).
- `full_jars` payloads pass through as published by the Lich jarrer (`{id, type, portions}`) — treated as opaque data, validated structurally.

## Module: healer
- Scopes: `healer.read` (status, requests, next), `healer.write` (register, heartbeat, request/accept/complete). All enforced by scopeGuard.
- State is KV-backed operational data (`healer:registry:<char>`, `healer:requests`) — ephemeral like v1's in-memory Maps, but reboot-resilient; no SQL, no shell execution.
- Healers are pruned when their heartbeat is >30s stale (on /status reads); the request list is capped at 50 (pruned on complete) — both faithful to v1.
- Request creation/accept/complete is a non-atomic KV read-modify-write on `healer:requests` (single-key JSON array; same accepted trade-off as the gems module queues). request_id comes from `kv.incr`, which is atomic in both KV backends.
- `request_id`s come from an atomic KV counter (`kv.incr`); char names lowercased for registry keys.
- WS events emitted on the core EventBus: `healer_update`, `heal_request`, `heal_accepted`, `heal_complete` — server-authoritative; REST remains the source of truth.
- `next/:healer` only exposes the oldest pending request whose room matches the healer's current room; request bodies are structurally validated.

## Module: characters (managed + systemd)
- Scopes: `characters.read` (list + status), `characters.write` (start/stop/restart). All enforced by scopeGuard.
- **Shell execution is confined to the review-gated core capability `core/systemd.ts`** — the only place `child_process.execFile` is used. It allowlists actions (`start`/`stop`/`restart`/`show`, fail-closed otherwise), strictly validates character names before deriving units (`gs4sd-lich@<Name>.service`), and always calls execFile with an **args array** (never a shell string) + timeout. Routes never build unit strings.
- **entry.yaml access is confined to `core/entry-yaml.ts`** (parse-only via the `yaml` package, no eval); each `char_name` is validated against the same strict regex. `ENTRY_YAML_PATH` env, default `/opt/gs4sd/lich5/data/entry.yaml` — never hardcoded in commits.
- Managed list is KV-backed (`characters:managed`, lowercased names), seeded once at boot from entry.yaml. Deviation from v1: `stop` removes the char from managed ONLY when the systemctl stop succeeded (v1 unmanaged even on failure, which could orphan a still-running session).
- start/stop/restart 404 on unknown characters (only launchable entry.yaml chars have units) — stricter than v1.
- No invdb/account-scan enrichment yet (needs the accounts module; cross-module imports are forbidden) — lands with Phase A #4.

## Module: gameview (streams + auto-provision)
- **On-launch auto-provisioning is confined to the review-gated `core/stream-provision.ts`** — the only code that writes the VellumFE host stack. When `POST /launch/:char` targets a char with no `VELLUM_STREAMS` entry, the provisioner: writes `gs4sd-lich@<Char>.service.d/override.conf` (adding `--detachable-client`, preserving the char's real `--start-scripts`), writes `vellum-fe@<Char>.service.d/override.conf`, `daemon-reload`s + `enable --now`s the stream, restarts the Lich unit only if it is active, appends a `@<char> host …` matcher + handler to the Caddyfile, and extends the server `.env` `VELLUM_STREAMS`. It then updates the module's in-memory stream map; **no synchronous backend restart** (would kill the in-flight response). All writes are backup-then-write to `.bak.<ts>`; on any failure the provisioner restores every backup + removes the drop-ins + stops/disables the new stream unit before returning — no half-applied state.
- **Path + name hygiene:** every char-derived path goes through the same strict `validateCharName` (`[A-Za-z][A-Za-z0-9_-]{0,31}`) as `Systemd`; systemd/Caddyfile/.env paths are injected via env (`VELLUM_SYSTEMD_DIR`/`VELLUM_CADDYFILE`/`VELLUM_ENV_FILE`), never derived from request input. No shell strings — all exec is `execFile(cmd, args)` args arrays against fixed `systemctl`/`caddy` command shapes. `--start-scripts` is read from the unit's resolved ExecStart, never from the request.
- **Privilege model (2026-09-10):** `gsiv-platform.service` runs as the unprivileged `ubuntu` user, so every host mutation in the provisioner now goes through `sudo` — `sudo systemctl daemon-reload|enable --now|restart|stop|disable`, `sudo caddy validate|reload`, `sudo rm -f -- <drop-ins>`, and drop-in content staged in `tmpdir()` then `sudo install [-d] -m 644|755` into `/etc/systemd/system`. Still no shell strings: `execFile` with fixed argv arrays, and the only request-influenced value that can reach a privileged command is the `validateCharName`-checked character name embedded in unit/path names. `sudo` is NOPASSWD for that service account on this host (systemd control already required it). Caddyfile/backend `.env` keep the plain fs layer (service-owned) so their ownership/mode is never changed, and no privileged write target exists outside the injected `VELLUM_SYSTEMD_DIR`/`VELLUM_CADDYFILE`/`VELLUM_ENV_FILE` paths. Unit tests assert the exact privileged argv, including that drop-ins are installed (never plain-written) and removed via `sudo rm -f --` on rollback.
- **Scope gate:** the launch route requires `lich.write`/`characters.write` (unchanged). Provisioning rides the same gate — it is not separately exposed.


## Module: accounts (accounts + entry, TOTP-gated)
- Scopes: `accounts.read` (accounts/scan status/totp status/verify), `accounts.write` (scan, entry.yaml mutations, TOTP setup). All enforced by scopeGuard.
- **TOTP gate:** every entry.yaml mutation (add/delete account, password change, add/delete character) requires a valid TOTP code from `core/totp.ts` (secret file mode 0600, window-1 verify, `TOTP_SECRET_PATH` env). v1 error strings preserved. `/totp/verify` is a rate-limited oracle; `/totp/reset` is code-gated (v1-faithful: re-enrollment requires holding the current secret; a lost secret needs operator file deletion).
- **Credentials:** account passwords are encrypted with Lich PasswordCipher via the review-gated `core/ruby.ts` (fixed Ruby templates + ARGV — no user input interpolated into scripts, an injection fix vs v1). Decryption happens only inside `core/ruby.ts` for the scan; plaintext passwords are never logged and never appear in responses; they travel to the API over TLS in prod (v1-faithful).
- **entry.yaml writes** go through the extended `core/entry-yaml.ts` (backup-then-write `.bak.<ts>`; account/char names validated with the strict regex).
- **Scan:** SGE auth + active character list via `core/sge.ts` (TLS, injectable transport); scan results persist in CoreDb (`accounts`, `account_characters` migrations). Scan-all runs in the background with a process-local lock and 30s spacing between accounts (injectable for tests). play.net inactive-char scraping is confined to the review-gated `core/playdotnet.ts` — HTTPS to hardcoded `www.play.net` URLs only, standard TLS verification (play.net web serves a valid public cert, unlike eaccess), plaintext password in the login POST body only (never logged/returned), injectable fetch for tests, 5-attempt retry + non-fatal on failure. The scrape performs a web login per scanned account (weekly cadence + failed-account re-checks). Store-balance scraping remains a tracked follow-on.
- `TOTP_SECRET_PATH` / `ENTRY_YAML_PATH` envs, never hardcoded in commits.
- **Known trade-offs (v1/Lich-faithful, server-only):** the plaintext password is passed to Ruby via ARGV (briefly visible in the process list during encrypt/decrypt — v1 behavior; stdin-passing is a tracked follow-on); the SGE TLS socket uses `rejectUnauthorized: false` (v1 + Lich do the same for eaccess.play.net).

## Module: config (config files + go2 + eherbs)
- Scopes: `config.read` (list/read config files, go2/eherbs settings), `config.write` (write config files, copy-from, go2/eherbs settings). All enforced by scopeGuard.
- **lich.db3 access is confined to `core/lich-db.ts`** — the only place Ruby runs against the Lich sqlite db (`LICH_DB_PATH` env, default `/opt/gs4sd/lich5/data/lich.db3`). Fixed Ruby templates; scope (`{INSTANCE}:{Char}`) and settings JSON pass via ARGV — never interpolated into Ruby source (v1 interpolated the scope: an injection risk). Char names validated with the strict regex; `instance` restricted to `GSIV`/`GST`/`GS3`.
- **Lich config dir IO is confined to `core/config-files.ts`** (`GSIV_DATA_DIR`/`GST_DATA_DIR`, derived from the entry.yaml dir). Every relative path is segment-validated and resolved inside the char dir (traversal-proof: `..`, absolute, empty segments rejected — stricter than v1's `startsWith` guard). Writes and copy-from are backup-then-write (`.bak.<ts>`).
- Route path deviation vs v1: config file paths travel as `?path=` query (GET) / `{path, content}` body (PUT) instead of a path wildcard — router compatibility; same semantics.
- No SQL prepared statements outside CoreDb; no eval, no shell strings; Ruby confined to core/lich-db.ts (and core/ruby.ts for PasswordCipher).
- **Known trade-offs (v1-faithful):** one `LICH_DB_PATH` serves all instances (GSIV+GST share the db — v1 assumption, unverifiable on dev); `.bak.<ts>` backups accumulate unbounded (v1 behavior — rotation is a tracked follow-on); no symlink/realpath check or write payload cap (rate limit applies; v1 had neither). `mapdb_use_portals` GET now normalizes 'yes'/'no' back to boolean (round-trip fix vs v1).

## Module: analysis (combat log analysis + upload + history)
- Scopes: `analysis.read` (output/status/usage, history, game-log tail), `analysis.write` (kick scripts, upload logs). All enforced by scopeGuard.
- **The AI itself runs in server-side shell scripts** (`run-analysis.sh`, `shiva-loop.sh` under `ANALYSIS_DATA_DIR`, default `/opt/gs4sd/data`) — the backend never talks to a provider. Executing them is confined to the review-gated `core/script-runner.ts`: a **fixed allowlist** of script paths, no arguments ever, args-array execFile, fire-and-forget (v1 unref semantics).
- **Analysis/log dir IO is confined to `core/analysis-files.ts`** (`ANALYSIS_DATA_DIR`, `LICH_LOG_DIR`): reads output/status/usage/history files (missing → empty/[]); uploads are filename-sanitized `[A-Za-z0-9._-]`, `.log`-only, **size-capped 50 MB** (new vs v1), and character names strictly validated (v1 used the raw character as a path segment — a traversal risk); game-log tail is recursive under `LICH_LOG_DIR/GSIV-<Char>` with a 500-line cap and `<pushStream>`/`<popStream>` filtering.
- `ANALYSIS_DATA_DIR`/`LICH_LOG_DIR` envs, never hardcoded in commits (defaults mirror v1).
- Not ported: v1 `GET /api/logs` (event history — needs the logEvent core, a later item); the analysis shell scripts themselves should be reviewed server-side separately (they run as the service user).
- **Known trade-offs (v1-faithful):** upload response includes the absolute destination path (v1 behavior); no symlink/realpath containment on the upload dir (same gap as config-files, documented); file reads are synchronous on the request path (small files, v1 behavior). Script kickoff is fire-and-forget with the child unref'd and NO timeout (analysis runs for minutes — v1 semantics).

## Module: lich (publisher state, command dispatch, watchdog, premium)

The v1 Lich integration channel ported to v2 (2026-08-11). KV-backed operational state:
publisher heartbeats (`lich:state:<char>`), FIFO command queue (`lich:cmdq:<char>`),
premium info (`lich:premium:<char>`), plus the watchdog endpoint.

- **Auth + scopes:** every route requires a token; `lich.read` on GET (status/watchdog/commands poll),
  `lich.write` on POST (publish/commands/premium). The `machine` token grants both (plus the module
  scopes the scripts touch: gems/healer/characters/pricing) — never `*`.
- **Input validation:** publish/premium accept a `character` string + arbitrary JSON (`catchall`); command
  bodies zod-validated (`target`, `cmd` required). `cmd` is opaque — the *consumer* (Lich publisher)
  decides whether it is a game command or `;script`. No execution happens server-side.
- **Command queue:** a single KV JSON array per char (no Redis lists); FIFO pop on read is the poll
  contract with the Lich publisher (single consumer per char) — acceptable for the single-instance deploy.
- **Watchdog:** `GET /watchdog` TCP-probes `storm.gs4.game.play.net:10024` (env-overridable, 30s cache)
  and reports per-char online from heartbeat recency (90s stale window — raised from 30s so a short
  publisher stall does not make the watchdog script restart a live session). Read-only — the *script*
  decides restarts, gated on `systemctl is-enabled` so disabled units are never started (v2's managed
  list = all entry.yaml chars, unlike v1 which only listed actively-managed chars).
- **Events:** publish/commands/premium emit `lich_state` / `lich_command` / `lich_premium` on the event bus
  (no new WS topics wired yet — API-only module).

## Module: updates (upstream release watch)

Read-only outbound check that upstream VellumFE has not moved on without us
(2026-09-11). CoreDb-backed: `updates_state` (last check + newest tag seen) and
`updates_notifications` (one row per tag, unread until acked).

- **Auth + scopes:** `updates.read` on `GET /notifications`, `updates.write` on
  `POST /notifications/ack`. API-only: no page, no nav item — the shell's 🔔 bell
  is the only consumer.
- **Outbound only, fixed destination:** the check fetches
  `https://api.github.com/repos/Nisugi/VellumFE/releases` (repo from `UPDATES_REPO`,
  never from a request) — there is no caller-supplied URL, so no SSRF surface. The
  optional `UPDATES_GITHUB_TOKEN` is sent as a bearer header to that host only.
- **No host mutation:** nothing here touches systemd, files, Caddy, or the game
  streams; it only records state and files a notification. Taking an upgrade stays a
  manual, user-approved playbook run (`deploy/VELLUMFE-UPGRADE.md`).
- **Failure contained:** `poll()` never throws — a failed check is stored as
  `lastError` and logged, so a GitHub outage can't crash or wedge the service. The
  poll timer is `unref()`d and its interval is validated (`UPDATES_POLL_MS`, default
  6h), so a malformed value cannot produce a hot loop.
- **Untrusted input:** the GitHub payload is validated (non-array throws; drafts and
  non-semver tags are dropped) and version comparison accepts only `[0-9A-Za-z-]`
  identifiers — an unparseable stored/env version disables the comparison rather than
  throwing. Comparison is beta-aware because every upstream release is a Pre-release
  (`/releases/latest` never matches; string order ranks `beta.44` above `beta.50`).
- **State:** no secrets — a tag, its release URL, and timestamps.

## Full-platform audit (2026-08-11)

Whole-tree review (manual + subagent) after internet exposure. Findings + disposition:

**Fixed (this session, PRs #19 #22):**
- Symlink containment: config-files (incl. char-dir root), analysis upload/tail — a
  symlinked path component can no longer redirect reads/writes outside the root.
- 1 MiB write cap on config files; `.bak` rotation (newest 5) in config-files + entry-yaml.
- PasswordCipher plaintext via STDIN (spawn), never ARGV (`ps` disclosure); EPIPE-safe.
- SGE (eaccess.play.net:7910) cert PINNED — server uses a self-signed Simutronics cert
  (valid to 3017); `rejectUnauthorized:false` stays, but only the pinned fingerprint is
  accepted, so a MITM cannot substitute a cert. Password additionally masked per-protocol.
- WS origin allow-list (prod + dev origins) — blocks cross-site WS hijacking / DNS rebinding;
  `?token=` auth retained (browsers can't set WS headers). Verified live: evil origin → 4403.
- TOTP setup/reset now emit audit events to `/api/logs`. (Inherent residual: on a FRESH
  install, the first `/totp/setup` (accounts.write) seizes the gate; once configured,
  setup 400s and reset requires the current code.)
- `@hono/node-server` ^1.13 → ^2.1.0 — cleared the only dependency advisory
  (serve-static path traversal; was unreachable — the app never imports serve-static).

**Verified clean:** no secrets in repo (`changeme` placeholder only in gitignored .env.example);
no frontend XSS sinks; all route input zod-validated; all SQL parameterized; exec paths use
fixed templates + argv with strict char validation; pricing scraper fetches only hardcoded URLs.

**Accepted / documented residuals (low):**
- No CSP/HSTS headers on the origin (Cloudflare edge provides TLS; add CSP when a non-CF host is used).
- Auth-failure path (/api/me) is unthrottled — tokens are 128-bit UUIDs; brute force infeasible.
- Token in localStorage (SPA standard; no XSS sinks so no exfil path today).
- KV rate limiter is non-atomic per instance (single-instance deploy — fine).
- WS token rides in the URL query (browser limitation); logs/proxies see it; short-lived WS ticket
  is the future improvement.
