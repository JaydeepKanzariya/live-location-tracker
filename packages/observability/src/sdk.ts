import { hostname } from 'node:os';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  type Sampler,
} from '@opentelemetry/sdk-trace-base';

let activeSdk: NodeSDK | null = null;

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes';
}

export function buildOtlpTracesUrl(endpoint: string): string {
  const trimmed = endpoint.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47 /* '/' */) {
    end -= 1;
  }
  const base = end === trimmed.length ? trimmed : trimmed.slice(0, end);
  if (base.endsWith('/v1/traces')) return base;
  return `${base}/v1/traces`;
}

export function buildSampler(env: Record<string, string | undefined>): Sampler {
  const samplerName = (env['OTEL_TRACES_SAMPLER'] ?? 'parentbased_traceidratio')
    .trim()
    .toLowerCase();
  const defaultRatio = env['NODE_ENV'] === 'production' ? 0.05 : 1.0;
  const parsedArg = Number(env['OTEL_TRACES_SAMPLER_ARG']);
  const ratio =
    Number.isFinite(parsedArg) && parsedArg >= 0 && parsedArg <= 1 ? parsedArg : defaultRatio;

  switch (samplerName) {
    case 'always_on':
      return new AlwaysOnSampler();
    case 'always_off':
      return new AlwaysOffSampler();
    case 'traceidratio':
      return new TraceIdRatioBasedSampler(ratio);
    case 'parentbased_always_on':
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    case 'parentbased_always_off':
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case 'parentbased_traceidratio':
    default:
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) });
  }
}

export function isOtelDisabled(env: Record<string, string | undefined>): boolean {
  if (isTruthy(env['OTEL_SDK_DISABLED'])) return true;
  if (env['NODE_ENV'] === 'test' || env['VITEST']) return true;
  const endpoint = env['OTEL_EXPORTER_OTLP_ENDPOINT']?.trim();
  if (!endpoint) return true;
  return false;
}

/**
 * Initialises the OpenTelemetry Node SDK exporting spans over OTLP/HTTP to the collector.
 * Intended to be preloaded before other imports via `node --import @llt/observability/sdk`.
 */
export function initOtelSdk(env: Record<string, string | undefined> = process.env): NodeSDK | null {
  if (activeSdk) return activeSdk;
  if (isOtelDisabled(env)) return null;

  const endpoint = env['OTEL_EXPORTER_OTLP_ENDPOINT']!.trim();
  const serviceName = env['OTEL_SERVICE_NAME']?.trim() || 'live-location-tracker';
  const instanceId = env['INSTANCE_ID']?.trim() || hostname();

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      'service.instance.id': instanceId,
    }),
    traceExporter: new OTLPTraceExporter({
      url: buildOtlpTracesUrl(endpoint),
    }),
    textMapPropagator: new W3CTraceContextPropagator(),
    sampler: buildSampler(env),
  });

  sdk.start();
  activeSdk = sdk;
  return sdk;
}

export async function shutdownOtelSdk(): Promise<void> {
  if (!activeSdk) return;
  const sdk = activeSdk;
  activeSdk = null;
  await sdk.shutdown();
}

// Auto-initialise when loaded via `node --import @llt/observability/sdk` in production/dev.
if (process.env['OTEL_SDK_AUTO_INIT'] !== 'false') {
  initOtelSdk(process.env);
}
