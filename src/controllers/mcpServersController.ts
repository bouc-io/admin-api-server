import { Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { getUserContextFromRequest, isBoucRole } from "../lib/auth";
import { createComponentLogger } from "../lib/logger";
import { audit, changedFields } from "../lib/audit";
import { encrypt, decrypt } from "../services/encryptionService";

const log = createComponentLogger("mcp-servers-controller");

/**
 * Public (admin-UI) shape. Returns the decrypted bearer token so the edit form
 * can pre-fill it (same trade-off as sanitizeProvider's api_key); `auth_token_set`
 * signals whether one is stored.
 */
function sanitizeServer(s: {
  id: string;
  org_id: string | null;
  name: string;
  url: string;
  transport: string;
  auth_token_enc: string | null;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
}) {
  const { auth_token_enc, ...rest } = s;
  let auth_token: string | null = null;
  if (auth_token_enc) {
    try {
      auth_token = decrypt(auth_token_enc);
    } catch {
      auth_token = null;
    }
  }
  return { ...rest, auth_token_set: auth_token_enc !== null, auth_token };
}

/**
 * Org scope of the admin CRUD (Phase 9, step 9.4).
 *
 * MCP servers stay bouc.io-staff-managed (the routes admit bouc_* only): a
 * server's URL is dialled by agent-api from inside the mesh, so letting a
 * customer admin choose it would hand them an in-cluster request primitive.
 * What changes is WHICH runs see a server: `org_id` null means every org,
 * non-null means that org only.
 *
 * The admin UI always sends `X-Active-Org` for staff, so in an org view a staff
 * member sees and manages that org's servers AND the platform-wide ones (which
 * would otherwise vanish from the UI), never another org's. With no active org
 * (API callers), everything.
 */
type ScopeCtx = {
  roles: string[];
  orgId: string | null;
  activeOrgId: string | null;
};

function canTouchServerOrg(ctx: ScopeCtx, serverOrgId: string | null): boolean {
  if (!isBoucRole(ctx.roles)) return false;
  if (!ctx.activeOrgId) return true;
  return serverOrgId === null || serverOrgId === ctx.activeOrgId;
}

function adminListFilter(ctx: ScopeCtx | null) {
  if (!ctx?.activeOrgId) return {};
  return { OR: [{ org_id: ctx.activeOrgId }, { org_id: null }] };
}

const forbiddenOrg = (res: Response) =>
  res.status(403).json({
    error: {
      code: "FORBIDDEN",
      message: "That MCP server belongs to another organization",
    },
  });

/** GET /v1/admin/mcp-servers — servers in the caller's view (see adminListFilter). */
export const listMcpServers = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  try {
    const servers = await prisma.mcpServer.findMany({
      where: adminListFilter(ctx),
      orderBy: { created_at: "asc" },
    });
    res.json({ servers: servers.map(sanitizeServer) });
  } catch (error) {
    log.error({ err: error }, "Failed to list MCP servers");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Failed to list MCP servers",
      },
    });
  }
};

