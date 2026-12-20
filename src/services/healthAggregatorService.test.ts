import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Downstream health: unconfigured services, reachable (4xx counts), slow
 * (degraded) and unreachable (down) ones, and how they roll up into overall.
 */

const http = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("axios", () => ({ default: http }));

const { aggregateHealth } = await import("./healthAggregatorService");

const VARS = ["AGENT_API_URL", "MEMORY_API_URL", "OLLAMA_URL"] as const;
const saved = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));

beforeEach(() => {
  http.get.mockReset();
  for (const v of VARS) delete process.env[v];
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

const byName = (r: Awaited<ReturnType<typeof aggregateHealth>>) =>
  Object.fromEntries(r.services.map((s) => [s.name, s]));

describe("aggregateHealth", () => {
  it("reports every service unconfigured and overall healthy when no URL is set", async () => {
    const r = await aggregateHealth();
    expect(r.overall).toBe("healthy");
    expect(r.services.map((s) => s.status)).toEqual([
      "unconfigured",
      "unconfigured",
      "unconfigured",
    ]);
    expect(http.get).not.toHaveBeenCalled();
  });

  it("probes each service's path, trimming a trailing slash, and treats 4xx as up", async () => {
    process.env.AGENT_API_URL = "http://agent/";
    process.env.MEMORY_API_URL = "http://memory";
    process.env.OLLAMA_URL = "http://ollama";
    http.get.mockResolvedValue({ status: 200 });

    const r = await aggregateHealth();

    expect(http.get.mock.calls.map(([u]) => u)).toEqual([
      "http://agent/health",
      "http://memory/health",
      "http://ollama/api/tags",
    ]);
    const { validateStatus } = http.get.mock.calls[0][1];
    expect(validateStatus(404)).toBe(true);
    expect(validateStatus(503)).toBe(false);
    expect(r.overall).toBe("healthy");
    expect(byName(r)["Agent API"]).toMatchObject({
      status: "healthy",
      url: "http://agent/",
      latency_ms: expect.any(Number),
    });
  });

  it("marks a slow service degraded", async () => {
    process.env.AGENT_API_URL = "http://agent";
    const now = vi.spyOn(Date, "now");
    now.mockReturnValueOnce(0).mockReturnValueOnce(1500);
    http.get.mockResolvedValue({ status: 200 });

    const r = await aggregateHealth();
    expect(byName(r)["Agent API"]).toMatchObject({
      status: "degraded",
      latency_ms: 1500,
    });
    expect(r.overall).toBe("degraded");
  });

  it("is degraded when some configured services are down", async () => {
    process.env.AGENT_API_URL = "http://agent";
    process.env.MEMORY_API_URL = "http://memory";
    http.get.mockImplementation(async (url: string) => {
      if (url.startsWith("http://memory")) throw new Error("ECONNREFUSED");
      return { status: 200 };
    });

    const r = await aggregateHealth();
    expect(byName(r)["Memory API"]).toMatchObject({
      status: "down",
      latency_ms: null,
      url: "http://memory",
    });
    expect(r.overall).toBe("degraded");
  });

  it("is down when every configured service is down", async () => {
    process.env.OLLAMA_URL = "http://ollama";
    http.get.mockRejectedValue(new Error("timeout"));
    expect((await aggregateHealth()).overall).toBe("down");
  });
});
