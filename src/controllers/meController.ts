import { Request, Response } from "express";
import { getUserContextFromRequest } from "../lib/auth";

/**
 * GET /v1/admin/me
 *
 * Who the caller is, from their own verified token and nothing else (no database
 * read). Phase 13, step 13.2: the UIs stop decoding the access token, and
 * /oauth2/userinfo gives them roles (`groups`), email and username but neither the
 * display name nor `org_id`. This route supplies those two.
 *
 * Open to ANY valid token, not only admin roles, because all five UIs show the name
 * (chat, agent and memory users hold no admin role); app.ts mounts it ahead of the
 * admin-role guard. Safe for that reason: the answer only repeats claims of the
 * caller's own token. No roles in it on purpose, so the UIs keep one role source.
 */
export const getMe = (req: Request, res: Response) => {
  const ctx = getUserContextFromRequest(req);
  if (!ctx) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Missing or invalid token" },
    });
  }
  res.json({
    user_id: ctx.userId,
    sub: ctx.sub,
    name: ctx.name ?? null,
    email: ctx.email ?? null,
    org_id: ctx.orgId,
  });
};
