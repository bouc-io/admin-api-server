import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { OidcSsoConfig, SamlSsoConfig } from "../types/sso";

/**
 * Keycloak Admin REST client: the admin token cache, IdP create/update/delete,
 * mapper reconciliation, the user org_id write, the connectivity probe, and the
 * full provisioning flow (including an oidc <-> saml protocol switch).
 */

const http = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
}));
vi.mock("axios", () => ({ default: http }));
vi.mock("./encryptionService", () => ({
  decrypt: (s: string) => `plain(${s})`,
}));

const ENV = {
  KEYCLOAK_ADMIN_URL: "https://kc",
  KEYCLOAK_REALM: "users",
  KEYCLOAK_ADMIN_USER: "admin",
  KEYCLOAK_ADMIN_PASSWORD: "pw",
};
/** Set per test; cleared after each one like ENV. */
const OPTIONAL_ENV = [
  "KEYCLOAK_ADMIN_GRANT_TYPE",
  "KEYCLOAK_ADMIN_CLIENT_ID",
  "KEYCLOAK_ADMIN_CLIENT_SECRET",
];
const REALM = "https://kc/admin/realms/users";
const IDP = `${REALM}/identity-provider/instances`;

/** A fresh module per test: the admin token cache is module state. */
async function load() {
  vi.resetModules();
  return (await import("./keycloakAdminClient")).keycloakAdminClient;
}

const httpError = (status: number, data: Record<string, unknown> = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });

const OIDC: OidcSsoConfig = {
  protocol: "oidc",
  status: "pending",
  idp_alias: "org-acme",
  discovery_url: "https://idp/.well-known/openid-configuration",
  client_id: "cid",
  client_secret_enc: "enc",
  extra_scopes: "groups  offline_access",
  email_domain: "acme.com",
  role_mappings: [
    { claim: "groups", claim_value: "admins", keycloak_role: "org_admin" },
  ],
  updated_at: "t",
};
const SAML: SamlSsoConfig = {
  protocol: "saml",
  status: "pending",
  idp_alias: "org-acme",
  entity_id: "urn:idp",
  sso_url: "https://idp/sso",
  certificate: "-----BEGIN CERTIFICATE-----\nAB CD\n-----END CERTIFICATE-----",
  updated_at: "t",
};
const ORG = { id: "org-1", slug: "acme", name: "Acme" };

beforeEach(() => {
  for (const fn of Object.values(http)) fn.mockReset();
  Object.assign(process.env, ENV);
  delete process.env.KEYCLOAK_REALM;
  http.post.mockImplementation(async (url: string) =>
    url.endsWith("/token")
      ? { data: { access_token: "adm-tok", expires_in: 300 } }
      : { data: {} },
  );
});
afterEach(() => {
  vi.useRealTimers();
  for (const k of [...Object.keys(ENV), ...OPTIONAL_ENV]) delete process.env[k];
});

const tokenCalls = () =>
  http.post.mock.calls.filter(([url]) => String(url).endsWith("/token"));

