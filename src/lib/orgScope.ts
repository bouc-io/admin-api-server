import { isBoucRole } from "./auth";

/**
 * Organization access scoping.
 *
 * The organization and member controllers used to act on whatever `:id` the URL
 * named, so an org_admin of one org could read, rename, add members to and
 * delete any other org. These helpers are the single place that decides who may
 * touch which org.
 *
 * Semantics deliberately mirror canMutateProvider() in llmProvidersController:
 * bouc_* staff browsing globally see everything, bouc_* staff who have selected
 * an active org are pinned to it, and everyone else is pinned to their own org.
 *
 * Kept free of express and prisma imports so it can be unit-tested exhaustively
 * without a database.
 */
export interface OrgScopeContext {
  roles: string[];
  orgId: string | null;
  activeOrgId: string | null;
}

/**
 * Whether the caller may read or write the given organization.
 *
 * bouc_* with no active org selected  → global staff view → any org.
 * bouc_* with an active org selected  → that org only.
 * anyone else                         → their own org only, and never when the
 *                                       token carries no org at all.
 */
export const canAccessOrg = (ctx: OrgScopeContext, orgId: string): boolean => {
  if (isBoucRole(ctx.roles)) {
    if (!ctx.activeOrgId) return true;
    return orgId === ctx.activeOrgId;
  }
  return ctx.orgId !== null && orgId === ctx.orgId;
};

/**
 * Whether the caller may create or delete organizations at all. Lifecycle is
 * bouc.io staff only: an org admin administers its own org but does not get to
 * bring orgs into existence or destroy them.
 */
export const canManageOrgLifecycle = (ctx: OrgScopeContext): boolean =>
  isBoucRole(ctx.roles);

/**
 * Prisma `where` clause for listing organizations. Global staff get no filter;
 * everyone else is narrowed to the one org they can see. A caller with no org
 * resolves to `{ id: null }`, which matches nothing — the correct answer for a
 * token that belongs to no organization.
 *
 * `scope: "all"` is the org switcher's directory: staff need the full list to
 * pick an org, and activeOrgId falls back to their JWT org, so without it they
 * would only ever see one. It lists orgs and grants nothing, since canAccessOrg
 * stays pinned to the active org. Non-staff callers cannot widen their view.
 */
export const orgListFilter = (
  ctx: OrgScopeContext,
  scope?: unknown,
): Record<string, unknown> => {
  if (isBoucRole(ctx.roles) && (scope === "all" || !ctx.activeOrgId)) return {};
  const scoped = isBoucRole(ctx.roles) ? ctx.activeOrgId : ctx.orgId;
  return { id: scoped };
};

/**
 * Whether the caller may attach a user who already belongs to a different
 * organization. Moving someone between two customer orgs is a bouc.io staff
 * action: it rewrites their Keycloak org_id and therefore relocates them on
 * their next login. An org admin may still add a user who belongs nowhere yet.
 */
export const canAdoptMemberFromOrg = (
  ctx: OrgScopeContext,
  currentOrgIds: string[],
): boolean => {
  const foreign = currentOrgIds.filter((id) => !canAccessOrg(ctx, id));
  return foreign.length === 0 || isBoucRole(ctx.roles);
};
