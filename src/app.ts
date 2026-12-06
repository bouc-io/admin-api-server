import express from "express";
import cors from "cors";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { openApiSpec } from "./lib/swagger";
import { register as metricsRegister } from "./lib/promMetrics";
import healthRoutes from "./routes/healthRoutes";
import instructionsRoutes from "./routes/instructionsRoutes";
import llmProvidersRoutes from "./routes/llmProvidersRoutes";
import llmAssignmentsRoutes from "./routes/llmAssignmentsRoutes";
import organizationRoutes from "./routes/organizationRoutes";
import meRoutes from "./routes/meRoutes";
import systemRoutes from "./routes/systemRoutes";
import mcpServersRoutes from "./routes/mcpServersRoutes";
import configRoutes from "./routes/configRoutes";
import internalConfigRoutes from "./routes/internalConfigRoutes";
import { requestLogger } from "./middleware/requestLogger";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { authenticate, requireRoles } from "./lib/auth";
import { ADMIN_PORTAL_ROLES } from "./lib/roles";

const app = express();

app.use(helmet());
app.use(cors());
app.use(express.json());

// Interactive API docs. Served in every environment: exposure is gated at the edge
// (Istio + oauth2-proxy), not by NODE_ENV, and neither path is routed externally.
// /openapi.json is read in-mesh by apidocs-api-server, which aggregates every
// service's spec at api.<domain>/v1/api-docs. Mounted before the /v1/admin role
// guard so the aggregator needs no token.
app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.get("/openapi.json", (_req, res) => res.json(openApiSpec));

// Prometheus metrics (scraped via the chart's prometheus.io/scrape annotation). Mounted
// before the request logger so every scrape doesn't produce a log line.
app.get("/metrics", async (_req, res) => {
  res.set("Content-Type", metricsRegister.contentType);
  res.end(await metricsRegister.metrics());
});

// Request / response logging (debug: full payload, info: canonical summary line)
app.use(requestLogger);

// Health routes (before other routes for k8s probes)
app.use("/health", healthRoutes);

// Verify the bearer token once, here, and attach the verified context to the
// request. Mounted after /health, /metrics, /openapi.json and /api-docs so those
// stay reachable without a token, and before every /v1 route so no route can read
// identity that was not verified. A request with no token still passes through:
// the route's own guard answers 401. The one route meant to be called without a
// token is /v1/config/internal/mcp-servers, gated by the Istio policy instead.
// A token that does not verify is rejected here with 401.
app.use(authenticate);

// The caller's own identity, for every UI (Phase 13, step 13.2). Mounted AHEAD of
// the admin-role guard below on purpose: chat, agent and memory users hold no admin
// role, and the answer only repeats claims of the caller's own verified token.
app.use("/v1/admin/me", meRoutes);

// Belt-and-suspenders: block any role without Admin Portal access before any /v1/admin route.
// Individual route files add finer-grained guards per-route group.
app.use("/v1/admin", requireRoles(...ADMIN_PORTAL_ROLES));

// Admin routes (JWT auth enforced by global guard above + per-route guards)
app.use("/v1/admin/instructions", instructionsRoutes);
app.use("/v1/admin/llm-providers", llmProvidersRoutes);
app.use("/v1/admin/llm-assignments", llmAssignmentsRoutes);
app.use("/v1/admin/organizations", organizationRoutes);
app.use("/v1/admin/system", systemRoutes);
app.use("/v1/admin/mcp-servers", mcpServersRoutes);

// Secret-bearing config for the backend workloads, gated by the Istio policy on
// admin-api (workload identity). Mounted BEFORE /v1/config so that router's
// requireRoles() does not run for the agent's tokenless MCP poll.
app.use("/v1/config/internal", internalConfigRoutes);

// Config routes: any valid token, scoped per controller, no secrets.
app.use("/v1/config", configRoutes);

// 404 + global error handler (must be last)
app.use(notFoundHandler);
app.use(errorHandler);

export default app;