/** POST /v1/admin/mcp-servers — register a new MCP server. */
export const createMcpServer = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const { name, url, transport, auth_token, enabled } = req.body;
  // `org_id` in the body: a string scopes the server to that org, null makes it
  // platform-wide; absent means "the org I am looking at" (or platform-wide).
  const orgIdForCreate: string | null =
    req.body.org_id !== undefined ? req.body.org_id : (ctx.activeOrgId ?? null);
  if (!name || !url) {
    return res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "name and url are required",
      },
    });
  }

  if (!canTouchServerOrg(ctx, orgIdForCreate)) {
    audit(ctx, {
      action: "mcp_server.create",
      outcome: "denied",
      subject: { type: "mcp_server", name },
      orgId: orgIdForCreate,
      reason: "outside the caller's active organization",
    });
    return forbiddenOrg(res);
  }

  try {
    const record = await prisma.mcpServer.create({
      data: {
        org_id: orgIdForCreate,
        name,
        url,
        transport: transport ?? "http",
        auth_token_enc: auth_token?.trim() ? encrypt(auth_token.trim()) : null,
        enabled: typeof enabled === "boolean" ? enabled : true,
        created_by: ctx.userId,
      },
    });
    log.info(
      { id: record.id, orgId: record.org_id, userId: ctx.userId },
      "MCP server created",
    );
    audit(ctx, {
      action: "mcp_server.create",
      outcome: "success",
      subject: { type: "mcp_server", id: record.id, name },
      orgId: record.org_id,
      details: {
        url,
        platform_wide: record.org_id === null,
        auth_token_set: Boolean(auth_token?.trim()),
      },
    });
    res.status(201).json(sanitizeServer(record));
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        error: {
          code: "CONFLICT",
          message: "An MCP server with that name already exists",
        },
      });
    }
    if (isUnknownOrg(error)) return unknownOrg(res);
    log.error({ err: error }, "Failed to create MCP server");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Failed to create MCP server",
      },
    });
  }
};

/** PUT /v1/admin/mcp-servers/:id — update an MCP server. */
export const updateMcpServer = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const id = String(req.params.id);
  const { name, url, transport, auth_token, enabled } = req.body;

  try {
    const existing = await prisma.mcpServer.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "MCP server not found" },
      });
    }
    const orgIdChange: string | null | undefined = req.body.org_id;
    if (
      !canTouchServerOrg(ctx, existing.org_id) ||
      (orgIdChange !== undefined && !canTouchServerOrg(ctx, orgIdChange))
    ) {
      audit(ctx, {
        action: "mcp_server.update",
        outcome: "denied",
        subject: { type: "mcp_server", id, name: existing.name },
        orgId: existing.org_id,
        reason: "outside the caller's active organization",
        ...(orgIdChange !== undefined && {
          details: { requested_org_id: orgIdChange },
        }),
      });
      return forbiddenOrg(res);
    }

    const record = await prisma.mcpServer.update({
      where: { id },
      data: {
        ...(orgIdChange !== undefined && { org_id: orgIdChange }),
        ...(name !== undefined && { name }),
        ...(url !== undefined && { url }),
        ...(transport !== undefined && { transport }),
        // Only overwrite the token when a non-empty value is provided;
        // an empty string means "keep existing token" (field left blank).
        ...(auth_token !== undefined &&
          auth_token.trim() !== "" && {
            auth_token_enc: encrypt(auth_token.trim()),
          }),
        ...(typeof enabled === "boolean" && { enabled }),
      },
    });
    log.info(
      { id, orgId: record.org_id, userId: ctx.userId },
      "MCP server updated",
    );
    audit(ctx, {
      action: "mcp_server.update",
      outcome: "success",
      subject: { type: "mcp_server", id, name: record.name },
      orgId: record.org_id,
      details: {
        // auth_token is named, never valued; an empty string keeps the old one.
        changed: changedFields(req.body, [
          "name",
          "url",
          "transport",
          "auth_token",
          "enabled",
          "org_id",
        ]).filter(
          (k) => k !== "auth_token" || String(auth_token).trim() !== "",
        ),
        ...(orgIdChange !== undefined &&
          orgIdChange !== existing.org_id && {
            org_id: { from: existing.org_id, to: orgIdChange },
          }),
        ...(url !== undefined &&
          url !== existing.url && { url: { from: existing.url, to: url } }),
      },
    });
    res.json(sanitizeServer(record));
  } catch (error) {
    if (isUniqueViolation(error)) {
      return res.status(409).json({
        error: {
          code: "CONFLICT",
          message: "An MCP server with that name already exists",
        },
      });
    }
    if (isUnknownOrg(error)) return unknownOrg(res);
    log.error({ err: error, id }, "Failed to update MCP server");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Failed to update MCP server",
      },
    });
  }
};

