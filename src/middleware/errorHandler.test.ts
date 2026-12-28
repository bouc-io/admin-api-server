import { describe, it, expect, vi } from "vitest";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { errorHandler, notFoundHandler } from "./errorHandler";
import { ApiError, NotFoundError } from "../lib/errors";
import { fakeRes } from "../test/helpers";

/**
 * The global error envelope: zod failures become 400 with per-field details,
 * ApiErrors keep their status and code (details only when present), and
 * anything else becomes a 500 that leaks nothing.
 */

const req = { method: "GET", originalUrl: "/v1/x" } as Request;
const next = vi.fn() as unknown as NextFunction;
const run = (err: unknown) => {
  const res = fakeRes();
  errorHandler(err, req, res as unknown as Response, next);
  return res;
};
const bodyOf = (res: ReturnType<typeof fakeRes>) =>
  vi.mocked(res.json).mock.calls[0][0];

describe("errorHandler", () => {
  it("hands off to Express's default handler once headers are sent", () => {
    const res = { ...fakeRes(), headersSent: true };
    const pass = vi.fn();
    const err = new Error("mid-stream");
    errorHandler(err, req, res as unknown as Response, pass);
    expect(pass).toHaveBeenCalledWith(err);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it("turns a ZodError into a 400 with paths", () => {
    const parsed = z
      .object({ a: z.object({ b: z.string() }) })
      .safeParse({ a: { b: 1 } });
    const res = run(parsed.error);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(bodyOf(res)).toEqual({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details: [{ path: "a.b", message: expect.any(String) }],
      },
    });
  });

  it("passes a 4xx ApiError through", () => {
    const res = run(new NotFoundError("Thing not found"));
    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res)).toEqual({
      error: { code: "NOT_FOUND", message: "Thing not found" },
    });
  });

  it("passes a 5xx ApiError through with its details", () => {
    const res = run(new ApiError("Upstream", 502, "BAD_GATEWAY", { up: "x" }));
    expect(res.status).toHaveBeenCalledWith(502);
    expect(bodyOf(res)).toEqual({
      error: { code: "BAD_GATEWAY", message: "Upstream", details: { up: "x" } },
    });
  });

  it.each([[new Error("secret internals")], ["a thrown string"]])(
    "hides an unexpected error (%s) behind a generic 500",
    (err) => {
      const res = run(err);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(bodyOf(res)).toEqual({
        error: {
          code: "INTERNAL_ERROR",
          message: "An unexpected error occurred",
        },
      });
      expect(JSON.stringify(bodyOf(res))).not.toContain("secret");
    },
  );
});

describe("notFoundHandler", () => {
  it("names the method and path", () => {
    const res = fakeRes();
    notFoundHandler(
      { method: "DELETE", originalUrl: "/nope?x=1" } as Request,
      res as unknown as Response,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(bodyOf(res)).toEqual({
      error: {
        code: "NOT_FOUND",
        message: "Route not found: DELETE /nope?x=1",
      },
    });
  });
});
