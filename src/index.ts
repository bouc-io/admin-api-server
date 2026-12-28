// .env first (local development only; the cluster sets real env vars): lib/tracing
// reads process.env when it loads, and the Prisma module reads DATABASE_URL.
import "dotenv/config";
// Initialize OpenTelemetry before express is imported, so auto-instrumentation can
// patch http/express. No-op unless OTEL is configured (see lib/tracing.ts).
import "./lib/tracing";
import app from "./app";
import { createComponentLogger } from "./lib/logger";
import { prisma } from "./lib/prisma";
import { assertEncryptionKeyConfigured } from "./services/encryptionService";
import { assertVerificationConfigured } from "./lib/tokenVerifier";

const log = createComponentLogger("server");
const port = process.env.PORT || 3002;

// Must stay below the pod's terminationGracePeriodSeconds minus its preStop sleep
// (chart defaults 30s and 5s), or the kubelet SIGKILLs before this fires.
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 10_000;

// Fail fast rather than accepting provider API keys and MCP tokens we cannot
// encrypt. Previously a missing key meant they were written in plaintext.
try {
  assertEncryptionKeyConfigured();
} catch (err) {
  log.error(
    { err: (err as Error).message },
    "Refusing to start: encryption is not configured",
  );
  process.exit(1);
}

// Same reasoning for token verification: the only alternatives for an
// unconfigured verifier are rejecting every request or trusting every request.
try {
  assertVerificationConfigured();
} catch (err) {
  log.error(
    { err: (err as Error).message },
    "Refusing to start: token verification is not configured",
  );
  process.exit(1);
}

const server = app.listen(port, () => {
  log.info({ port }, "Admin API server running");
});

let shuttingDown = false;

/**
 * Stop accepting connections, let in-flight requests finish, close the database
 * pool, then exit 0. If that takes longer than SHUTDOWN_TIMEOUT_MS, exit 1 rather
 * than wait for the SIGKILL. node is PID 1 in its container (the Dockerfile execs
 * it), which is what lets SIGTERM reach this handler at all.
 */
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "Shutting down gracefully...");

  const timer = setTimeout(() => {
    log.error(
      { timeout_ms: SHUTDOWN_TIMEOUT_MS },
      "Forced shutdown after timeout",
    );
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref();

  server.close(async () => {
    log.info("HTTP server closed");
    try {
      await prisma.$disconnect();
    } catch (err) {
      log.warn({ err: (err as Error).message }, "Prisma disconnect failed");
    }
    process.exit(0);
  });
  // Keep-alive sockets with no request in flight would otherwise hold close() open.
  server.closeIdleConnections();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
