# 0037 — Placement over the nodes

Date: 2026-12-03 Status: accepted

## Context

The scheduler places a pod where there is room, and spreads the copies of one process only by
its own default (ADR 0030, Known gaps). After the first scale-up of the api two of its four copies
were on one node, and earlier both of its two (ADR 0036). A node that is gone takes such a pair
with it.

A node that is gone is also slow to be noticed:

- it is called `NotReady` 40–50 s after it stopped answering;
- its pods are evicted 300 s after that, the default of every pod. Until then a copy of one is
  missing, and nothing starts another;
- Envoy keeps sending to an address of that node until its pod is called not ready, and a
  request sent there waits 10 s for a connection. ADR 0034 saw 503 of Envoy for a minute after
  the database was back.

A node is also emptied on purpose (`kubectl drain`, an upgrade). Nothing said how many copies of
a process may leave at once.

## Decision

- **The copies of a process are spread over the nodes**, by a patch of `pod-defaults` for every
  Deployment (`k8s/components/pod-defaults/placement.yaml`).
  - `topologySpreadConstraints` on `kubernetes.io/hostname`, `maxSkew: 1`,
    `whenUnsatisfiable: DoNotSchedule`: as even as the nodes allow, one apart at most. More
    copies than nodes are allowed (the api may have four), a pile is not.
  - `matchLabelKeys: [app.kubernetes.io/name, pod-template-hash]`: one patch serves every
    Deployment, since the name comes from the pod, and the old copies of a rolling update are not
    counted against the new ones.
  - `nodeTaintsPolicy: Honor`: a node that is gone has a taint our pods do not bear, and is not
    counted. Without it the replacement could not be placed: the empty node would make the skew.
- **30 s on a node that is gone, not 300**: `tolerations` for `node.kubernetes.io/unreachable` and
  `not-ready`, `NoExecute`, `tolerationSeconds: 30`, in the same patch. Our processes keep nothing
  on a node; a copy started elsewhere for a node that comes back costs a boot.
- **A PodDisruptionBudget for a process of at least two copies**: the api and payments,
  `maxUnavailable: 1` (`k8s/base/*/disruption.yaml`). A drain takes one copy at a time, and the
  next when its successor is ready. A process of one copy has none: `minAvailable: 1` would forbid
  a drain of its node for good, and `maxUnavailable: 1` says nothing.
- **Envoy does not wait for the list to change** (`k8s/base/api/traffic.yaml`, a
  `BackendTrafficPolicy` of the HTTPRoute `api`):
  - a connection is given 1 s, not 10: inside the cluster it is made in a millisecond;
  - an address that fails to connect once is out of the list for 10 s, longer each time it fails
    again (passive health check). The status of an answer takes no copy out
    (`consecutive5XxErrors: 0`): a database that is gone answers 503 from every copy. Never more
    than half are out;
  - a request that never reached a copy (`connect-failure`, `refused-stream`,
    `reset-before-request`) is sent to another, once. Nothing of it was done, so it is safe for a
    `POST` with no `Idempotency-Key`. Never on a status or a reset after the request went out
    (`k8s:check`).
- **Two controllers of Envoy Gateway and two proxies, on two nodes.**
  - The controller is a patch after its release (`devtools/k8s/addons.mjs`). Every copy serves
    the proxies, and one leads.
  - The proxies get the same spread and tolerations in the `EnvoyProxy` of the platform.
  - Found by the first stop of a node (below): the one controller was on it, and ADR 0031 had
    measured that it carries no traffic, which holds only while no pod changes.

## Considered

- **`requiredDuringScheduling` anti-affinity**, as the stores have it (ADR 0034): no more copies
  than nodes, and a rolling update with `maxSurge: 1` on three nodes with three copies has nowhere
  to put the fourth. A store has a fixed number of copies; a process does not.
- **`preferred` anti-affinity**: a weight among others. The scheduler may still make a pile when
  the other nodes score better.
- **`whenUnsatisfiable: ScheduleAnyway`**: the spread would only be a wish. With
  `nodeTaintsPolicy: Honor` the hard rule did not block a replacement (measured).
- **A shorter toleration** (0–10 s): a node that misses its heartbeats for 40 s is already called
  gone. 30 s more lets a node that is back in a moment keep its pods.
- **A descheduler**, which moves pods back once a node returns: not installed (Known gaps).
- **Active health checks of Envoy**: a second readiness probe from every proxy. The passive check
  sees the failures of real requests, and the readiness of the pod stays the one source.
- **A retry on `5xx`, `gateway-error` or `reset`**: a copy may have done the request.

## What it looks like

All runs at 40 requests a second (`k8s:load`), three nodes, the api at two copies.

**Spread**: four copies of the api after a deploy were 1-1-2 over the three nodes. Before it:
both copies on one node, and two of four after the first scale-up.

**Drain** (`kubectl drain oms-worker2`, our pods, with the budget, before the policy of Envoy): the
node was empty in 6 s, and its copies of the api, payments and the worker started elsewhere in the
same second.

| Requests | Errors | p50   | p95    | max   |
| -------- | ------ | ----- | ------ | ----- |
| 3000     | 0      | 19 ms | 760 ms | 2.7 s |

**Stop of a node** (`docker stop oms-worker`), with a copy of the api on it, 150–180 s of load:

|                                 | Errors of all | When                     | The replacement of the api  |
| ------------------------------- | ------------- | ------------------------ | --------------------------- |
| Spread and 30 s, one controller | 4353 of 7201  | from the stop to the end | ready at 86 s, sent nothing |
| + the policy, two controllers   | 62 of 6000    | the first 4 s, then 1    | ready at 95 s               |

- The first run: the controller of Envoy Gateway was on that node. The proxies kept the address
  of the copy that was gone and never heard of its successor: half the requests waited 10 s for a
  connection (p50 11.9 s), to the end of the run.
- The second: 38 connections reset and 23 × 503 in the first four seconds, the requests that were
  under way on the proxy and the copy of that node. Then the other copy took everything for 95 s
  (p95 1.9 s), and one 503 at 57 s.
- The node was called gone at about 50 s; its pods were replaced 30 s later.
- The node back: everything ready in 58 s, and none of the copies went back to it.

## Consequences

- A new Deployment gets the spread and the tolerations from `pod-defaults`; `k8s:check` asks for
  both on every one.
- A process whose fewest copies are two or more (its autoscaler's minimum, or its number) has a
  budget whose selector finds its pods, and one of one copy has none (`k8s:check`).
- A policy of Envoy that sends again does so only on the failure of a connection (`k8s:check`).
- The controller of Envoy Gateway is part of the way in when a pod changes: two copies.
- After a node returns, the copies stay where they are until the next rollout or scale.

## Known gaps

- **Nothing moves the copies back** once a node returns: no descheduler. After the stop the node
  that came back had none of our processes.
- **The controllers of one copy** (the operator and the admission of KEDA, the cainjector of
  cert-manager, metrics-server) keep the 300 s of their release. While they are gone, no
  autoscaler changes a number.
- **The stores of one instance wait for their node**: `notifications` was not ready for as long as
  its database was on the stopped node. One instance, as ADR 0034 decided.
- **What is under way on the node is lost**: a connection reset, or a 503. Only an
  `Idempotency-Key` makes a repetition safe.
- A process of one copy (worker, inventory, notifications) is gone for about 80 s with its node.
- A node of kind is a container on this machine: a stop is measured, a network that splits the
  nodes is not.
