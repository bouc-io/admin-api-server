import { trace } from "@opentelemetry/api";

/**
 * Trace id of the active span, or null when there is none (OTel off, local dev).
 * The HTTP instrumentation opens the request span before any middleware runs,
 * so inside a request this is the request's trace id.
 */
export const activeTraceId = (): string | null => {
  const ctx = trace.getActiveSpan()?.spanContext();
  if (!ctx || !trace.isSpanContextValid(ctx)) return null;
  return ctx.traceId;
};
