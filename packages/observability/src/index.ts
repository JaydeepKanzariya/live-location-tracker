export { createLogger, DEFAULT_REDACT_PATHS, hashUserId } from './logger.js';
export type { CreateLoggerOptions } from './logger.js';
export {
  createGatewayMetrics,
  createHistoryWriterMetrics,
  createMetricsRegistry,
  createPresenceProjectorMetrics,
  Registry,
  startInternalObservabilityServer,
  type GatewayMetrics,
  type HistoryWriterMetrics,
  type InternalObservabilityServer,
  type InternalObservabilityServerOptions,
  type PresenceProjectorMetrics,
} from './metrics.js';
export {
  context,
  extractSpanContext,
  extractSpanLinks,
  extractTraceContext,
  getActiveSpanId,
  getActiveTraceId,
  getTracer,
  injectTraceHeaders,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Link,
  type Span,
  type SpanContext,
} from './otel.js';
export {
  buildOtlpTracesUrl,
  buildSampler,
  initOtelSdk,
  isOtelDisabled,
  shutdownOtelSdk,
} from './sdk.js';
