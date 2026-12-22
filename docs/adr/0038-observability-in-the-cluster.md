# 0038 — Observability in the cluster

Date: 2026-12-22 Status: accepted

## Context

Since step 4 every process logs JSON lines to stdout, serves `/metrics` and sends its spans over
OTLP; one container of compose, `lgtm`, keeps and shows all three (ADR 0024). In the cluster only
the spans arrived there. Nobody read the lines and the metrics of the pods (ADR 0030), and the
metrics and the access log of Envoy were read by nobody at all (ADR 0031).

A cluster asks for more than another address:

- a pod has a name and an address that change at every rollout, and its number changes by itself
  (ADR 0036): a list of targets is wrong the minute it is written;
- "which copy" and "on which node" are questions now, for every line, number and span;
- `lgtm` keeps what it gets with no limit of time. Step 6 will put load on it.

## Decision

**A stack of its own in the cluster** (`k8s/overlays/local/observability`, namespace
`observability`), a component each, plain manifests, the versions pinned. `pnpm k8s:deploy`
applies it before the stores and waits for it before the processes. `lgtm` of compose stays what
it was for `pnpm dev` and the `app` profile, and the cluster no longer needs it.

| Component               | What                                                            |
| ----------------------- | --------------------------------------------------------------- |
| OpenTelemetry Collector | takes the spans of the processes, hands them to Tempo           |
| Tempo                   | the traces, 7 days                                              |
| Alloy, one on a node    | reads the log files of the pods of its node, pushes to Loki     |
| Loki                    | the lines, 7 days                                               |
| Prometheus              | finds the pods, the kubelets and the exporters, 35 days         |
| kube-state-metrics      | copies, restarts, requests, limits, autoscalers, as metrics     |
| Grafana                 | the same dashboards and alert as in compose, no disk of its own |

- **The dashboards, the rules and the alert are the files compose mounts**
  (`devtools/observability`, a `kustomization.yaml` beside them makes the ConfigMaps). The names of
  the metrics, of the labels and of the data sources are the same in both, so there is one copy.
- **Logs are read from the files of the node** (`/var/log/pods`), by an agent on every node our
  pods may stand on. A process writes to stdout and knows nothing of it. The agent asks the API
  server which pods are on its own node, and nothing else.
- **`k8s_pod_name` and `k8s_node_name` are structured metadata in Loki, not labels.** The one
  label stays `service_name` (ADR 0026): a pod has a new name at every rollout, and each value of a
  label is a stream.
- **Prometheus finds its targets** (`kubernetes_sd_configs`): every pod of ours with a port called
  `metrics`. A copy an autoscaler adds is read by itself. `pod` and `node` are labels here: a
  series belongs to a process anyway.
- **A span is told its pod by its own process.** Kubernetes gives the pod its name and its node as
  variables (Downward API), `pod-defaults` puts them into `OTEL_RESOURCE_ATTRIBUTES`, and the SDK
  reads that. No service changed.
- **The stores and the way in are read too**: RabbitMQ, the exporters CloudNativePG and its poolers
  have, a chosen few metrics of Envoy, and the access log of Envoy as JSON, in Loki beside our
  lines (`oms-gateway`) and with their `correlationId`. Three metrics of CloudNativePG get the names
  `postgres-exporter` gives them in compose.
- **CPU and memory come from the kubelets** (`/metrics/resource`), what metrics-server reads for
  the autoscaler.
- **Everything has an end.** Metrics are kept for 35 days, more than the 30 the error budget looks
  back (ADR 0028), and never more than 6 GB. Lines and traces are kept for 7 days, the same for
  both: the button of a line leads somewhere for as long as there is a line. Loki and Tempo have no
  limit of their size, so they have one of their rate (below).
- **Grafana is reached by `pnpm k8s:grafana`**, a port forward to 3001, not by a route of the
  Gateway: whoever reaches it is its administrator.
- **The exceptions are named** (`k8s:check`): Alloy is the one container that runs as root, with no
  capability and a read-only root, because the log files belong to root; Alloy, Prometheus and
  kube-state-metrics are the three that have a token of the API server, to look and not to change,
  and none of them may read a secret.

## Considered

- **`lgtm` as one pod**: the least work, and one container for six programs: no limit per
  program, no retention without files mounted over its own, and killed as one when one of them
  takes too much. ADR 0024 left the split for when that gets in the way.
- **kube-prometheus-stack** (Prometheus Operator): discovery by `ServiceMonitor`, dozens of
  dashboards and alerts, and a second format for the rules `promtool` tests here. Too much to read
  for five processes.
