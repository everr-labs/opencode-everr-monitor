import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Counter,
  type Histogram,
  type Span,
  type SpanOptions,
  type TimeInput,
} from "@opentelemetry/api";
import {
  SeverityNumber,
  type LogAttributes,
  type Logger,
} from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_INSTANCE_ID,
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import { randomUUID } from "node:crypto";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type MeterProviderOptions,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  type BufferConfig,
} from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { SERVICE_NAME, type ResolvedPluginConfig } from "./config.js";

export interface LocalTelemetry {
  readonly endpoint: string;
  readonly serviceName: string;
  startSpan(
    name: string,
    options: {
      attributes: Attributes;
      kind?: SpanKind;
      parentSpan?: Span;
      startTime?: TimeInput;
    },
  ): Span;
  setSpanStatus(span: Span, isError: boolean, message?: string): void;
  emitInfo(body: string, attributes: LogAttributes, span?: Span): void;
  emitError(
    body: string,
    attributes: LogAttributes,
    error?: unknown,
    span?: Span,
  ): void;
  recordToolExecution(attributes: Attributes): void;
  recordTokenUsage(value: number, attributes: Attributes): void;
  recordResponseDuration(value: number, attributes: Attributes): void;
  flush(): Promise<void>;
}

interface TelemetryState {
  configKey: string;
  telemetry: LocalTelemetry;
}

const TELEMETRY_STATE_KEY = Symbol.for("opencode-everr-monitor.telemetry");
const DEFAULT_EXPORT_INTERVAL_MS = 5000;
const DEFAULT_BATCH_DELAY_MS = 1000;

const globalState = globalThis as typeof globalThis & {
  [TELEMETRY_STATE_KEY]?: TelemetryState;
};

export function getOrCreateTelemetry(config: ResolvedPluginConfig): {
  telemetry: LocalTelemetry;
  reused: boolean;
  configChanged: boolean;
} {
  const configKey = [
    normalizeBaseEndpoint(config.otlpEndpoint),
    config.environment,
    config.serviceVersion ?? "",
    String(config.enableMetrics),
  ].join("|");

  const existing = globalState[TELEMETRY_STATE_KEY];
  if (existing) {
    return {
      telemetry: existing.telemetry,
      reused: true,
      configChanged: existing.configKey !== configKey,
    };
  }

  const telemetry = new OpenTelemetryLocalTelemetry(config);
  globalState[TELEMETRY_STATE_KEY] = { configKey, telemetry };

  return { telemetry, reused: false, configChanged: false };
}

class OpenTelemetryLocalTelemetry implements LocalTelemetry {
  readonly endpoint: string;
  readonly serviceName = SERVICE_NAME;

  private readonly tracerProvider: NodeTracerProvider;
  private readonly meterProvider?: MeterProvider;
  private readonly loggerProvider: LoggerProvider;
  private readonly logger: Logger;
  private readonly toolExecutionCounter?: Counter;
  private readonly tokenUsageHistogram?: Histogram;
  private readonly responseDurationHistogram?: Histogram;

