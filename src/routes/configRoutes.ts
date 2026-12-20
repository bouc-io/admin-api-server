import { Router } from "express";
import { listActiveInstructions } from "../controllers/instructionsController";
import { getAssignmentConfig } from "../controllers/llmAssignmentsController";
import {
  getOrganizationConfig,
  getOrganizationBySlug,
} from "../controllers/organizationController";
import { getMcpServersConfig } from "../controllers/mcpServersController";
import { requireRoles } from "../lib/auth";

const router = Router();

// Config routes, reachable from outside like every other route: any valid token,
// results scoped per controller (bouc_* = full access; org_* = own org;
// public_user = public org). None of them returns a secret; those live under
// /v1/config/internal (internalConfigRoutes.ts), mounted ahead of this router.
router.use(requireRoles());

// GET /v1/config/mcp-servers - enabled MCP servers, without their bearer tokens
router.get("/mcp-servers", getMcpServersConfig);

// GET /v1/config/instructions - active global + own-org instructions
router.get("/instructions", listActiveInstructions);

// GET /v1/config/llm-assignment/:useCase - own-org LLM assignment, without the API key
router.get("/llm-assignment/:useCase", getAssignmentConfig);

// GET /v1/config/organizations/:id - org id, name, slug and tier
router.get("/organizations/by-slug/:slug", getOrganizationBySlug);
router.get("/organizations/:id", getOrganizationConfig);

export default router;