describe("getAdminToken", () => {
  it.each([
    ["KEYCLOAK_ADMIN_URL"],
    ["KEYCLOAK_ADMIN_USER"],
    ["KEYCLOAK_ADMIN_PASSWORD"],
  ])("refuses to run without %s", async (name) => {
    delete process.env[name];
    const kc = await load();
    await expect(kc.getAdminToken()).rejects.toThrow(
      `${name} is not configured`,
    );
  });

  it("logs in to the master realm with a password grant, then caches the token", async () => {
    const kc = await load();
    expect(await kc.getAdminToken()).toBe("adm-tok");
    expect(await kc.getAdminToken()).toBe("adm-tok");

    expect(tokenCalls()).toHaveLength(1);
    const [url, body, config] = tokenCalls()[0];
    expect(url).toBe("https://kc/realms/master/protocol/openid-connect/token");
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: "password",
      client_id: "admin-cli",
      username: "admin",
      password: "pw",
    });
    expect(config.headers["Content-Type"]).toBe(
      "application/x-www-form-urlencoded",
    );
  });

  it("logs in with a client credentials grant when configured", async () => {
    Object.assign(process.env, {
      KEYCLOAK_ADMIN_GRANT_TYPE: "client_credentials",
      KEYCLOAK_ADMIN_CLIENT_ID: "boucio-automation",
      KEYCLOAK_ADMIN_CLIENT_SECRET: "s3cret",
    });
    // The user credentials are not needed in this mode.
    delete process.env.KEYCLOAK_ADMIN_USER;
    delete process.env.KEYCLOAK_ADMIN_PASSWORD;
    const kc = await load();
    expect(await kc.getAdminToken()).toBe("adm-tok");

    const [url, body] = tokenCalls()[0];
    expect(url).toBe("https://kc/realms/master/protocol/openid-connect/token");
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      grant_type: "client_credentials",
      client_id: "boucio-automation",
      client_secret: "s3cret",
    });
  });

  it.each([["KEYCLOAK_ADMIN_CLIENT_ID"], ["KEYCLOAK_ADMIN_CLIENT_SECRET"]])(
    "refuses client credentials without %s",
    async (name) => {
      Object.assign(process.env, {
        KEYCLOAK_ADMIN_GRANT_TYPE: "client_credentials",
        KEYCLOAK_ADMIN_CLIENT_ID: "boucio-automation",
        KEYCLOAK_ADMIN_CLIENT_SECRET: "s3cret",
      });
      delete process.env[name];
      const kc = await load();
      await expect(kc.getAdminToken()).rejects.toThrow(
        `${name} is not configured`,
      );
      expect(tokenCalls()).toHaveLength(0);
    },
  );

  it("refuses an unknown grant type", async () => {
    process.env.KEYCLOAK_ADMIN_GRANT_TYPE = "implicit";
    const kc = await load();
    await expect(kc.getAdminToken()).rejects.toThrow(
      'KEYCLOAK_ADMIN_GRANT_TYPE must be "password" or "client_credentials", got "implicit"',
    );
    expect(tokenCalls()).toHaveLength(0);
  });

  it("refreshes within 60s of expiry", async () => {
    vi.useFakeTimers();
    const kc = await load();
    await kc.getAdminToken();
    vi.advanceTimersByTime(239_000);
    await kc.getAdminToken();
    expect(tokenCalls()).toHaveLength(1);
    vi.advanceTimersByTime(2_000);
    await kc.getAdminToken();
    expect(tokenCalls()).toHaveLength(2);
  });

  it("maps a login failure to Keycloak's error_description", async () => {
    http.post.mockRejectedValue(
      httpError(401, { error_description: "Invalid user credentials" }),
    );
    const kc = await load();
    await expect(kc.getAdminToken()).rejects.toThrow(
      "Keycloak admin authentication failed: Invalid user credentials",
    );
  });

  it("falls back to the error message when Keycloak gives no description", async () => {
    http.post.mockRejectedValue(new Error("ECONNREFUSED"));
    const kc = await load();
    await expect(kc.getAdminToken()).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("identity providers", () => {
  it("creates an IdP and returns its internal id, in the configured realm", async () => {
    process.env.KEYCLOAK_REALM = "custom";
    http.get.mockResolvedValue({ data: { internalId: "kc-1", enabled: true } });
    const kc = await load();

    const id = await kc.createIdentityProvider({
      alias: "org-acme",
    } as Parameters<typeof kc.createIdentityProvider>[0]);

    expect(id).toBe("kc-1");
    const create = http.post.mock.calls.find(([u]) =>
      String(u).endsWith("/instances"),
    );
    expect(create?.[0]).toBe(
      "https://kc/admin/realms/custom/identity-provider/instances",
    );
    expect(create?.[2].headers.Authorization).toBe("Bearer adm-tok");
    expect(http.get.mock.calls[0][0]).toBe(
      "https://kc/admin/realms/custom/identity-provider/instances/org-acme",
    );
  });

  it.each([
    [{ errorMessage: "Conflict alias" }, "Conflict alias"],
    [{ error: "bad_request" }, "bad_request"],
    [{}, "HTTP 409"],
  ])("maps a create failure (%o)", async (data, detail) => {
    http.post.mockImplementation(async (url: string) => {
      if (url.endsWith("/token"))
        return { data: { access_token: "t", expires_in: 300 } };
      throw httpError(409, data);
    });
    const kc = await load();
    await expect(
      kc.createIdentityProvider({ alias: "org-acme" } as Parameters<
        typeof kc.createIdentityProvider
      >[0]),
    ).rejects.toThrow(`Failed to create IdP 'org-acme': ${detail}`);
  });

  it("updates an IdP, and maps an update failure", async () => {
    const kc = await load();
    await kc.updateIdentityProvider("org-acme", { enabled: false });
    expect(http.put).toHaveBeenCalledWith(
      `${IDP}/org-acme`,
      { enabled: false },
      expect.objectContaining({ timeout: 15_000 }),
    );

    http.put.mockRejectedValue(httpError(400, { error: "invalid" }));
    await expect(kc.updateIdentityProvider("org-acme", {})).rejects.toThrow(
      "Failed to update IdP 'org-acme': invalid",
    );
  });

  it("deletes an IdP, treating 404 as already gone", async () => {
    const kc = await load();
    await kc.deleteIdentityProvider("org-acme");
    expect(http.delete).toHaveBeenCalledWith(
      `${IDP}/org-acme`,
      expect.anything(),
    );

    http.delete.mockRejectedValueOnce(httpError(404));
    await expect(
      kc.deleteIdentityProvider("org-acme"),
    ).resolves.toBeUndefined();

    http.delete.mockRejectedValueOnce(httpError(500, { errorMessage: "boom" }));
    await expect(kc.deleteIdentityProvider("org-acme")).rejects.toThrow(
      "Failed to delete IdP 'org-acme': boom",
    );
  });

  it("toggles enabled by merging into the current representation", async () => {
    http.get.mockResolvedValue({
      data: { alias: "org-acme", displayName: "Acme", enabled: true },
    });
    const kc = await load();
    await kc.setIdentityProviderEnabled("org-acme", false);
    expect(http.put.mock.calls[0][1]).toEqual({
      alias: "org-acme",
      displayName: "Acme",
      enabled: false,
    });
  });
});

describe("IdP mappers", () => {
  it("lists mappers, answering [] on 404 and rethrowing anything else", async () => {
    const kc = await load();
    http.get.mockResolvedValueOnce({ data: [{ name: "m" }] });
    expect(await kc.listIdpMappers("org-acme")).toEqual([{ name: "m" }]);

    http.get.mockRejectedValueOnce(httpError(404));
    expect(await kc.listIdpMappers("org-acme")).toEqual([]);

    http.get.mockRejectedValueOnce(httpError(500));
    await expect(kc.listIdpMappers("org-acme")).rejects.toThrow("HTTP 500");
  });

  it("updates existing mappers, creates new ones, deletes only stale managed ones", async () => {
    http.get.mockResolvedValue({
      data: [
        { id: "m1", name: "org-acme-default-role" },
        { id: "m2", name: "org-acme-stale" },
        { id: "m3", name: "hand-made" },
        { name: "org-acme-no-id" },
      ],
    });
    const kc = await load();
    const mapper = (name: string) => ({
      name,
      identityProviderMapper: "x",
      identityProviderAlias: "org-acme",
      config: {},
    });

    await kc.upsertIdpMappers("org-acme", [
      mapper("org-acme-default-role"),
      mapper("org-acme-org-id"),
    ]);

    const base = `${IDP}/org-acme/mappers`;
    expect(http.put).toHaveBeenCalledWith(
      `${base}/m1`,
      expect.objectContaining({ id: "m1", name: "org-acme-default-role" }),
      expect.anything(),
    );
    expect(http.post).toHaveBeenCalledWith(
      base,
      expect.objectContaining({ name: "org-acme-org-id" }),
      expect.anything(),
    );
    expect(http.delete.mock.calls.map(([u]) => u)).toEqual([`${base}/m2`]);
  });
});

describe("users", () => {
  it("finds a user by exact username", async () => {
    http.get.mockResolvedValueOnce({ data: [{ id: "kc-u1", username: "u" }] });
    const kc = await load();
    expect(await kc.findKeycloakUserId("u")).toBe("kc-u1");
    expect(http.get.mock.calls[0][1].params).toEqual({
      username: "u",
      exact: true,
    });
  });

  it("falls back to an email lookup for an email-shaped identifier", async () => {
    http.get
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{ id: "kc-u2" }] });
    const kc = await load();
    expect(await kc.findKeycloakUserId("a@b.c")).toBe("kc-u2");
    expect(http.get.mock.calls[1][1].params).toEqual({
      email: "a@b.c",
      exact: true,
    });
  });

  it("answers null when nothing matches or the lookup fails", async () => {
    const kc = await load();
    http.get.mockResolvedValueOnce({ data: [] });
    expect(await kc.findKeycloakUserId("plain")).toBeNull();
    expect(http.get).toHaveBeenCalledTimes(1);

    http.get
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [] });
    expect(await kc.findKeycloakUserId("a@b.c")).toBeNull();

    http.get.mockRejectedValueOnce(new Error("down"));
    expect(await kc.findKeycloakUserId("u")).toBeNull();
  });

  it("writes org_id while keeping the other attributes, and reports the previous org", async () => {
    http.get
      .mockResolvedValueOnce({ data: [{ id: "kc-u1" }] })
      .mockResolvedValueOnce({
        data: {
          id: "kc-u1",
          email: "u@x",
          attributes: { org_id: ["old-org"], locale: ["fr"] },
        },
      });
    const kc = await load();

    expect(await kc.setUserOrgAttribute("u", "org-9")).toEqual({
      updated: true,
      previousOrgId: "old-org",
    });
    expect(http.put).toHaveBeenCalledWith(
      `${REALM}/users/kc-u1`,
      {
        id: "kc-u1",
        email: "u@x",
        attributes: { org_id: ["org-9"], locale: ["fr"] },
      },
      expect.anything(),
    );
  });

  it("reports no previous org when the user had none", async () => {
    http.get
      .mockResolvedValueOnce({ data: [{ id: "kc-u1" }] })
      .mockResolvedValueOnce({ data: { id: "kc-u1" } });
    const kc = await load();
    expect(await kc.setUserOrgAttribute("u", "org-9")).toEqual({
      updated: true,
      previousOrgId: null,
    });
  });

  it("writes nothing for a user missing from the realm", async () => {
    http.get.mockResolvedValueOnce({ data: [] });
    const kc = await load();
    expect(await kc.setUserOrgAttribute("ghost", "org-9")).toEqual({
      updated: false,
      previousOrgId: null,
    });
    expect(http.put).not.toHaveBeenCalled();
  });
});

