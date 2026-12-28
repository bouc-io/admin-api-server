import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { ROOT_CONTEXT, TraceFlags, context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { requestLogger } from "./requestLogger";

/**
 * Phase 12, decision C. Measured before (B3): an admin line carried
 * request_id 21e11896-... and trace_id fdad47d9..., two unrelated values. Now
 * request_id IS the trace id, so a log line and its Jaeger trace are found with
 * one value; a random UUID only when no span is active.
 */

const TRACE_ID = "fdad47d9c0a14b5e8e2f3a4b5c6d7e8f";

beforeAll(() => {
  context.setGlobalContextManager(
    new AsyncLocalStorageContextManager().enable(),
  );
});
afterAll(() => context.disable());

const run = () => {
  const req = {
    method: "GET",
    url: "/x",
    path: "/x",
    query: {},
    headers: {},
    body: {},
  } as unknown as Request;
  const res = { json: vi.fn(), statusCode: 200 } as unknown as Response;
  requestLogger(req, res, vi.fn() as NextFunction);
  return (req as Request & { requestId: string }).requestId;
};

describe("request_id", () => {
  it("is the active span's trace id", () => {
    const ctx = trace.setSpanContext(ROOT_CONTEXT, {
      traceId: TRACE_ID,
      spanId: "00f067aa0ba902b7",
      traceFlags: TraceFlags.SAMPLED,
    });
    expect(context.with(ctx, run)).toBe(TRACE_ID);
  });

  it("falls back to a random UUID with no span", () => {
    expect(run()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
