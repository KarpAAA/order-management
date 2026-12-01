# 0032 — Probes and graceful shutdown

Date: 2026-12-01 Status: accepted

## Context

A pod was Ready when its process had started, not when it could work, and a rolling update of
the api cost a client 68–76 answers 503 (ADR 0031). A stop was a SIGKILL after 30 s: a process
that is PID 1 ignores a signal it has no handler for, and nobody called
`enableShutdownHooks()`.

## Decision

### Probes

- **`GET /health/live` and `GET /health/ready` in every process**, with `@nestjs/terminus`, in
  `infrastructure/health/`. The api answers on its own port; worker, payments, inventory and
  notifications get an HTTP port for the probes and nothing else (`HEALTH_PORT`). They are not
  in the log, the metrics, the traces or the OpenAPI document, and have no route (ADR 0031).
- **`live` asks nobody.** A restart of ours does not repair what is down elsewhere.
- **`ready` asks for what the process cannot work without**, and the entrypoint module lists it:
  - api: Postgres, the primary. The replica, the cache and the broker have a substitute;
  - worker: Postgres, Redis, RabbitMQ with every consumer started;
  - payments, inventory, notifications: Postgres, RabbitMQ with every consumer started.
- **The api has no connection to RabbitMQ any more.** It opened one, used it for nothing and did
  not boot without it. What it sends is a row of the outbox.
- Startup probe up to 90 s, liveness 3 × 10 s, readiness 2 × 5 s. A check of ours gives up after
  2 s, the kubelet after 3: the answer is ours to give.

### The end of a process

    preStop 5 s (the api only) → SIGTERM
      ready: 503; every answer says `Connection: close`
      onModuleDestroy        the entries stop and are waited for: consumers, BullMQ workers,
                             the relay, the timers
      dispose                the HTTP server, after its last answer
      onApplicationShutdown  the resources: Prisma, Redis, RabbitMQ, SMTP, /metrics
      the telemetry          exit

- **`runProcess`** (`infrastructure/lifecycle/`) in place of `app.enableShutdownHooks()`. It
  calls the same hooks. Nest ends by sending the signal to itself, which does nothing to PID 1;
  `useProcessExit` waits for no telemetry; neither has a limit. Ours is
  `SHUTDOWN_DRAIN_TIMEOUT_MS` (30 s), and it says what it cut off. The handlers are there before
  the boot begins.
- **`preStop + drain + 3 s of telemetry < terminationGracePeriodSeconds` (45 s)**: `k8s:check`.
- **The consumers are cancelled by us**: `close()` of `@golevelup/nestjs-rabbitmq` 9.1 cancels
  through `managedChannel`, which knows no consumer, because the library subscribes on the raw
  channel. It goes on taking messages while it waits.
- **`Connection: close` while draining** (`drain-connections.ts`). `server.close()` keeps the
  connections that are in use, and a client that always has a next request holds it open. The
  header ends the connection after a good answer; `return503OnClosing` would be an error.
- **The preload leaves the shutdown of the SDK under a global symbol**: it used to send its
  buffers on SIGTERM, at the beginning of the drain, and trace nothing after.
- **Rolling update with `maxSurge: 1`, `maxUnavailable: 0`.**

## Considered

- **`ready` of the api with Redis and RabbitMQ**, as `ops/health.md` and the roadmap say. They
  are shared: they go for every replica at once, and an API that could have worked with a part
  missing would be gone with it.
- **The probes on the server of `/metrics`**: no Express in the workers and nothing to exclude
  from anything. Not the convention, and the probe of the api would not touch the port its
  clients use.
- **`tini` as PID 1**: passes the signal on, and orders nothing.

## What it looks like

40 requests a second through the Gateway while every pod of the api is replaced
(`pnpm k8s:load -- --restart`):

| The api                                   | Errors per run   | Old pods gone after |
| ----------------------------------------- | ---------------- | ------------------- |
| before: no probes, SIGTERM ignored        | 68, 76, 70       | 61–62 s             |
| probes, leaves at once on SIGTERM         | 3, 16, 39        | 24–31 s             |
| probes and drain, no `preStop`            | 1, 4, 1, 3, 1, 0 | 24–42 s             |
| probes, `preStop` and drain (what we run) | 0, 0, 0, 0, 0, 0 | 24–52 s             |

- What we expected was wrong: the errors of the first row are all in the first three seconds of
  a **new** pod, and none when an old one leaves, because it worked on for its 30 s. The probes
  remove that row; they make the others.
- Not every error of the two rows in the middle is of the stop. Some were 500: a connection to
  PgBouncer through `host.docker.internal` that timed out while it was opened (`ETIMEDOUT`), in a
  pod that had not been told to stop. One was traced to that, 44 s before its SIGTERM. The
  others were not looked at.
- The api drains in 46–400 ms. The 5 s of `preStop` are what a stop costs.
- The workers, replaced one after the other under four orders a second: the old pods are gone
  after 17–30 s (46–62 before), with no redelivery and no order left waiting — and none before
  either. A message is handled in milliseconds: at this load a SIGKILL seldom meets one. That the
  order is kept is proven by the tests, not by this run.
- Prisma does not fail after `$disconnect()`: it opens new connections, which nobody closes. A
  stop in the wrong order is seen by that and by nothing else (HLT-040).
- Postgres stopped for 55 s: the api and the worker are not ready, no container restarts, and the
  api is ready again 20 s after the start. payments, inventory and notifications do not notice.
- **An API with no ready pod still gets requests.** Envoy Gateway hands Envoy a pod that is not
  ready as one that drains, and with less than half of them healthy Envoy ignores that (panic
  mode) and asks them all. The caller gets the answer of the api and not a 503 of Envoy. Another
  implementation of the Gateway API may refuse.
- RabbitMQ stopped: the api is ready and takes orders, **new pods of the api start**, the other
  four are not ready and do not restart. After its start all were ready in 12 s, and the five
  orders placed meanwhile were paid.
- A pod whose process did not start (a `NODE_OPTIONS` with a mistake) stopped the rollout, with
  both old pods at work.

## Consequences

- What a process takes work from is stopped in `onModuleDestroy`; what it works with is closed in
  `onApplicationShutdown`. A new runner or consumer, and a new client, follows that.
- What is cut off by the limit is not lost: the outbox, the inbox, the saga and the idempotency
  keys make a kill correct. A graceful stop makes it quiet.
- A new process lists its checks, its `health` port and nothing else: the probes are in
  `pod-defaults`.
- The system and contract tests wait for `healthy`: the list of queues is gone.

## Known gaps

- A relay pass is one transaction for a whole batch: with a slow broker it may take longer than
  the drain. It rolls back, and its messages are published again (at least once).
- A consumer that is reconnected during the drain would be started again by the library.
- `host.docker.internal` (5.5).
- The check of the database takes a connection of the pool of the process: a pool that is busy
  for 2 s is a process that is not ready.
