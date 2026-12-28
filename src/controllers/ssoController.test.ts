import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Request, Response } from "express";

/**
 * Per-org SSO: org scope and tier guards, OIDC/SAML input validation, secret
 * encryption and redaction, Keycloak provisioning (success and failure), the
 * connectivity test, enable/disable, and delete.
 */

const { mockPrisma, fakeReq, recordingRes, USER_CTX } = await vi.hoisted(
  () => import("../test/helpers"),
);

const prisma = vi.hoisted(() =>
  mockPrisma({ organization: ["findUnique", "update"] }),
);
const caller = vi.hoisted(() => ({
  ctx: null as Record<string, unknown> | null,
}));
const audit = vi.hoisted(() => vi.fn());
const kc = vi.hoisted(() => ({
  provisionIdp: vi.fn(),
  testIdpConnectivity: vi.fn(),
  setIdentityProviderEnabled: vi.fn(),
  deleteIdentityProvider: vi.fn(),
}));

vi.mock("../lib/prisma", () => ({ prisma }));
vi.mock("../lib/audit", () => ({ audit }));
vi.mock("../services/keycloakAdminClient", () => ({
  keycloakAdminClient: kc,
}));
vi.mock("../services/encryptionService", () => ({
  encrypt: (s: string) => `enc(${s})`,
  decrypt: (s: string) => s,
}));
vi.mock("../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/auth")>();
  return { ...actual, getUserContextFromRequest: () => caller.ctx };
});

const c = await import("./ssoController");

type Handler = (req: Request, res: Response) => Promise<unknown>;
async function call(handler: Handler, body: unknown = {}, id = "org-1") {
  const r = recordingRes();
  await handler(fakeReq({ params: { id }, body }), r.res);
  return r;
}
const statusOf = (r: ReturnType<typeof recordingRes>) =>
  r.status.mock.calls[0]?.[0];
const bodyOf = (r: ReturnType<typeof recordingRes>) =>
  r.json.mock.calls[0]?.[0];
const savedConfigs = () =>
  prisma.organization.update.mock.calls.map(([a]) => a.data.sso_config);

const ORG = {
  id: "org-1",
  slug: "acme",
  name: "Acme",
  tier: "company",
  sso_config: null as unknown,
};
const OIDC_IN = {
  protocol: "oidc",
  discovery_url: "https://idp/.well-known/openid-configuration",
  client_id: "cid",
  client_secret: "s3cret",
  extra_scopes: "groups",
};
const SAML_IN = {
  protocol: "saml",
  entity_id: "https://idp/entity",
  sso_url: "https://idp/sso",
  certificate: "-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----",
  name_id_format: "persistent",
};
const STORED_OIDC = {
  protocol: "oidc",
  status: "active",
  idp_alias: "org-acme",
  discovery_url: OIDC_IN.discovery_url,
  client_id: "cid",
  client_secret_enc: "enc(old)",
  kc_idp_internal_id: "kc-old",
  updated_at: "t0",
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(kc)) fn.mockReset();
  caller.ctx = { ...USER_CTX };
  prisma.organization.findUnique.mockResolvedValue({ ...ORG });
  prisma.organization.update.mockResolvedValue({});
  kc.provisionIdp.mockResolvedValue("kc-new");
});

const HANDLERS: Array<[string, Handler]> = [
  ["getSsoConfig", c.getSsoConfig],
  ["saveSsoConfig", c.saveSsoConfig],
  ["testSsoConnection", c.testSsoConnection],
  ["enableSso", c.enableSso],
  ["disableSso", c.disableSso],
  ["deleteSsoConfig", c.deleteSsoConfig],
];

describe.each(HANDLERS)("%s guards", (_name, handler) => {
  it("answers 401 without a token", async () => {
    caller.ctx = null;
    expect(statusOf(await call(handler))).toBe(401);
  });

  it("answers 403 to an org admin acting on another org", async () => {
    const r = await call(handler, {}, "org-2");
    expect(statusOf(r)).toBe(403);
    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
  });

  it("lets bouc staff act on any org", async () => {
    caller.ctx = { ...USER_CTX, roles: ["bouc_admin"] };
    prisma.organization.findUnique.mockResolvedValue(null);
    expect(statusOf(await call(handler, {}, "org-2"))).toBe(404);
  });

  it("answers 500 on a database error", async () => {
    prisma.organization.findUnique.mockRejectedValue(new Error("db"));
    const r = await call(handler, OIDC_IN);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r).error.code).toBe("INTERNAL_ERROR");
  });
});

it.each([
  ["saveSsoConfig", c.saveSsoConfig, "sso.save"],
  ["enableSso", c.enableSso, "sso.enable"],
  ["disableSso", c.disableSso, "sso.disable"],
  ["deleteSsoConfig", c.deleteSsoConfig, "sso.delete"],
])("%s audits a cross-org denial", async (_n, handler, action) => {
  await call(handler, {}, "org-2");
  expect(audit.mock.calls[0][1]).toMatchObject({
    action,
    outcome: "denied",
    orgId: "org-2",
  });
});

