import { Request, Response } from "express";
import { prisma } from "../lib/prisma";
import { getUserContextFromRequest } from "../lib/auth";
import { createComponentLogger } from "../lib/logger";
import { audit } from "../lib/audit";
import { keycloakAdminClient } from "../services/keycloakAdminClient";
import { canAccessOrg, canAdoptMemberFromOrg } from "../lib/orgScope";

const log = createComponentLogger("org-member-controller");

/** See the note on forbidden() in organizationController: deny before any lookup. */
const forbidden = (res: Response) =>
  res.status(403).json({
    error: {
      code: "FORBIDDEN",
      message: "Access restricted to your organization",
    },
  });

/**
 * GET /v1/admin/organizations/:orgId/members
 * List all members of an organization
 */
export const listMembers = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const orgId = String(req.params.orgId);
  if (!canAccessOrg(ctx, orgId)) return forbidden(res);

  try {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) {
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "Organization not found" },
      });
    }

    const members = await prisma.organizationMember.findMany({
      where: { org_id: orgId },
      orderBy: { joined_at: "desc" },
    });
    res.json({ members });
  } catch (error) {
    log.error({ err: error, orgId }, "Failed to list members");
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Failed to list members" },
    });
  }
};

/**
 * POST /v1/admin/organizations/:orgId/members
 * Add a member to an organization
 */
export const addMember = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const orgId = String(req.params.orgId);
  if (!canAccessOrg(ctx, orgId)) {
    audit(ctx, {
      action: "organization.member.add",
      outcome: "denied",
      subject: { type: "organization", id: orgId },
      orgId,
      reason: "outside the caller's organization",
    });
    return forbidden(res);
  }

  const { user_id, email, role } = req.body;

  const resolvedUserId = user_id || email;
  if (!resolvedUserId) {
    return res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "user_id or email is required",
      },
    });
  }

  const validRoles = ["owner", "admin", "member"];
  if (role && !validRoles.includes(role)) {
    return res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: `role must be one of: ${validRoles.join(", ")}`,
      },
    });
  }

  try {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) {
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "Organization not found" },
      });
    }

    // Adding a member rewrites their Keycloak org_id below, which relocates the
    // user on their next login. Pulling someone out of an org the caller cannot
    // reach is therefore a cross-tenant move, not an invitation, and is
    // bouc.io staff only. This must run BEFORE setUserOrgAttribute.
    const existingMemberships = await prisma.organizationMember.findMany({
      where: { user_id: resolvedUserId },
      select: { org_id: true },
    });
    const currentOrgIds = existingMemberships
      .map((m) => m.org_id)
      .filter((id) => id !== orgId);
    if (!canAdoptMemberFromOrg(ctx, currentOrgIds)) {
      log.warn(
        { orgId, user_id: resolvedUserId, userId: ctx.userId },
        "Refused cross-organization member move",
      );
      audit(ctx, {
        action: "organization.member.add",
        outcome: "denied",
        subject: { type: "user", id: resolvedUserId },
        orgId,
        reason: "user belongs to another organization",
        details: { current_org_ids: currentOrgIds },
      });
      return forbidden(res);
    }

    const member = await prisma.organizationMember.create({
      data: {
        org_id: orgId,
        user_id: resolvedUserId,
        role: role || "member",
      },
    });
    log.info(
      { orgId, user_id, role: member.role, userId: ctx.userId },
      "Member added",
    );
    audit(ctx, {
      action: "organization.member.add",
      outcome: "success",
      subject: { type: "user", id: resolvedUserId },
      orgId,
      details: { member_id: member.id, role: member.role },
    });

    // Update org_id user attribute in Keycloak so the user's next JWT reflects the new org.
    // This is best-effort — a Keycloak outage should not prevent the DB write from succeeding.
    // Its own audit event: it is the one write that moves a user's identity
    // across organizations, and it happens in another system.
    try {
      const moved = await keycloakAdminClient.setUserOrgAttribute(
        resolvedUserId,
        orgId,
      );
      audit(ctx, {
        action: "keycloak.user.org_id",
        outcome: moved?.updated === false ? "failed" : "success",
        subject: { type: "user", id: resolvedUserId },
        orgId,
        ...(moved?.updated === false && {
          reason: "user not found in the realm",
        }),
        details: {
          previous_org_id: moved?.previousOrgId ?? null,
          new_org_id: orgId,
        },
      });
    } catch (kcErr) {
      log.warn(
        { err: kcErr, user_id: resolvedUserId, orgId },
        "Failed to update org_id in Keycloak — user attribute will not reflect new org until next SSO login or manual update",
      );
      audit(ctx, {
        action: "keycloak.user.org_id",
        outcome: "failed",
        subject: { type: "user", id: resolvedUserId },
        orgId,
        reason: "Keycloak admin API call failed",
        details: { new_org_id: orgId },
      });
    }

    res.status(201).json(member);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "P2002") {
      return res.status(409).json({
        error: {
          code: "CONFLICT",
          message: "User is already a member of this organization",
        },
      });
    }
    log.error({ err: error, orgId }, "Failed to add member");
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Failed to add member" },
    });
  }
};

