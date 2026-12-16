import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Link,
  type Span,
  type SpanContext,
  type TextMapGetter,
  type TextMapSetter,
  type Tracer,
} from '@opentelemetry/api';

export {
  context,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Link,
  type Span,
  type SpanContext,
};

const MAX_BATCH_SPAN_LINKS = 128;

const headerSetter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

const headerGetter: TextMapGetter<Record<string, string | undefined>> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    return carrier[key];
  },
};

export function getTracer(name: string, version = '1.0.0'): Tracer {
  return trace.getTracer(name, version);
}

/**
 * Inject active OpenTelemetry W3C trace context (traceparent/tracestate) into
 * Kafka message headers so one trace spans gateway -> Kafka -> consumers.
 */
export function injectTraceHeaders(
  headers: Record<string, string> = {},
  activeContext: Context = context.active(),
): Record<string, string> {
  const carrier: Record<string, string> = { ...headers };
  propagation.inject(activeContext, carrier, headerSetter);
  return carrier;
}

/**
 * Extract W3C trace context from incoming Kafka message headers.
 */
export function extractTraceContext(
  headers: Record<string, string | undefined>,
  parentContext: Context = context.active(),
): Context {
  return propagation.extract(parentContext, headers, headerGetter);
}

/**
 * Extracts the remote producer SpanContext from Kafka message headers, if present and valid.
 */
export function extractSpanContext(
  headers: Record<string, string | undefined>,
): SpanContext | undefined {
  const extracted = extractTraceContext(headers, context.active());
  const sc = trace.getSpanContext(extracted);
  if (!sc || !trace.isSpanContextValid(sc)) return undefined;
  return sc;
}

/**
 * Builds deduplicated OpenTelemetry span links from a batch of consumed Kafka records so batch
 * consumers (history-writer, presence-projector, batched socket fan-out) link to every producer
 * span rather than pretending one producer was the sole parent.
 */
export function extractSpanLinks(
  records: ReadonlyArray<{ headers: Record<string, string | undefined> }>,
): Link[] {
  const links: Link[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (links.length >= MAX_BATCH_SPAN_LINKS) break;
    const sc = extractSpanContext(record.headers);
    if (!sc) continue;
    const key = `${sc.traceId}:${sc.spanId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ context: sc });
  }
  return links;
}

export function getActiveTraceId(): string | undefined {
  const sc = trace.getSpan(context.active())?.spanContext();
  return sc && trace.isSpanContextValid(sc) ? sc.traceId : undefined;
}

export function getActiveSpanId(): string | undefined {
  const sc = trace.getSpan(context.active())?.spanContext();
  return sc && trace.isSpanContextValid(sc) ? sc.spanId : undefined;
}
