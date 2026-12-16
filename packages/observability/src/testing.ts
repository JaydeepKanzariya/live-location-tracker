import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';

export interface SpanCapture {
  exporter: InMemorySpanExporter;
  getSpans(): ReadableSpan[];
  reset(): void;
  restore(): Promise<void>;
}

/**
 * Registers an in-memory OpenTelemetry tracer provider, AsyncLocalStorage context manager, and
 * W3C propagator for deterministic unit tests (trace propagation across Kafka headers,
 * span-link assertions, and PII/coordinate checks).
 */
export function installInMemorySpanCapture(): SpanCapture {
  const exporter = new InMemorySpanExporter();
  const contextManager = new AsyncLocalStorageContextManager().enable();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  context.disable();
  trace.disable();
  propagation.disable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  return {
    exporter,
    getSpans: () => exporter.getFinishedSpans(),
    reset: () => exporter.reset(),
    restore: async () => {
      await provider.shutdown();
      contextManager.disable();
      context.disable();
      trace.disable();
      propagation.disable();
    },
  };
}