/**
 * PUT /v1/admin/organizations/:orgId/members/:id
 * Update a member's role
 */
export const updateMember = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const orgId = String(req.params.orgId);
  if (!canAccessOrg(ctx, orgId)) {
    audit(ctx, {
      action: "organization.member.update",
      outcome: "denied",
      subject: { type: "organization", id: orgId },
      orgId,
      reason: "outside the caller's organization",
    });
    return forbidden(res);
  }

  const id = String(req.params.id);
  const { role } = req.body;

  const validRoles = ["owner", "admin", "member"];
  if (!role || !validRoles.includes(role)) {
    return res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: `role must be one of: ${validRoles.join(", ")}`,
      },
    });
  }

  try {
    const existing = await prisma.organizationMember.findFirst({
      where: { id, org_id: orgId },
    });
    if (!existing) {
      return res
        .status(404)
        .json({ error: { code: "NOT_FOUND", message: "Member not found" } });
    }

    const member = await prisma.organizationMember.update({
      where: { id },
      data: { role },
    });
    log.info(
      { orgId, memberId: id, role, userId: ctx.userId },
      "Member updated",
    );
    audit(ctx, {
      action: "organization.member.update",
      outcome: "success",
      subject: { type: "user", id: existing.user_id },
      orgId,
      details: { member_id: id, role: { from: existing.role, to: role } },
    });
    res.json(member);
  } catch (error) {
    log.error({ err: error, orgId, memberId: id }, "Failed to update member");
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Failed to update member" },
    });
  }
};

/**
 * DELETE /v1/admin/organizations/:orgId/members/:id
 * Remove a member from an organization
 */
export const removeMember = async (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }

  const orgId = String(req.params.orgId);
  if (!canAccessOrg(ctx, orgId)) {
    audit(ctx, {
      action: "organization.member.remove",
      outcome: "denied",
      subject: { type: "organization", id: orgId },
      orgId,
      reason: "outside the caller's organization",
    });
    return forbidden(res);
  }

  const id = String(req.params.id);

  try {
    const existing = await prisma.organizationMember.findFirst({
      where: { id, org_id: orgId },
    });
    if (!existing) {
      return res
        .status(404)
        .json({ error: { code: "NOT_FOUND", message: "Member not found" } });
    }

    await prisma.organizationMember.delete({ where: { id } });
    log.info({ orgId, memberId: id, userId: ctx.userId }, "Member removed");
    audit(ctx, {
      action: "organization.member.remove",
      outcome: "success",
      subject: { type: "user", id: existing.user_id },
      orgId,
      details: { member_id: id, role: existing.role },
    });
    res.status(204).send();
  } catch (error) {
    log.error({ err: error, orgId, memberId: id }, "Failed to remove member");
    res.status(500).json({
      error: { code: "INTERNAL_ERROR", message: "Failed to remove member" },
    });
  }
};