describe("getSsoConfig", () => {
  it.each([null, {}])("reports not_configured for %o", async (cfg) => {
    prisma.organization.findUnique.mockResolvedValue({ sso_config: cfg });
    expect(bodyOf(await call(c.getSsoConfig))).toEqual({
      protocol: null,
      status: "not_configured",
    });
  });

  it("redacts the OIDC client secret to a flag", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: STORED_OIDC,
    });
    const body = bodyOf(await call(c.getSsoConfig));
    expect(body).not.toHaveProperty("client_secret_enc");
    expect(body).toMatchObject({ client_id: "cid", client_secret_set: true });
  });

  it("returns a SAML config as stored", async () => {
    const saml = { ...SAML_IN, idp_alias: "org-acme", status: "active" };
    prisma.organization.findUnique.mockResolvedValue({ sso_config: saml });
    expect(bodyOf(await call(c.getSsoConfig))).toEqual(saml);
  });
});

describe("saveSsoConfig", () => {
  it("refuses an org below the company tier", async () => {
    prisma.organization.findUnique.mockResolvedValue({ ...ORG, tier: "free" });
    const r = await call(c.saveSsoConfig, OIDC_IN);
    expect(statusOf(r)).toBe(403);
    expect(bodyOf(r).error.code).toBe("SSO_TIER_REQUIRED");
  });

  it.each([
    [{ protocol: "ldap" }, 'protocol must be "oidc" or "saml"'],
    [{}, 'protocol must be "oidc" or "saml"'],
    [{ ...OIDC_IN, discovery_url: "ftp://x" }, "discovery_url"],
    [{ ...OIDC_IN, discovery_url: "not a url" }, "discovery_url"],
    [{ ...OIDC_IN, client_id: "  " }, "client_id is required"],
    [{ ...OIDC_IN, client_secret: " " }, "client_secret is required when"],
    [{ ...OIDC_IN, extra_scopes: "a;b" }, "extra_scopes"],
    [{ ...SAML_IN, entity_id: "urn" }, "entity_id"],
    [{ ...SAML_IN, sso_url: "" }, "sso_url"],
    [{ ...SAML_IN, certificate: "MIIC" }, "PEM format"],
    [{ ...SAML_IN, name_id_format: "x509" }, "name_id_format"],
  ])("rejects %o", async (body, message) => {
    const r = await call(c.saveSsoConfig, body);
    expect(statusOf(r)).toBe(400);
    expect(bodyOf(r).error.message).toContain(message);
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it("creates an OIDC config: encrypts the secret, derives the alias, provisions, activates", async () => {
    const r = await call(c.saveSsoConfig, {
      ...OIDC_IN,
      idp_alias: "org-evil",
    });

    expect(statusOf(r)).toBeUndefined();
    const [pending, active] = savedConfigs();
    expect(pending).toMatchObject({
      protocol: "oidc",
      status: "pending",
      idp_alias: "org-acme",
      client_secret_enc: "enc(s3cret)",
    });
    expect(kc.provisionIdp).toHaveBeenCalledWith(
      { id: "org-1", slug: "acme", name: "Acme" },
      expect.objectContaining({ idp_alias: "org-acme" }),
    );
    expect(active).toMatchObject({
      status: "active",
      kc_idp_internal_id: "kc-new",
      enabled_at: expect.any(String),
    });
    expect(bodyOf(r)).toMatchObject({
      status: "active",
      client_secret_set: true,
    });
    expect(bodyOf(r)).not.toHaveProperty("client_secret_enc");
    expect(audit.mock.calls[0][1]).toMatchObject({
      action: "sso.save",
      outcome: "success",
      details: { created: true, client_secret_changed: true },
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain("s3cret");
  });

  it("keeps the stored secret and Keycloak id when an OIDC update omits the secret", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      ...ORG,
      sso_config: STORED_OIDC,
    });
    await call(c.saveSsoConfig, { ...OIDC_IN, client_secret: undefined });

    expect(savedConfigs()[0]).toMatchObject({
      client_secret_enc: "enc(old)",
      kc_idp_internal_id: "kc-old",
    });
    expect(audit.mock.calls[0][1].details).toMatchObject({
      created: false,
      client_secret_changed: false,
    });
  });

  it("requires a secret when switching an existing SAML config to OIDC", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      ...ORG,
      sso_config: { protocol: "saml", idp_alias: "org-acme" },
    });
    const r = await call(c.saveSsoConfig, {
      ...OIDC_IN,
      client_secret: undefined,
    });
    expect(statusOf(r)).toBe(400);
    expect(bodyOf(r).error.message).toBe("client_secret is required");
  });

  it("saves a SAML config", async () => {
    const r = await call(c.saveSsoConfig, SAML_IN);
    expect(savedConfigs()[0]).toMatchObject({
      protocol: "saml",
      idp_alias: "org-acme",
      entity_id: SAML_IN.entity_id,
      name_id_format: "persistent",
    });
    expect(bodyOf(r)).toMatchObject({ protocol: "saml", status: "active" });
    expect(audit.mock.calls[0][1].details.client_secret_changed).toBe(false);
  });

  it("records a Keycloak failure as status error and answers 422", async () => {
    kc.provisionIdp.mockRejectedValue(new Error("Keycloak said no"));
    const r = await call(c.saveSsoConfig, OIDC_IN);

    expect(statusOf(r)).toBe(422);
    expect(bodyOf(r)).toMatchObject({
      error: {
        code: "KEYCLOAK_PROVISIONING_FAILED",
        message: "Keycloak said no",
      },
      sso: { status: "error", last_test_error: "Keycloak said no" },
    });
    expect(savedConfigs()[1]).toMatchObject({ status: "error" });
    expect(audit.mock.calls[0][1]).toMatchObject({ outcome: "failed" });
  });

  it("uses a default message when the Keycloak error has none", async () => {
    kc.provisionIdp.mockRejectedValue({});
    const r = await call(c.saveSsoConfig, OIDC_IN);
    expect(bodyOf(r).error.message).toBe("Keycloak provisioning failed");
  });
});

