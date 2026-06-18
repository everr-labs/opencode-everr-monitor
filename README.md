# opencode-everr-monitor

Everr local observability plugin for OpenCode.

This plugin captures OpenCode session lifecycle spans, tool execution spans, assistant token usage, and structured error logs into the Everr local collector using OpenTelemetry OTLP/HTTP.

## Everr Local Setup

Before using this plugin, start Everr local and copy the `otlp:` URL from:

```bash
everr local status
```

Use the exact URL returned by that command. The plugin does not guess a default collector port.

## Features

- Session-level `opencode.session` spans
- Tool-level `opencode.tool.execute` spans
- Assistant message `opencode.model.request` spans
- GenAI semantic attributes for agent, model, token usage, tool name, and conversation id
- Structured error logs for session errors and failed tools
- Optional metrics for token usage, response timing, and tool executions
- Sidecar config file support
- JSON and JSONC config support
- Redaction and truncation for large or sensitive payload attributes
- Local-only OTLP export; no hosted ingest path or ingest key support

## Install

1. Add the plugin package to OpenCode config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-everr-monitor"]
}
```

2. Create a plugin config file with the Everr local OTLP endpoint:

```json
{
  "otlpEndpoint": "<otlp-url-from-everr-local-status>",
  "recordInputs": false,
  "recordOutputs": false,
  "enableMetrics": true
}
```

3. Save that file as one of:

- `.opencode/everr-monitor.json`
- `.opencode/everr-monitor.jsonc`
- `.opencode/opencode-everr-monitor.json`
- `.opencode/opencode-everr-monitor.jsonc`
- `~/.config/opencode/everr-monitor.json`
- `~/.config/opencode/everr-monitor.jsonc`

Restart OpenCode after installation.

## Config Resolution Order

The plugin looks for config in this order:

1. `OPENCODE_EVERR_CONFIG` (explicit file path)
2. Project `.opencode/`
3. `OPENCODE_CONFIG_DIR`
4. Directory of `OPENCODE_CONFIG`
5. Platform defaults:
   - `~/.config/opencode`
   - `~/Library/Application Support/opencode`
   - `~/AppData/Roaming/opencode`

If no config file exists, environment overrides are still supported:

- `OPENCODE_EVERR_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_ENDPOINT`)
- `OPENCODE_EVERR_RECORD_INPUTS`
- `OPENCODE_EVERR_RECORD_OUTPUTS`
- `OPENCODE_EVERR_MAX_ATTRIBUTE_LENGTH`
- `OPENCODE_EVERR_DIAGNOSTICS`
- `OPENCODE_EVERR_FLUSH_TIMEOUT_MS`
- `OPENCODE_EVERR_ENABLE_METRICS`
- `OPENCODE_EVERR_INCLUDE_SESSION_EVENTS`
- `OPENCODE_EVERR_INCLUDE_MESSAGE_USAGE_SPANS`
- `OPENCODE_EVERR_TAGS` (format: `key:value,key:value`)
- `OPENCODE_EVERR_ENVIRONMENT`
- `OPENCODE_EVERR_SERVICE_VERSION`

## Config Reference

```ts
type PluginConfig = {
  otlpEndpoint: string;
  environment?: string; // default "development"
  serviceVersion?: string;
  diagnostics?: boolean; // default false
  flushTimeoutMs?: number; // default 5000, 1000..60000
  agentName?: string;
  projectName?: string;
  recordInputs?: boolean; // default false
  recordOutputs?: boolean; // default false
  maxAttributeLength?: number; // default 12000
  includeMessageUsageSpans?: boolean; // default true
  includeSessionEvents?: boolean; // default true
  enableMetrics?: boolean; // default false
  tags?: Record<string, string>; // custom attributes on spans/logs/metrics
};
```

## Signals

### Traces

| Span | Emitted |
|------|---------|
| `opencode.session` | Session lifecycle |
| `opencode.tool.execute` | Tool execution |
| `opencode.model.request` | Completed assistant message usage |

### Logs

| Body | Emitted |
|------|---------|
| `opencode.session.error` | `session.error` events |
| `opencode.tool.execute.failed` | Tool output that indicates an error |

### Metrics

When `enableMetrics: true`, the plugin emits:

| Metric | Type | Unit | Emitted |
|--------|------|------|---------|
| `gen_ai.client.token.usage` | histogram | `{token}` | Per assistant message, tagged by token type |
| `gen_ai.client.response.duration` | histogram | `ms` | Per assistant message response time |
| `gen_ai.client.tool.execution` | counter | `1` | Per tool execution, tagged with status |

Metric attributes are bounded to avoid high-cardinality series: agent name, project name, model, provider, tool name, token type, status, and custom `tags`.

## Privacy

Prompt, response, tool input, and tool output recording are disabled by default. When `recordInputs` or `recordOutputs` are enabled, payloads are redacted and truncated before being attached to span attributes or logs.

The redactor removes common credential fields such as API keys, tokens, secrets, passwords, authorization headers, cookies, and session material.

## Local Development

```bash
npm install
npm run typecheck
npm run build
```

## Local Validation

After exercising an OpenCode session, verify fresh telemetry:

```bash
everr local query "
SELECT Timestamp, ServiceName, SpanName, StatusCode, TraceId
FROM traces
WHERE Timestamp > now() - INTERVAL 10 MINUTE
  AND ServiceName = 'opencode-everr-monitor'
ORDER BY Timestamp DESC
LIMIT 20
"
```

For error logs:

```bash
everr local query "
SELECT Timestamp, ServiceName, SeverityText, Body, LogAttributes, TraceId
FROM logs
WHERE Timestamp > now() - INTERVAL 10 MINUTE
  AND ServiceName = 'opencode-everr-monitor'
ORDER BY Timestamp DESC
LIMIT 20
"
```

## Notes

- The plugin is local-only and does not support hosted Everr ingest.
- The stable OpenTelemetry `service.name` is `opencode-everr-monitor`.
- Telemetry flushes on `session.idle`, `session.deleted`, and `session.error`.

## License

MIT
