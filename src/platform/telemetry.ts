import { metrics, trace, SpanStatusCode } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import type { Response } from "express";
let sdk: NodeSDK | undefined;
if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT) {
  sdk = new NodeSDK({
    serviceName: "payrako",
    traceExporter: new OTLPTraceExporter(),
    metricReaders: [
      new PeriodicExportingMetricReader({ exporter: new OTLPMetricExporter() }),
    ],
  });
  sdk.start();
}
const meter = metrics.getMeter("payrako");
const latency = meter.createHistogram("payrako.http.duration", { unit: "ms" });
const errors = meter.createCounter("payrako.worker.errors");
const tracer = trace.getTracer("payrako");
export function instrument(res: Response, start: number) {
  const span = tracer.startSpan("sandbox.request");
  res.once("close", () => {
    const status = res.statusCode;
    latency.record(performance.now() - start, { status });
    span.setAttribute("http.response.status_code", status);
    if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    span.end();
  });
}
export function onFailure(task: string) {
  errors.add(1, { task });
}
export async function shutdown() {
  await sdk?.shutdown();
}