describe("testIdpConnectivity", () => {
  it("confirms an OIDC discovery document with issuer and token endpoint", async () => {
    http.get.mockResolvedValue({
      data: { issuer: "https://idp", token_endpoint: "https://idp/token" },
    });
    const kc = await load();
    expect(await kc.testIdpConnectivity(OIDC)).toEqual({
      success: true,
      message: expect.stringContaining("reachable"),
      details: { issuer: "https://idp", token_endpoint: "https://idp/token" },
    });
    expect(http.get.mock.calls[0][0]).toBe(OIDC.discovery_url);
  });

  it("fails a discovery document missing required fields", async () => {
    http.get.mockResolvedValue({ data: { issuer: "https://idp" } });
    const kc = await load();
    const r = await kc.testIdpConnectivity(OIDC);
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/missing required fields/);
  });

  it("reports the HTTP status of an unreachable discovery URL", async () => {
    http.get.mockRejectedValue(httpError(404));
    const kc = await load();
    expect(await kc.testIdpConnectivity(OIDC)).toEqual({
      success: false,
      message: "Failed to reach OIDC discovery URL: HTTP 404",
      details: { http_status: 404 },
    });
  });

  it("probes the SAML metadata URL, or the SSO URL when there is none", async () => {
    http.get.mockResolvedValue({ data: "<xml/>" });
    const kc = await load();
    expect(
      (await kc.testIdpConnectivity({ ...SAML, metadata_url: "https://md" }))
        .details,
    ).toEqual({ url: "https://md" });
    expect(await kc.testIdpConnectivity(SAML)).toMatchObject({
      success: true,
      details: { url: "https://idp/sso" },
    });

    http.get.mockRejectedValue(new Error("timeout"));
    expect(await kc.testIdpConnectivity(SAML)).toMatchObject({
      success: false,
      message: "Failed to reach SAML URL: timeout",
    });
  });

  it("refuses an unknown protocol", async () => {
    const kc = await load();
    expect(
      await kc.testIdpConnectivity({
        protocol: "ldap",
      } as unknown as OidcSsoConfig),
    ).toEqual({ success: false, message: "Unknown SSO protocol" });
  });
});

