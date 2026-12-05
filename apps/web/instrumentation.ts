// Runs once when the server process starts (not during `next build`). Prints the effective
// non-secret config and refuses to start when a required secret is missing; see
// packages/core/src/config/startup.ts. Also starts the H2 monitors: a check that the worker is
// still sending its heartbeat, and (below) the hook that records unhandled server errors.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const {
    reportStartupConfig,
    MONITORING,
    checkWorker,
    startIntegrations,
    bootstrapOwner,
    isCommunity,
    lastHeartbeat,
    pruneStatusSamples,
    recordStatusSample,
    workerSeverity,
    sanitizeMessage,
  } = await import("@opengmb/core");
  reportStartupConfig("web");

  // OBS1: error tracking. Without SENTRY_DSN the SDK is never imported. After the build guard above, so nothing
  // initialises (or fires SENTRY_TEST_EVENT) during `next build`. onRequestError below keeps calling recordError,
  // which forwards to the SDK: Sentry.captureRequestError is not used because it would double-count and send request data.
  try {
    await (await import("./lib/sentry-server")).initWebSentry(process.env);
  } catch (e) {
    console.error("[sentry] start failed", e instanceof Error ? sanitizeMessage(e.message) : e);
  }

  // Self-hosted first start: create the organization and owner from OWNER_EMAIL / OWNER_PASSWORD (the
  // migrations ran before web started). Does nothing once an organization exists.
  if (isCommunity() && process.env.DATABASE_URL) {
    try {
      const { getDb } = await import("./lib/auth");
      await bootstrapOwner(getDb());
    } catch (e) {
      console.error("[bootstrap] failed", e instanceof Error ? sanitizeMessage(e.message) : e);
    }
  }

  // In-app integration keys (Settings > Integrations): load them, say where each key comes from,
  // and reload every minute so a key saved by another process is picked up.
  if (process.env.DATABASE_URL) {
    try {
      const { getDb } = await import("./lib/auth");
      await startIntegrations("web", getDb());
    } catch (e) {
      console.error("[integrations] start failed", e instanceof Error ? sanitizeMessage(e.message) : e);
    }
  }

  // The worker cannot report its own death, so the web server watches the heartbeat. One timer
  // per process (a dev reload runs register again); replicas are safe, the alert is claimed in SQL.
  const g = globalThis as { __syngmbWorkerWatch?: boolean };
  if (g.__syngmbWorkerWatch || !process.env.DATABASE_URL) return;
  g.__syngmbWorkerWatch = true;
  setInterval(async () => {
    try {
      const { getDb } = await import("./lib/auth");
      const db = getDb();
      await checkWorker(db);
      // ST1: the public status history. A process cannot record its own outage, so the web server also
      // records the worker's state from its heartbeat; a stopped worker shows as down, not as a gap.
      // The community edition has no status page, so it records nothing.
      if (!isCommunity()) {
        const worker = workerSeverity(await lastHeartbeat(db), new Date());
        await recordStatusSample(db, { web: 0, database: 0, ...(worker === null ? {} : { worker }) });
        await pruneStatusSamples(db);
      }
    } catch (e) {
      console.error("[monitoring] worker check failed", e instanceof Error ? sanitizeMessage(e.message) : e);
    }
  }, MONITORING.webCheckMs).unref();
}

// Next calls this for every unhandled error while rendering or handling a request.
export async function onRequestError(
  err: unknown,
  request?: { path?: string; method?: string; headers?: Record<string, string | string[] | undefined> },
  context?: { routePath?: string },
) {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { isServerActionProbe } = await import("./lib/bot-probe");
    if (isServerActionProbe(err, request)) return;
    const { recordError, toErrorInfo } = await import("@opengmb/core");
    const { getDb } = await import("./lib/auth");
    // `route` is Next's route definition (/reviews/[id]); FX12 adds the concrete URL with its query string and the method.
    const { routePattern } = await import("./lib/error-route");
    const header = (n: string) => {
      const v = request?.headers?.[n];
      return Array.isArray(v) ? v[0] : v;
    };
    const host = header("x-forwarded-host") ?? header("host");
    const proto = header("x-forwarded-proto") ?? "https";
    const url = request?.path ? (host ? `${proto}://${host}${request.path}` : request.path) : undefined;
    // Who was signed in: a render error never passed through executeAction, so read the session from the request's own cookies.
    // Not awaited: the session and the lookups hit the database, which may be what failed, and Next must not wait for a report.
    const info = toErrorInfo(err);
    const base = { ...info, route: routePattern(context?.routePath), ...(url ? { url } : {}), ...(request?.method ? { method: request.method } : {}) };
    const headers = request?.headers;
    void (async () => {
      let who: { userId?: string; userEmail?: string } = {};
      if (!info.userId && headers) {
        try {
          const { getAuth } = await import("./lib/auth");
          const h = new Headers();
          for (const [k, v] of Object.entries(headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : v);
          const session = await Promise.race([getAuth().api.getSession({ headers: h }), new Promise<null>((r) => setTimeout(() => r(null), 2000).unref?.())]);
          if (session?.user) who = { userId: session.user.id, userEmail: session.user.email };
        } catch {
          // no session, or the lookup failed: the report simply has no user
        }
      }
      await recordError(getDb(), "web", { ...base, ...who });
    })().catch(() => {});
  } catch {
    // Reporting an error must never raise another one.
  }
}