describe("testSsoConnection", () => {
  it("refuses an org with no SSO config", async () => {
    prisma.organization.findUnique.mockResolvedValue({ sso_config: null });
    const r = await call(c.testSsoConnection);
    expect(statusOf(r)).toBe(400);
    expect(bodyOf(r).error.code).toBe("NOT_CONFIGURED");
  });

  it.each([
    [{ success: true, message: "ok" }, undefined],
    [{ success: false, message: "unreachable" }, "unreachable"],
  ])("persists the probe result %o", async (result, lastError) => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: STORED_OIDC,
    });
    kc.testIdpConnectivity.mockResolvedValue(result);

    const r = await call(c.testSsoConnection);

    expect(bodyOf(r)).toEqual(result);
    expect(savedConfigs()[0]).toMatchObject({
      last_test_at: expect.any(String),
      last_test_success: result.success,
      last_test_error: lastError,
    });
  });
});

describe.each([
  ["enableSso", c.enableSso, true, "active"],
  ["disableSso", c.disableSso, false, "disabled"],
] as const)("%s", (_name, handler, enabled, status) => {
  it.each([null, { protocol: "oidc" }])(
    "refuses an unconfigured org (%o)",
    async (cfg) => {
      prisma.organization.findUnique.mockResolvedValue({ sso_config: cfg });
      const r = await call(handler);
      expect(statusOf(r)).toBe(400);
      expect(kc.setIdentityProviderEnabled).not.toHaveBeenCalled();
    },
  );

  it("flips the IdP in Keycloak, then records the new status", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: { ...STORED_OIDC, last_test_error: "stale" },
    });
    const r = await call(handler);

    expect(kc.setIdentityProviderEnabled).toHaveBeenCalledWith(
      "org-acme",
      enabled,
    );
    expect(savedConfigs()[0]).toMatchObject({ status });
    expect(bodyOf(r)).toMatchObject({ status });
    expect(audit.mock.calls[0][1]).toMatchObject({ outcome: "success" });
    if (enabled) expect(savedConfigs()[0].last_test_error).toBeUndefined();
  });

  it("answers 500 when Keycloak fails", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: STORED_OIDC,
    });
    kc.setIdentityProviderEnabled.mockRejectedValue(new Error("kc"));
    const r = await call(handler);
    expect(statusOf(r)).toBe(500);
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });
});

describe("deleteSsoConfig", () => {
  it("removes the IdP from Keycloak, clears the config and answers 204", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: STORED_OIDC,
    });
    const r = await call(c.deleteSsoConfig);

    expect(kc.deleteIdentityProvider).toHaveBeenCalledWith("org-acme");
    expect(savedConfigs()[0]).toEqual({});
    expect(statusOf(r)).toBe(204);
    expect(audit.mock.calls[0][1].details).toEqual({ idp_alias: "org-acme" });
  });

  it("clears the config without calling Keycloak when nothing was provisioned", async () => {
    prisma.organization.findUnique.mockResolvedValue({ sso_config: null });
    const r = await call(c.deleteSsoConfig);
    expect(kc.deleteIdentityProvider).not.toHaveBeenCalled();
    expect(statusOf(r)).toBe(204);
    expect(audit.mock.calls[0][1].details).toEqual({ idp_alias: null });
  });

  it("still clears the config when Keycloak reports 404", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: STORED_OIDC,
    });
    kc.deleteIdentityProvider.mockRejectedValue(new Error("HTTP 404"));
    expect(statusOf(await call(c.deleteSsoConfig))).toBe(204);
    expect(prisma.organization.update).toHaveBeenCalled();
  });

  it("keeps the config and answers 500 on another Keycloak failure", async () => {
    prisma.organization.findUnique.mockResolvedValue({
      sso_config: STORED_OIDC,
    });
    kc.deleteIdentityProvider.mockRejectedValue(new Error("HTTP 500"));
    const r = await call(c.deleteSsoConfig);
    expect(statusOf(r)).toBe(500);
    expect(bodyOf(r).error.message).toMatch(/identity provider/);
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });
});
