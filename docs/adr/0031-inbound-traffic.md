# 0031 — Inbound traffic through the Gateway API

Date: 2026-12-01 Status: accepted

## Context

The only way into the cluster is `kubectl port-forward` (ADR 0030). It picks one pod and holds
it: nothing is shared out, and a rolling update cannot be watched from outside. A Service
balances connections, not requests, so a client that keeps its connection would not be shared
out by it either. Something that reads HTTP has to stand in front.

## Decision

- **Gateway API, implemented by Envoy Gateway 1.10.0**, the release whose matrix names our
  Kubernetes (1.37). Its manifest brings the CRDs; `pnpm k8s:up` applies it, from the release
  on GitHub by its version.
- **One Gateway, `public`, in `overlays/local/platform`**: it belongs to the environment. It
  takes routes of its own namespace only. The **HTTPRoute of the api is in `base`**, beside its
  Service: what is public is a property of the service.
- **Only `/v1` is open.** Swagger, the queue board and what else the process will serve (the
  probes of 5.3) get a 404 from Envoy and never reach a pod. `k8s:check` has the list.
- **No retries in the proxy.** A `POST` sent twice is safe with an `Idempotency-Key` only, and
  two routes have one (ADR 0018).
- **Two copies of Envoy**: every request goes through it.
- **LoadBalancer by cloud-provider-kind 0.12.0**, as a container (`oms-cloud-provider`) that
  `k8s:up` starts and `k8s:stop` removes. Its own Gateway implementation is switched off. The
  port on the host is another at every start: `pnpm k8s:url` prints the address.
- **`TRUST_PROXY_HOPS`** in the api, 0 by default and 1 in the cluster: Envoy is the only thing
  on the way that adds to `X-Forwarded-For`. The number is exact on purpose: one too many, and
  a caller writes the address it is logged with.
- **`pnpm k8s:load`**: a steady stream through the Gateway that tells what each request got and
  which pod answered, by the metrics of the pods.

## Considered

- **Ingress with ingress-nginx**: no longer maintained, and everything past host and path is an
  annotation of one controller.
- **Traefik**: fits as well. Envoy Gateway is the Gateway API and nothing beside it.
- **NodePort and `extraPortMappings`**: a fixed port and no extra process, but no LoadBalancer:
  the step wants to see who answers such a request. And a new cluster.
- **MetalLB**: gives an address of the Docker network, which Windows cannot reach.

## What it looks like

- The path: the port on the host → the container of the load balancer → a NodePort → a pod of
  Envoy → **the address of a pod of the api**. Envoy takes the list of pods from the
  EndpointSlice and does not use the ClusterIP.
- 40 requests a second on kept connections, 12 s: 241 and 240 to the two pods. Through
  `kubectl port-forward`: 1001 of 1001 to one.
- `/docs`, `/admin/queues`, `/` and `/health/live` are 404 of Envoy; `/v1/me` is 401 of the api.
- A refused login with `X-Forwarded-For: 8.8.8.8` was logged with `10.244.1.5` (a pod of Envoy)
  before `TRUST_PROXY_HOPS`, and after it with `192.168.32.8`: the load balancer. Not the
  forged one, and not the real one either: the load balancer opens a connection of its own.
- With the controller of Envoy Gateway scaled to nothing, 400 requests of 400 were answered:
  it configures the proxies and carries no traffic. While no pod changes: with a node gone the
  proxies kept the address of a pod that was gone (ADR 0037), and it has two copies since.
- Ten orders through the Gateway: ten `PAID`.
- The machine gives about 60 requests a second with a p95 under 100 ms; at 100 the requests
  queue up (p50 1.3 s). `k8s:load` sends 40.
- A rolling update of the api, with no probes yet (the images of ADR 0030 but one commit), three
  times at 40 a second: **68, 76 and 70 answers 503**, every one in the first three seconds of a
  new pod, which is called ready before it listens. None when an old pod leaves: it ignores
  SIGTERM and works on for its 30 s, long after Envoy has stopped sending to it.

## Consequences

- A new public path is a rule of an HTTPRoute and a line in `PUBLIC_PATHS` of `check.mjs`.
- A new process that is called from outside is an HTTPRoute beside its Service.
- The schemas of the CRDs come from a catalog on GitHub, pinned by its commit: `k8s:check` needs
  the network.
- An upgrade of Kubernetes looks at the matrix of Envoy Gateway first.

## Known gaps

- The load balancer publishes its ports on every address of the machine, as compose does: the
  flag of cloud-provider-kind takes no address.
- No TLS: a listener with a certificate is not needed to see the mechanism.
- The address in the log is the load balancer's. A real one keeps the address of the client, or
  sends it by the PROXY protocol.
- The metrics and the access log of Envoy are read by nobody (5.8). (Closed: ADR 0038.)

## What 5.3 starts from

- A way to see a rolling update as a client does (`pnpm k8s:load -- --restart`), and what it
  costs today.