/** DELETE /v1/admin/mcp-servers/:id — remove an MCP server. */
export const deleteMcpServer = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const id = String(req.params.id);
  try {
    const existing = await prisma.mcpServer.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "MCP server not found" },
      });
    }
    if (!canTouchServerOrg(ctx, existing.org_id)) {
      audit(ctx, {
        action: "mcp_server.delete",
        outcome: "denied",
        subject: { type: "mcp_server", id, name: existing.name },
        orgId: existing.org_id,
        reason: "outside the caller's active organization",
      });
      return forbiddenOrg(res);
    }
    await prisma.mcpServer.delete({ where: { id } });
    log.info({ id, userId: ctx.userId }, "MCP server deleted");
    audit(ctx, {
      action: "mcp_server.delete",
      outcome: "success",
      subject: { type: "mcp_server", id, name: existing.name },
      orgId: existing.org_id,
    });
    res.status(204).send();
  } catch (error) {
    log.error({ err: error, id }, "Failed to delete MCP server");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Failed to delete MCP server",
      },
    });
  }
};

/**
 * Enabled servers, shared by the external and the internal route. Only the
 * internal one decrypts the bearer token into the answer. Both carry `org_id`.
 *
 * - external: the caller's org from the VERIFIED token (`orgId`, never
 *   `X-Active-Org`, as for /llm-assignment), plus the platform-wide servers.
 *   A caller with no org sees the platform-wide servers only.
 * - internal: every enabled server of every org. agent-api connects to all of
 *   them once and offers each run only its own org's tools plus the
 *   platform-wide ones (the run's org comes from its Run row, written from the
 *   verified token at enqueue).
 */
const mcpServersConfigHandler =
  (includeSecrets: boolean) => async (req: Request, res: Response) => {
    try {
      let where: Record<string, unknown> = { enabled: true };
      if (!includeSecrets) {
        const orgId = getUserContextFromRequest(req)?.orgId ?? null;
        where = {
          enabled: true,
          OR: orgId
            ? [{ org_id: null }, { org_id: orgId }]
            : [{ org_id: null }],
        };
      }
      const servers = await prisma.mcpServer.findMany({ where });
      const result = servers.map((s) => {
        const base = {
          id: s.id,
          org_id: s.org_id,
          name: s.name,
          url: s.url,
          transport: s.transport,
        };
        if (!includeSecrets) {
          return { ...base, auth_token_set: s.auth_token_enc !== null };
        }
        let auth_token: string | null = null;
        if (s.auth_token_enc) {
          try {
            auth_token = decrypt(s.auth_token_enc);
          } catch (err) {
            log.warn({ err, id: s.id }, "Failed to decrypt MCP auth token");
          }
        }
        return { ...base, auth_token };
      });
      res.json({ servers: result });
    } catch (error) {
      log.error({ err: error }, "Failed to fetch MCP server config");
      res.status(500).json({
        error: {
          code: "INTERNAL_ERROR",
          message: "Failed to fetch MCP server config",
        },
      });
    }
  };

/**
 * GET /v1/config/mcp-servers
 * The caller's org's enabled servers plus the platform-wide ones, for any valid
 * token, WITHOUT their bearer tokens (`auth_token_set` says whether one is stored).
 */
export const getMcpServersConfig = mcpServersConfigHandler(false);

/**
 * GET /v1/config/internal/mcp-servers
 * Every enabled server of every org, WITH the decrypted bearer tokens and each
 * server's `org_id`, for agent-api-server, which polls it at startup and every
 * 60s without a user token. No app-level auth: the Istio policy on admin-api
 * admits agent-api's workload identity only.
 */
export const getMcpServersConfigInternal = mcpServersConfigHandler(true);

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2002"
  );
}

/** P2003: the org_id names no organization (foreign key). */
function isUnknownOrg(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: string }).code === "P2003"
  );
}

const unknownOrg = (res: Response) =>
  res.status(400).json({
    error: { code: "VALIDATION_ERROR", message: "Unknown organization" },
  });
