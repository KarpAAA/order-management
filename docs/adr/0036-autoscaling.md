# 0036 — Autoscaling

Date: 2026-12-03 Status: accepted

## Context

The number of copies of every process was a line of the overlay (ADR 0030): two of the api and of
payments, one of the rest, at any load. Step 5.6 wants the cluster to change it: more copies when
there is more work, fewer when there is less.

Work shows in two ways here. The api computes: a request is JSON, validation, a token, a query,
an answer, and more requests are more CPU. payments and notifications wait: on the provider, on
the mail server. A copy of payments with a full queue in front of it uses 10m of CPU.

## Decision

- **metrics-server 0.9.1 and KEDA 2.21.1**, installed by `pnpm k8s:up` from their releases
  (`devtools/k8s/autoscaling.mjs`). metrics-server is told to trust the kubelets of kind, which
  sign their own certificates. KEDA names Kubernetes 1.36 as the newest it was tested with; ours is
  1.37 (ADR 0029), as with CloudNativePG and cert-manager (ADR 0034). Nothing failed.
- **The api: a HorizontalPodAutoscaler on CPU**, 70 % of `requests.cpu`, 2 to 4 copies
  (`k8s/base/api/autoscaler.yaml`).
  - `requests.cpu` was 100m, set for the scheduler alone; the autoscaler measures in shares of it,
    and a copy at 20 requests a second uses 210–275m. 70 % of 100m would have scaled the api on
    any traffic. Now 500m: the CPU of a copy that answers 20–30 a second, and 70 % of it, 350m, is
    where a copy is busy and has room for the half minute until another is there.
  - At least 2: one copy of the only way in is a node away from none.
  - At most 4: what is behind it does not grow. PgBouncer has 20 connections to the primary,
    whatever the number of clients; a copy is ten clients more and up to 512 MiB of one machine.
- **payments and notifications: KEDA on the length of their queue**
  (`k8s/base/payments/autoscaler.yaml`, `…/notifications/autoscaler.yaml`).
  - Counted by the management API (`protocol: http`), which counts the messages a copy holds and
    has not settled too. By AMQP only the ready ones are counted: two busy copies would look like
    an empty queue.
  - Ten messages a copy, its `RABBITMQ_PREFETCH`: a copy that holds that many is busy
    (`k8s:check`).
  - Never none: the relay of the outbox of payments runs in its process, and the readiness of both
    is their consumer (ADR 0032). payments keeps its two, notifications one.
  - **At most 3.** A queue that grows may be a provider that is down, and more copies only call
    it more, each with a circuit breaker of its own (ADR 0020). The ceiling is what keeps the
    harm small.
  - KEDA reaches the broker by `TriggerAuthentication` `rabbitmq` of the overlay and a secret
    beside it, by its whole name: KEDA runs in its own namespace.
- **No autoscaler for the worker and inventory, none on BullMQ.**
  - The BullMQ queues carry the ticks of the cron schedulers: their length is always about none.
  - The worker handles its broker messages in milliseconds, and its relay of the outbox runs in one
    copy at a time (`pg_try_advisory_xact_lock`): a second copy would wait for the lock.
  - inventory reserves the stock of one product under the lock of its row (`docs/perf/3.6`):
    copies of a hot product wait for each other.
- **A number of copies is the autoscaler's or the manifest's, never both.** A Deployment that an
  autoscaler counts has no `replicas` in the overlay (`k8s:check`): `apply` would set it back at
  every deploy, under whatever load there is. `apply` also deletes a field it applied before and no
  longer finds: the first deploy without the line would set the copies to one. `k8s:deploy` takes
  the field out of what `apply` remembers before it applies (`handOver()`).
- **The api may take 512 MiB** (was 384). Found under load: a login hashes with argon2id, 64 MiB a
  hash, in the four threads of libuv. A copy uses about 200 MiB, and four logins at once took it
  past its limit.

## Considered

- **A target in millicores** (`AverageValue: 350m`) instead of a share of the request: the two
  numbers would be independent. A share is what the documentation and the tools assume, and with a
  request that is measured the two say the same.