describe("provisionIdp", () => {
  /** Route GETs: the IdP lookup by alias, then the mapper list. */
  function existing(providerId: string | null) {
    http.get.mockImplementation(async (url: string) => {
      if (url.endsWith("/mappers")) return { data: [] };
      if (providerId === null) throw httpError(404);
      return { data: { internalId: "kc-int", enabled: true, providerId } };
    });
  }
  const createdIdp = () =>
    http.post.mock.calls.find(([u]) => String(u).endsWith("/instances"))?.[1];
  const createdMappers = () =>
    http.post.mock.calls
      .filter(([u]) => String(u).endsWith("/mappers"))
      .map(([, m]) => m);

  it("creates a new OIDC IdP with decrypted secret, scopes and the three mapper kinds", async () => {
    let created = false;
    http.get.mockImplementation(async (url: string) => {
      if (url.endsWith("/mappers")) return { data: [] };
      if (!created) {
        created = true;
        throw httpError(404);
      }
      return { data: { internalId: "kc-new", enabled: true } };
    });
    const kc = await load();

    expect(await kc.provisionIdp(ORG, OIDC)).toBe("kc-new");

    expect(createdIdp()).toMatchObject({
      alias: "org-acme",
      displayName: "Acme",
      providerId: "oidc",
      linkOnly: false,
      config: {
        clientId: "cid",
        clientSecret: "plain(enc)",
        defaultScope: "openid profile email groups offline_access",
        discoveryEndpoint: OIDC.discovery_url,
        syncMode: "FORCE",
        loginHint: "acme.com",
      },
    });
    expect(createdMappers()).toEqual([
      expect.objectContaining({
        name: "org-acme-default-role",
        identityProviderMapper: "hardcoded-role-idp-mapper",
        config: { role: "org_user", syncMode: "FORCE" },
      }),
      expect.objectContaining({
        name: "org-acme-role-mapping-0",
        identityProviderMapper: "oidc-role-idp-mapper",
        config: {
          claim: "groups",
          "claim.value": "admins",
          role: "org_admin",
          syncMode: "FORCE",
        },
      }),
      expect.objectContaining({
        name: "org-acme-org-id",
        identityProviderMapper: "hardcoded-attribute-idp-mapper",
        config: {
          attribute: "org_id",
          "attribute.value": "org-1",
          syncMode: "FORCE",
        },
      }),
    ]);
  });

  it("updates an IdP of the same protocol in place", async () => {
    existing("oidc");
    const kc = await load();
    expect(
      await kc.provisionIdp(ORG, {
        ...OIDC,
        extra_scopes: undefined,
        email_domain: undefined,
        role_mappings: undefined,
      }),
    ).toBe("kc-int");
    expect(http.put).toHaveBeenCalledWith(
      `${IDP}/org-acme`,
      expect.objectContaining({
        config: expect.objectContaining({
          defaultScope: "openid profile email",
        }),
      }),
      expect.anything(),
    );
    expect(http.put.mock.calls[0][1].config).not.toHaveProperty("loginHint");
    expect(http.delete).not.toHaveBeenCalled();
    expect(createdMappers()).toHaveLength(2);
  });

  it("deletes and recreates the IdP on a protocol switch, with SAML config and mappers", async () => {
    existing("oidc");
    const kc = await load();
    await kc.provisionIdp(ORG, {
      ...SAML,
      metadata_url: "https://md",
      email_domain: "acme.com",
      name_id_format: "persistent",
      role_mappings: [
        { claim: "Role", claim_value: "Admin", keycloak_role: "org_admin" },
      ],
    });

    expect(http.delete).toHaveBeenCalledWith(
      `${IDP}/org-acme`,
      expect.anything(),
    );
    expect(createdIdp()).toMatchObject({
      providerId: "saml",
      config: {
        entityId: "urn:idp",
        singleSignOnServiceUrl: "https://idp/sso",
        signingCertificate: "ABCD",
        nameIDPolicyFormat:
          "urn:oasis:names:tc:SAML:2.0:nameid-format:persistent",
        metadataDescriptorUrl: "https://md",
        loginHint: "acme.com",
      },
    });
    expect(createdMappers()[1]).toMatchObject({
      identityProviderMapper: "saml-role-idp-mapper",
      config: { "attribute.name": "Role", "attribute.value": "Admin" },
    });
  });

  it.each([
    ["transient", "urn:oasis:names:tc:SAML:2.0:nameid-format:transient"],
    ["email", "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"],
    [undefined, "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"],
  ] as const)("maps the SAML NameID format %s", async (format, urn) => {
    existing("saml");
    const kc = await load();
    await kc.provisionIdp(ORG, { ...SAML, name_id_format: format });
    expect(http.put.mock.calls[0][1].config).toMatchObject({
      nameIDPolicyFormat: urn,
    });
    expect(http.put.mock.calls[0][1].config).not.toHaveProperty(
      "metadataDescriptorUrl",
    );
  });

  it("propagates a lookup error other than 404", async () => {
    http.get.mockRejectedValue(httpError(500));
    const kc = await load();
    await expect(kc.provisionIdp(ORG, OIDC)).rejects.toThrow("HTTP 500");
    expect(createdIdp()).toBeUndefined();
  });
});
