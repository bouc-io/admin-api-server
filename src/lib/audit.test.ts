import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * The audit record shape (Phase 12, decision E) and the log identity scope that
 * puts user_id / org_id on every line (decision B).
 */

const info = vi.hoisted(() => vi.fn());
const child = vi.hoisted(() => vi.fn(() => ({ info })));
vi.mock("./logger", () => ({ logger: { child } }));

const { audit, changedFields } = await import("./audit");
const { runWithLogIdentity, logIdentityFields } = await import("./logContext");

const staff = {
  userId: "piuser-1",
  orgId: "org-bouc",
  activeOrgId: "org-public",
  roles: ["bouc_admin"],
  accessToken: "eyJ.secret.token",
  sub: "sub-1",
  sid: "sid-1",
  azp: "oauth2-proxy",
};

beforeEach(() => info.mockClear());

describe("audit", () => {
  it("writes through a child logger tagged component=audit, audit=true", () => {
    expect(child).toHaveBeenCalledWith({ component: "audit", audit: true });
  });

  it("defaults org_id to the org the staff member switched to", () => {
    audit(staff, { action: "x", outcome: "success" });
    expect(info.mock.calls[0][0]).toMatchObject({
      org_id: "org-public",
      session_id: "sid-1",
      actor: { sub: "sub-1", preferred_username: "piuser-1" },
    });
  });

  it("keeps an explicit org, null (platform-wide) included", () => {
    audit(staff, { action: "x", outcome: "success", orgId: null });
    expect(info.mock.calls[0][0].org_id).toBeNull();
  });

  it("never writes the actor's token", () => {
    audit(staff, { action: "x", outcome: "denied" });
    expect(JSON.stringify(info.mock.calls[0])).not.toContain("eyJ");
  });
});

describe("changedFields", () => {
  it("names the fields a body sets, never their values", () => {
    expect(
      changedFields({ api_key: "sk-1", name: undefined, url: "u" }, [
        "name",
        "url",
        "api_key",
      ]),
    ).toEqual(["url", "api_key"]);
    expect(changedFields(undefined, ["name"])).toEqual([]);
  });
});

describe("log identity scope", () => {
  it("adds user_id and org_id inside the scope only", () => {
    expect(logIdentityFields()).toEqual({});
    runWithLogIdentity({ userId: "u1", orgId: "o1" }, () => {
      expect(logIdentityFields()).toEqual({ user_id: "u1", org_id: "o1" });
    });
    expect(logIdentityFields()).toEqual({});
  });
});
