import { trace, context, SpanStatusCode, type Span } from "@opentelemetry/api";


const tracer = trace.getTracer("code-librarian-bff");

export async function withSpan<T>(
  name: string,
  attributes: Record<string, string>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {

  const span = tracer.startSpan(name, { attributes });
  const ctx = trace.setSpan(context.active(), span);

  return context.with(ctx, async () => {
  
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      throw err;
    } finally {
      span.end();
    }

  });
}