- **KEDA for the worker and inventory as well, and on BullMQ as the roadmap names it.** Safe, and
  it would scale nothing: see above.
- **Scaling to none**, which KEDA is for: the outbox of payments would wait for the next command,
  and the first message after a quiet hour for a boot.
- **Fewer copies while the provider is down**: `scalingModifiers` of KEDA over the state of the
  breaker, which payments reports (`circuit_breaker_state`). It needs a Prometheus that reads the
  pods; the one there is (`lgtm`) reads compose (5.8). The ceiling stands in for it.
- **The `pollingInterval` of KEDA**: it matters only for a minimum of none. With one or more the
  HPA asks the metric itself, every 15 s.

## What it looks like

**The api**, `pnpm k8s:load` at 80 requests a second for 120 s, 2 copies to begin with:

| s   | CPU of the request | Copies                  |
| --- | ------------------ | ----------------------- |
| 0   | 3 %                | 2                       |
| 41  | 148 %              | 2, 4 decided (5 wanted) |
| 52  | 148 %              | 4 ready                 |
| 86  | 78 %               | 4                       |
| 103 | 66–74 %            | 4                       |

- 41 s before the autoscaler saw the load: metrics-server averages a window and is asked every
  15 s. The new copies were ready 11 s later. Until then p95 was 1 s; the run ended with p50 32 ms.
- 9601 requests, 1 error: a 503 of Envoy (`UC`, the api closed the connection before its answer)
  from an old copy at the peak, not from a new one. The same `UC` came back under 16 clients, from
  copies that were killed: that is how the limit of memory was found.
- Back to 2 copies five minutes after the load, one at a time (4 → 3 → 2).

**payments**, orders from six clients while the provider answers in 1.3 s. With the prefetch of 10
two copies keep up with what this machine can place (the queue was never above 19): for the run
`RABBITMQ_PREFETCH` was 2 and the target 2, then both were put back.

| s           | In the queue (held)                        | Copies                |
| ----------- | ------------------------------------------ | --------------------- |
| 0           | 0                                          | 2                     |
| 18          | 50 (4)                                     | 3 decided (25 wanted) |
| 38          | 107 (6)                                    | 3 ready               |
| 150         | the provider at 200 ms again: empty in 2 s | 3                     |
| 150 + 5 min | 0                                          | 2                     |

- The ceiling held: 107 messages would have been 54 copies.
- KEDA read the queue every 15 s; the new copy was ready 20 s after the decision.

**The machine**: every node of kind sees all six processors and 8 GB (`kubectl top nodes` gives
the share of six), and the scheduler believes there are 18. A copy more is a copy that shares the
same six: at 80 requests a second four copies took 66–78 % each.

## Consequences

- A new process that is scaled has no `replicas` in the overlay, and its container has the
  request its target is a share of (`k8s:check`).
- `requests.cpu` of the api is a measure now, not only a place on a node: a change of what a
  request costs is a change of when the api scales. Measure again with `k8s:load` and
  `kubectl top pods`.
- A rollout of the api is also load: a copy that boots uses CPU, and the autoscaler counts it
  after the copy is ready.
- The scale-down of a copy is a stop as in a rolling update: `preStop`, drain (ADR 0032), and the
  messages a consumer holds go back to its queue.

## Known gaps

- **Four logins at once still take 256 MiB of one copy.** The limit makes room for them; the cost
  of a hash (argon2id with its defaults, 64 MiB) was not chosen, and nothing limits how many
  logins wait for the four threads.
- More copies are not more throughput on one machine: the step 6 measures where it stops.
- The autoscaler of payments does not know that the provider is down; the ceiling limits what it
  does about it.
- `RABBITMQ_PREFETCH` and the target of a queue are one number in two places, held together by
  `k8s:check` only.

## What 5.7 starts from

- Copies whose number changes, and nothing that says where they stand: after the first scale-up
  two of four copies of the api were on one node.
