import { Router, Request, Response } from "express";
import { requireRoles } from "../lib/auth";

const router = Router();

/* eslint-disable @typescript-eslint/no-require-imports */
const pkg = require("../../package.json") as { version: string; name: string };
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * @openapi
 * /v1/admin/health:
 *   get:
 *     summary: The API answers, for the admin UI's connection indicator
 *     description: >-
 *       Any valid token, no admin role needed. No database read. Returns the
 *       service name and version. The root /health routes stay for the k8s probes.
 *     tags: [Health]
 *     responses:
 *       '200': { description: "status, name and version" }
 *       '401': { description: Missing or invalid token }
 */
router.get("/", requireRoles(), (_req: Request, res: Response) => {
  res.status(200).json({ status: "ok", name: pkg.name, version: pkg.version });
});

export default router;
