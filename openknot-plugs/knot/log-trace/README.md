# Log trace

`@openknot-ts/log-trace` puts a `traceId` and a `spanId` in every log record that an execution writes, so one search finds everything that a request or message caused. It is optional, and needs no tracing SDK, collector or API key.

```ts
import { logTrace } from "@openknot-ts/log-trace";

export const application = defineApplication({ inputs, modules: [io, transport, http, logTrace] });
```

```text
2026-12-30 12:00:00.000 INFO  feed received   traceId=fcce9b592d571743a83e7cf3d8fa40bb spanId=201134837042ffde
2026-12-30 12:00:00.001 INFO  flights tracked  traceId=fcce9b592d571743a83e7cf3d8fa40bb spanId=28d8f2547adaddb0
```

- **`traceId`** is one for the whole flow: an exposure or listener, its handler, what it publishes and the listeners that receive it.
- **`spanId`** is one for each step, such as the command inside a listener.
- **Between applications** it travels as W3C `traceparent`: read from HTTP requests and RabbitMQ messages, and sent with the messages that are published. A valid incoming one is continued, with its sampling flag; `tracestate` is not carried. A trace that starts here is marked as not sampled, since nothing records it.
- **Outside an execution** there is no trace, so records such as `Starting application` have no IDs. Neither do records that bypass [`logger`](../../../openknot-capabilities/logging/README.md).

It implements the [tracing contract](../../../openknot-capabilities/tracing/README.md) and records nothing. To send spans to a backend, select [`provideOpenTelemetry()`](../../opentelemetry/opentelemetry-tracing/README.md) instead: it adds the same IDs to the logs. An application selects one of the two.