  constructor(config: ResolvedPluginConfig) {
    this.endpoint = normalizeBaseEndpoint(config.otlpEndpoint);

    const resourceAttributes: Attributes = {
      [ATTR_SERVICE_NAME]: SERVICE_NAME,
      [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]: config.environment,
      [ATTR_SERVICE_INSTANCE_ID]: randomUUID(),
    };
    if (config.serviceVersion) {
      resourceAttributes[ATTR_SERVICE_VERSION] = config.serviceVersion;
    }

    const resource = resourceFromAttributes(resourceAttributes);
    const bufferConfig = createBufferConfig(config.flushTimeoutMs);

    this.tracerProvider = new NodeTracerProvider({
      resource,
      spanLimits: {
        attributeValueLengthLimit: config.maxAttributeLength,
      },
      spanProcessors: [
        new BatchSpanProcessor(
          new OTLPTraceExporter({
            url: signalUrl(this.endpoint, "traces"),
          }),
          bufferConfig,
        ),
      ],
    });

    const logExporter = new OTLPLogExporter({
      url: signalUrl(this.endpoint, "logs"),
    });
    this.loggerProvider = new LoggerProvider({
      resource,
      logRecordLimits: {
        attributeValueLengthLimit: config.maxAttributeLength,
      },
      processors: [new BatchLogRecordProcessor(logExporter, bufferConfig)],
    });
    this.logger = this.loggerProvider.getLogger(SERVICE_NAME);

    if (config.enableMetrics) {
      const metricOptions: MeterProviderOptions = {
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter({
              url: signalUrl(this.endpoint, "metrics"),
            }),
            exportIntervalMillis: DEFAULT_EXPORT_INTERVAL_MS,
            exportTimeoutMillis: config.flushTimeoutMs,
          }),
        ],
      };
      this.meterProvider = new MeterProvider(metricOptions);
      const meter = this.meterProvider.getMeter(SERVICE_NAME);
      this.toolExecutionCounter = meter.createCounter(
        "gen_ai.client.tool.execution",
        {
          unit: "1",
          description: "OpenCode tool executions observed by the plugin.",
        },
      );
      this.tokenUsageHistogram = meter.createHistogram(
        "gen_ai.client.token.usage",
        {
          unit: "{token}",
          description: "Assistant message token usage by token type.",
        },
      );
      this.responseDurationHistogram = meter.createHistogram(
        "gen_ai.client.response.duration",
        {
          unit: "ms",
          description: "Assistant response duration.",
        },
      );
    }
  }

  startSpan(
    name: string,
    options: {
      attributes: Attributes;
      kind?: SpanKind;
      parentSpan?: Span;
      startTime?: TimeInput;
    },
  ): Span {
    const tracer = this.tracerProvider.getTracer(SERVICE_NAME);
    const spanOptions: SpanOptions = {
      attributes: options.attributes,
      kind: options.kind ?? SpanKind.INTERNAL,
      startTime: options.startTime,
    };

    return tracer.startSpan(
      name,
      spanOptions,
      contextForSpan(options.parentSpan),
    );
  }

  setSpanStatus(span: Span, isError: boolean, message?: string): void {
    span.setStatus(
      isError
        ? {
            code: SpanStatusCode.ERROR,
            message: message ?? "operation failed",
          }
        : { code: SpanStatusCode.OK },
    );
  }

  emitInfo(body: string, attributes: LogAttributes, span?: Span): void {
    this.logger.emit({
      body,
      severityNumber: SeverityNumber.INFO,
      severityText: "INFO",
      attributes: withTraceAttributes(attributes, span),
      context: contextForSpan(span),
    });
  }

  emitError(
    body: string,
    attributes: LogAttributes,
    error?: unknown,
    span?: Span,
  ): void {
    this.logger.emit({
      body,
      severityNumber: SeverityNumber.ERROR,
      severityText: "ERROR",
      attributes: {
        ...withTraceAttributes(attributes, span),
        ...exceptionAttributes(error),
      },
      context: contextForSpan(span),
    });
  }

  recordToolExecution(attributes: Attributes): void {
    this.toolExecutionCounter?.add(1, attributes);
  }

  recordTokenUsage(value: number, attributes: Attributes): void {
    this.tokenUsageHistogram?.record(value, attributes);
  }

  recordResponseDuration(value: number, attributes: Attributes): void {
    this.responseDurationHistogram?.record(value, attributes);
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.tracerProvider.forceFlush(),
      this.loggerProvider.forceFlush(),
      this.meterProvider?.forceFlush() ?? Promise.resolve(),
    ]);
  }
}

function createBufferConfig(flushTimeoutMs: number): BufferConfig {
  return {
    exportTimeoutMillis: flushTimeoutMs,
    scheduledDelayMillis: DEFAULT_BATCH_DELAY_MS,
  };
}

function normalizeBaseEndpoint(endpoint: string): string {
  return endpoint
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1\/(?:traces|metrics|logs)$/u, "");
}

function signalUrl(
  endpoint: string,
  signal: "traces" | "metrics" | "logs",
): string {
  if (endpoint.endsWith(`/v1/${signal}`)) {
    return endpoint;
  }
  if (endpoint.endsWith("/v1")) {
    return `${endpoint}/${signal}`;
  }
  return `${endpoint}/v1/${signal}`;
}

function contextForSpan(span: Span | undefined): Context {
  return span ? trace.setSpan(ROOT_CONTEXT, span) : ROOT_CONTEXT;
}

function withTraceAttributes(
  attributes: LogAttributes,
  span: Span | undefined,
): LogAttributes {
  if (!span) {
    return attributes;
  }

  const spanContext = span.spanContext();
  return {
    ...attributes,
    trace_id: spanContext.traceId,
    span_id: spanContext.spanId,
  };
}

function exceptionAttributes(error: unknown): LogAttributes {
  if (error === undefined) {
    return {};
  }

  if (error instanceof Error) {
    return {
      "exception.type": error.name || "Error",
      "exception.message": error.message,
      ...(error.stack ? { "exception.stacktrace": error.stack } : {}),
    };
  }

  return {
    "exception.type": typeof error,
    "exception.message": String(error),
  };
}
