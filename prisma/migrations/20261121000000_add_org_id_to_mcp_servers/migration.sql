-- Migration: org-scoped MCP servers (identity plan, Phase 9 step 9.4)
--
-- org_id NULL  = platform-wide: the server's tools are offered to every org's runs.
-- org_id set   = that org's runs only.
--
-- No data change on purpose: every existing row stays NULL, so the servers that
-- every run sees today are still seen by every run after the deploy. Scoping a
-- server to an org is an explicit edit in the admin UI.
ALTER TABLE "mcp_servers" ADD COLUMN IF NOT EXISTS "org_id" TEXT;

ALTER TABLE "mcp_servers"
  DROP CONSTRAINT IF EXISTS "mcp_servers_org_id_fkey";

ALTER TABLE "mcp_servers"
  ADD CONSTRAINT "mcp_servers_org_id_fkey"
  FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "mcp_servers_org_id_idx" ON "mcp_servers"("org_id");