- **The Collector on every node** (`filelog` and `k8sattributes`) instead of Alloy: one agent for
  everything, and a configuration of the log fields other than the one compose has.
- **Logs through the API server** (`loki.source.kubernetes`): no root and no path of the node, but
  every line goes through the API server, and the lines of a pod that is gone are gone with it.
- **Lines over OTLP from the process**: works in `pnpm dev`. A process that crashes does not send
  its last words, and in a cluster stdout is what everything else writes to.
- **`pod` as a label in Loki**: a stream per pod and rollout.
- **`k8sattributes` in the Collector** for the spans: finds the pod by the address of the sender,
  with a right to read every pod. The process knows it already.
- **`emptyDir.sizeLimit` as the limit of a store**: the pod is evicted at the limit, and
  everything it had is gone.
- **A volume with a size**: the volumes of kind are folders of the node, their size is not looked
  at.

## What it looks like

Measured on 2026-12-22: four nodes, 8 GB for WSL, everything deployed.

**One order**, found from its correlation id: 12 lines in Loki from the gateway, the api, the
worker, payments, inventory and notifications; one trace of 112 spans over the five processes; its
count in `orders_placed_total` and `orders_paid_total`. All of them with the pod and the node. The
trace was found by the id in a line, and the lines by the query behind the button of a span.

**A copy that is added**: 80 requests a second (`k8s:load`), the autoscaler went from two copies to
four, and both new ones were in the metrics within 15 s of its decision, with no change anywhere.

**The alert**: `fake-psp` stopped, one order a second. The first charges are given up after 126 s
(ADR 0020), the ratio falls at 240 s, the mail is in Mailpit at 331 s.

**What it is sent**:

| Traffic                    | Lines           | Spans            |
| -------------------------- | --------------- | ---------------- |
| nobody asks anything       | 50 B/s          | 0.5 KB/s         |
| one order, `place` to PAID | 20 lines, 11 KB | 150 spans, 67 KB |
| 80 requests a second       | 90 KB/s         | 470 KB/s         |
| the limit                  | 1 MB/s          | 2 MB/s           |
| on the disk                | a seventh of it | about half of it |

Nothing was refused or dropped. An hour at 80 requests a second is 1.7 GB of spans and 0.3 GB of
lines, and about 0.9 GB on the disk. Prometheus holds 3 900 series.

**Memory**: the stack 0.9 GB (Grafana 280 MB, the three Alloys 210, Tempo 140, Prometheus and Loki
100 each), idle and under load alike. The nodes together 5.9 GB idle, 6.5 at 80 requests a second.

## Consequences

- One place to look at for the cluster (`pnpm k8s:grafana`), another for `pnpm dev`. Both use port
  3001, one at a time.
- A new process is found by its port `metrics`; a new dashboard is a file and a line of a
  `kustomization.yaml`.
- A query of a shared dashboard may group by `pod` and `node` and never selects on them: under
  `pnpm dev` they are not there.
- The log pipeline is written twice, for Docker and for Kubernetes: a field that is added to one is
  added to the other.
- `cordon` of the node of the Postgres primary is seen here as a restart of `postgres-1` and a few
  seconds of 503: CloudNativePG moves the primary away from such a node.

## Known gaps

- **The rate limits stop a runaway, they do not keep the disk of a laptop**: at the limit for all
  of the seven days Tempo would have some 600 GB. At the traffic we make it is a few. The panel
  "Received per second" shows how fast it grows.
- One copy of each store, on one node: with the node its signals are away, and those of the
  meantime are lost once the buffers of Alloy and of the Collector are full.
- `fake-psp` and Mailpit are in compose, so their lines are not in this Loki. No agent runs on the
  control plane: nothing of ours does.
- Redis has no exporter. Its queues are measured by the worker.
- Whoever reaches a store inside the cluster may read and write it: no NetworkPolicy, no password
  (step 7).
- One alert, the one of ADR 0028. None for a pod that restarts, a node that is full or this stack
  itself.

## What step 6 starts from

- The api, the queues, the pools, the stores and the nodes on two dashboards, by copy.
- Prometheus reads and is not written to: if k6 is to push its numbers, it needs
  `--web.enable-remote-write-receiver`. How they get there is for the plan of 6.1.
- 2 MB/s of spans is about 350 requests a second of the mix of `k8s:load`, or 30 orders a second.
  Above it Tempo refuses, and the panel "Lost or refused per second" says so.
