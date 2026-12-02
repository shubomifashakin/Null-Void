import 'dotenv/config';

import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import {
  resourceAttributesEnvDetector,
  defaultResource,
  processDetector,
  hostDetector,
} from '@opentelemetry/resources';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { containerDetector } from '@opentelemetry/resource-detector-container';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';

import { sampler } from './telemetry/sampler';

export const sdk = new NodeSDK({
  serviceName: process.env.SERVICE_NAME,
  autoDetectResources: true,
  sampler,

  logRecordProcessors: [
    new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() }),
  ],

  spanProcessors: [
    new BatchSpanProcessor({
      exporter: new OTLPTraceExporter({
        timeoutMillis: 10 * 1000,
      }),
    }),
  ],

  metricReaders: [
    new PeriodicExportingMetricReader({
      exportIntervalMillis: 30 * 1000,
      exporter: new OTLPMetricExporter({ timeoutMillis: 10 * 1000 }),
    }),
  ],

  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },

      '@opentelemetry/instrumentation-host-metrics': { enabled: true },

      '@opentelemetry/instrumentation-http': {
        ignoreIncomingRequestHook: (req) => {
          const path = req.url?.split('?')[0] ?? '';

          return (
            path === '/health' ||
            path === '/api/docs' ||
            path.startsWith('/api/docs/') ||
            path.startsWith('/api/docs-')
          );
        },
        enabled: true,
      },
    }),
  ],

  resource: defaultResource(),

  resourceDetectors: [
    resourceAttributesEnvDetector,
    hostDetector,
    processDetector,
    containerDetector,
  ],
});

sdk.start();
