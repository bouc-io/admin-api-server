import { Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { getUserContextFromRequest, isBoucRole } from "../lib/auth";
import { createComponentLogger } from "../lib/logger";
import { audit } from "../lib/audit";
import { decrypt } from "../services/encryptionService";

const log = createComponentLogger("llm-assignments-controller");

const VALID_USE_CASES = [
  "chatbot",
  "agent_plan",
  "agent_execution",
  "memory_distiller",
  "memory_embedding",
] as const;
type UseCase = (typeof VALID_USE_CASES)[number];

/**
 * GET /v1/admin/llm-assignments
 * bouc_* staff see all assignments (all orgs).
 * org_admin_enterprise sees only their own org's assignments.
 */
export const listAssignments = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  try {
    let where: Record<string, unknown> = {};
    if (ctx) {
      if (isBoucRole(ctx.roles)) {
        if (ctx.activeOrgId) where = { org_id: ctx.activeOrgId };
        // else: no filter → global view (all assignments)
      } else {
        where = { org_id: ctx.orgId }; // org_admin_enterprise: own org only
      }
    }

    const assignments = await prisma.llmAssignment.findMany({
      where,
      include: {
        provider: {
          select: {
            id: true,
            name: true,
            provider: true,
            api_endpoint: true,
            models: true,
          },
        },
      },
      orderBy: [{ org_id: "asc" }, { use_case: "asc" }],
    });
    res.json({ assignments });
  } catch (error) {
    log.error({ err: error }, "Failed to list assignments");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Failed to list assignments",
      },
    });
  }
};

/**
 * PUT /v1/admin/llm-assignments/:useCase
 * Update (or create) the assignment for a specific use case and org.
 *
 * bouc_* can pass an explicit org_id in the body; otherwise defaults to activeOrgId.
 * org_admin_enterprise is always pinned to their JWT orgId.
 *
 * NOTE: Prisma upsert({ where: { use_case } }) no longer works after removing @unique
 * from use_case. We use findFirst + update/create instead.
 */
export const updateAssignment = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const useCase = String(req.params.useCase);
  if (!VALID_USE_CASES.includes(useCase as UseCase)) {
    return res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: `useCase must be one of: ${VALID_USE_CASES.join(", ")}`,
      },
    });
  }

  const { providerId, model, enableReasoning, org_id: bodyOrgId } = req.body;

  // Resolve which org this assignment belongs to.
  // bouc_* may pass an explicit org_id in the body; falls back to activeOrgId.
  // org_admin_enterprise is always pinned to their JWT orgId.
  const orgIdForWrite: string | null = isBoucRole(ctx.roles)
    ? (bodyOrgId ?? ctx.activeOrgId ?? null)
    : ctx.orgId;

  // Only bouc_* staff may write the platform-wide (org_id null) assignment. A
  // non-staff caller whose token carries no org would otherwise land there.
  if (orgIdForWrite === null && !isBoucRole(ctx.roles)) {
    audit(ctx, {
      action: "llm_assignment.update",
      outcome: "denied",
      subject: { type: "llm_assignment", use_case: useCase },
      orgId: null,
      reason: "no organization on the caller's token",
    });
    return res.status(403).json({
      error: {
        code: "FORBIDDEN",
        message: "Your token carries no organization",
      },
    });
  }

  try {
    // Validate provider exists if provided, and that it may serve this org: a
    // platform-wide provider (org_id null) or one of the assignment's own org.
    // Otherwise an org could point its assignment at another org's provider and
    // spend that org's API key.
    if (providerId) {
      const provider = await prisma.llmProvider.findUnique({
        where: { id: providerId },
      });
      if (!provider) {
        return res.status(400).json({
          error: { code: "VALIDATION_ERROR", message: "Provider not found" },
        });
      }
      if (provider.org_id !== null && provider.org_id !== orgIdForWrite) {
        audit(ctx, {
          action: "llm_assignment.update",
          outcome: "denied",
          subject: { type: "llm_assignment", use_case: useCase },
          orgId: orgIdForWrite,
          reason: "provider belongs to another organization",
          details: { provider_id: providerId },
        });
        return res.status(403).json({
          error: {
            code: "FORBIDDEN",
            message: "That provider belongs to another organization",
          },
        });
      }
    }

    const data = {
      provider_id: providerId !== undefined ? providerId || null : null,
      model: model !== undefined ? model || null : null,
      enable_reasoning:
        typeof enableReasoning === "boolean" ? enableReasoning : false,
    };

    // findFirst + update/create pattern (required because uniqueness on
    // use_case+org_id is enforced by partial DB indexes, not Prisma @@unique)
    const existing = await prisma.llmAssignment.findFirst({
      where: { use_case: useCase, org_id: orgIdForWrite },
    });

    let assignment;
    if (existing) {
      assignment = await prisma.llmAssignment.update({
        where: { id: existing.id },
        data: {
          ...(providerId !== undefined && { provider_id: providerId || null }),
          ...(model !== undefined && { model: model || null }),
          ...(typeof enableReasoning === "boolean" && {
            enable_reasoning: enableReasoning,
          }),
        },
        include: {
          provider: {
            select: {
              id: true,
              name: true,
              provider: true,
              api_endpoint: true,
              models: true,
            },
          },
        },
      });
    } else {
      assignment = await prisma.llmAssignment.create({
        data: { use_case: useCase, org_id: orgIdForWrite, ...data },
        include: {
          provider: {
            select: {
              id: true,
              name: true,
              provider: true,
              api_endpoint: true,
              models: true,
            },
          },
        },
      });
    }

    log.info(
      { useCase, orgId: orgIdForWrite, userId: ctx.userId },
      "Assignment updated",
    );
    audit(ctx, {
      action: "llm_assignment.update",
      outcome: "success",
      subject: { type: "llm_assignment", id: assignment.id, use_case: useCase },
      orgId: orgIdForWrite,
      details: {
        created: !existing,
        provider_id: {
          from: existing?.provider_id ?? null,
          to: assignment.provider_id ?? null,
        },
        model: { from: existing?.model ?? null, to: assignment.model ?? null },
      },
    });
    res.json(assignment);
  } catch (error) {
    log.error({ err: error, useCase }, "Failed to update assignment");
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Failed to update assignment",
      },
    });
  }
};

