import { Router } from "express";
import { getMe } from "../controllers/meController";
import { requireRoles } from "../lib/auth";

const router = Router();

/**
 * @openapi
 * /v1/admin/me:
 *   get:
 *     summary: The caller's own identity, from their verified token
 *     description: >-
 *       Any valid token, no admin role needed. Returns user_id, sub, name, email and
 *       org_id from the caller's own token; no database read, no roles.
 *     tags: [Identity]
 *     responses:
 *       '200': { description: The caller's identity }
 *       '401': { description: Missing or invalid token }
 */
router.get("/", requireRoles(), getMe);

export default router;
