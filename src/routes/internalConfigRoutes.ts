import { Router } from "express";
import { getAssignmentConfigInternal } from "../controllers/llmAssignmentsController";
import { getMcpServersConfigInternal } from "../controllers/mcpServersController";
import { requireRoles } from "../lib/auth";

/**
 * /v1/config/internal/* : the config answers that carry third-party secrets
 * (provider API keys, MCP bearer tokens), for the backend workloads that use them.
 *
 * The gate is NOT in this file. The edge forwards /v1/config/* to admin-api, so
 * these paths are reachable from outside as far as routing goes; what refuses
 * them is the Istio AuthorizationPolicy on admin-api
 * (infrastructure/istio/<env>/*.authz-admin-api.yaml), which admits only the
 * agent-api, memory-api and memory-distiller service accounts here, by their
 * mTLS identity. A user token alone, wherever it comes from, opens nothing.
 *
 * Mounted in app.ts BEFORE the /v1/config router, whose requireRoles() would
 * otherwise demand a token from the agent's tokenless MCP poll.
 *
 * Deliberately no @openapi blocks: these routes are not part of the public docs.
 */
const router = Router();

// Exact-case prefix check. Istio matches paths case-sensitively but Express
// matches mount paths case-insensitively, so without this a request to
// /v1/config/INTERNAL/... would escape the policy's notPaths (rule 1 admits any
// user token there) and still land on this router. Refuse anything whose raw
// path is not the exact prefix the policy names.
const INTERNAL_PREFIX = "/v1/config/internal/";
router.use((req, res, next) => {
  if (!req.originalUrl.startsWith(INTERNAL_PREFIX)) {
    return res.status(404).json({
      error: { code: "NOT_FOUND", message: "Not found" },
    });
  }
  next();
});

// GET /v1/config/internal/mcp-servers - agent-api only (mesh), no user token:
// the agent polls it at startup and every 60s, outside any request.
router.get("/mcp-servers", getMcpServersConfigInternal);

// GET /v1/config/internal/llm-assignment/:useCase - the three backends (mesh)
// AND a user token, since the org is read from it.
router.get(
  "/llm-assignment/:useCase",
  requireRoles(),
  getAssignmentConfigInternal,
);

export default router;