/**
 * Resolution chain shared by the external and the internal assignment route, so
 * the two can never resolve differently (uses the JWT orgId, NOT the admin
 * X-Active-Org override):
 *   1. Org-specific assignment for ctx.orgId  → wins if present
 *   2. Global assignment (org_id IS NULL)     → fallback
 *   3. 404                                    → caller falls back to env-var Ollama
 *
 * `includeSecrets` decides whether the provider API key is decrypted into the
 * answer. Only the internal route sets it: the key is an org credential that the
 * backends need to call the provider, not something a user token should obtain.
 */
const assignmentConfigHandler =
  (includeSecrets: boolean) => async (req: Request, res: Response) => {
    const useCase = String(req.params.useCase);
    const ctx = getUserContextFromRequest(req);
    const orgId = ctx?.orgId ?? null;

    try {
      let assignment = null;

      // Step 1: try org-specific assignment
      if (orgId) {
        assignment = await prisma.llmAssignment.findFirst({
          where: { use_case: useCase, org_id: orgId },
          include: { provider: true },
        });
      }

      // Step 2: fall back to global assignment
      if (!assignment) {
        assignment = await prisma.llmAssignment.findFirst({
          where: { use_case: useCase, org_id: null },
          include: { provider: true },
        });
      }

      if (!assignment) {
        return res.status(404).json({
          error: {
            code: "NOT_FOUND",
            message: "No assignment found for this use case",
          },
        });
      }

      const provider = assignment.provider;
      let secret: { api_key: string | null } | { api_key_set: boolean } = {
        api_key_set: Boolean(provider?.api_key_enc),
      };
      if (includeSecrets) {
        let apiKey: string | null = null;
        if (provider?.api_key_enc) {
          try {
            apiKey = decrypt(provider.api_key_enc);
          } catch (err) {
            log.warn(
              { err, useCase },
              "Failed to decrypt API key for assignment config",
            );
          }
        }
        secret = { api_key: apiKey };
      }

      res.json({
        use_case: assignment.use_case,
        org_id: assignment.org_id,
        model: assignment.model,
        enable_reasoning: assignment.enable_reasoning,
        provider: provider
          ? {
              id: provider.id,
              name: provider.name,
              provider: provider.provider,
              api_endpoint: provider.api_endpoint,
              ...secret,
            }
          : null,
      });
    } catch (error) {
      log.error({ err: error, useCase }, "Failed to fetch assignment config");
      res.status(500).json({
        error: {
          code: "INTERNAL_ERROR",
          message: "Failed to fetch assignment config",
        },
      });
    }
  };

/**
 * GET /v1/config/llm-assignment/:useCase
 * The caller's assignment for a use case, any valid token, scoped to the caller's
 * org. Never carries the provider API key: `provider.api_key_set` says whether
 * one is stored.
 */
export const getAssignmentConfig = assignmentConfigHandler(false);

/**
 * GET /v1/config/internal/llm-assignment/:useCase
 * Same answer WITH the decrypted provider API key, for agent-api, memory-api and
 * memory-distiller only. The app requires a user token (the org comes from it);
 * the Istio policy on admin-api additionally requires one of those three
 * workload identities, which is the gate that keeps the key away from users.
 */
export const getAssignmentConfigInternal = assignmentConfigHandler(true);
