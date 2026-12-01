# 0034 — The stores in the cluster

Date: 2026-12-01 Status: **draft** (5.5 is not finished: see "Left to do" at the end)

## Context

The processes run in the cluster (ADR 0030…0032), the databases, Redis and the broker in compose
behind `host.docker.internal`. Step 5.5 moves them in, and wants to see a failover: how many
errors a client gets, and whether the data agrees afterwards.

## Decision

- **`k8s/overlays/local/stores`**, applied before the migrations and waited for. A store belongs to
  the environment: elsewhere it may be one somebody else runs. Mailpit, fake-psp and `lgtm` stay in
  compose.
- **Postgres by CloudNativePG 1.30.2.** `postgres` (the api): three instances, a node each,
  `synchronous: any 1`, `dataDurability: required`, `failoverQuorum`. `postgres-payments`,
  `-inventory`, `-notifications`: one instance each. The owner is no superuser; `*_app` is a
  `DatabaseRole`, there before the migrations, which may not create roles.
- **PgBouncer is a `Pooler`**, `pgbouncer` (primary) and `pgbouncer-ro` (replicas), two pods each on
  two nodes, spread by `cnpg.io/poolerName`: the operator overwrites `app.kubernetes.io/name`. It
  looks passwords up in the database, so "the owner never goes through it" is a rule of
  `k8s:check`.
- **Redis is a StatefulSet of one**, AOF on a disk, `noeviction`. Not for the cache: BullMQ keeps
  the cron schedules there, and they are registered at the boot of the worker only.
- **RabbitMQ by its operator 2.23.3** (needs cert-manager), three nodes. A deploy waits for all
  three, because a quorum queue gets its copies when it is declared, and checks that every queue
  has three.
- **Two copies of the CloudNativePG operator, on two nodes**: one, on the node that died with the
  primary, would be five minutes with no failover.
- The data starts empty (`pnpm k8s:seed`). `k8s:down` deletes it.

Versions on Kubernetes 1.37: CloudNativePG calls it tested and not supported, cert-manager 1.21
names up to 1.36. Nothing failed.

## What it looks like

`pnpm k8s:failover`: two orders a second, created and placed, and five reads. A failed write is
sent again with the same `Idempotency-Key`. **In every run: 0 lost, 0 done twice, 0 charged twice,
0 charged and not paid.** The primary was lost after 10 s.

| What was lost                      | Runs | New primary after | Write errors     | Until (s of the run) |
| ---------------------------------- | ---- | ----------------- | ---------------- | -------------------- |
| pod, gently, defaults              | 1    | 184 s             | 530              | 222                  |
| pod, `--force`, defaults           | 2    | 21 s              | 1407, 2007       | 72, 114              |
| the same, `server_login_retry: 1`  | 3    | 21–22 s           | 498, 530, 348    | 48, 60, 44           |
| the same, and the two below        | 3    | 4–5 s             | 29, 31, 37       | 17, 16, 17           |
| pod, gently, all of it             | 3    | 4–6 s             | 29, 64, 24       | 17, 24, 20           |
| switchover, all of it              | 3    | 4–5 s             | 21, 37, 93       | 17, 17, 20           |
| **node**, no limit in our pool     | 1    | 70 s              | 15 348           | 425                  |
| node, with the limit (ERR-003)     | 1    | 74 s              | 1939             | 119                  |
| node, and a TCP limit in PgBouncer | 3    | 67–72 s           | 1870, 3070, 1711 | 172, 205, 162        |
| node, and the poolers on two nodes | 1    | 71 s              | 4091             | 249                  |
| pod of RabbitMQ, `--force`         | 1    | —                 | 0                | —                    |
| pod of Redis, gently               | 2    | —                 | 0 (slower)       | —                    |

The client of the first six rows and of the first node run sent again after 500 ms whatever it was
told; from the second node run on it waits as `Retry-After` says. Those numbers do not compare.

What was found, and what was changed for it:

- **`server_login_retry` of PgBouncer is 15 s**: every client is refused that long after a failure,
  with the new primary there. Now 1 s.
- **`smartShutdownTimeout` is 180 s**: a primary that is told to stop waits for its sessions to end,
  and a pooler never ends one. Now 0.
- **`wal_retrieve_retry_interval` is 5 s**: the second replica found the new primary 7 s after the
  promotion, and no commit is acknowledged before. Now 500 ms. The two were changed together: how
  much is whose is not known. `--force` with the second one is an orderly stop, not a crash: the
  lease (15 s) is given back.
- **A killed node** is 40–50 s until Kubernetes calls it lost, and the lease of 15 s.
- **Our pool waited without a limit** for a statement sent to a machine that is gone: a place of the
  pool each, for a quarter of an hour. `pool.limits.ts` in the four services.
- **ioredis waits 10 s for a connection**: a restart of Redis of 4 s was 10 s in which every read
  waited 500 ms. Now 1 s (CCH-007).
- **The TCP limits of PgBouncer** (`tcp_user_timeout` and the rest) showed no effect and were taken
  out.

## Consequences

- A statement that gets no byte back for 15 s is cut: long work is done in batches.
- A 503 of a write may be a write that was done: only the `Idempotency-Key` makes a repetition safe.
- With two nodes of three away the api writes nothing and the queues stand. That is `required` and
  the majority.

## Known gaps

- **A burst of writes blocks the pool of the api against itself**, on a healthy cluster too: 40
  `POST /orders` at once are 30 × 201 and 10 × 503, 80 are 21 and 59. The request holds the
  transaction of its `Idempotency-Key` and asks the same pool for a second connection
  (`findSnapshots`, `getWorkspaceTerms` through `READ_DB`). It is older than this step, and it is
  what makes the recovery after a node long. To decide before 6.3: read through `txHost.tx`, read
  before the transaction, or another pool for the reads.
- A transaction that ran into its own 5 s (`P2028`, expired) is still a 500: one to three a
  failover.
- One instance of the smaller databases, one worker: with their node they wait.
- No backup and no PITR: a replica keeps no copy of what was deleted.
- The password of the broker is in a manifest, dev-only as the others.

## Left to do

1. Measure: RabbitMQ twice more, Redis, `payments` three times each; the node again once or twice
   with the configuration as it is. Commit latency of `synchronous_commit` on and local
   (`pgbench`: write the script to `/controller` or stdin, the root is read-only).
2. `k8s:stop` and `k8s:up`: is the data there.
3. `pnpm k8s:infra` (mailpit, lgtm, fake-psp only); README → Kubernetes (the stores, seed,
   failover, what to look at; `docker compose stop postgres` there is out of date);
   `architecture.md` (lines about compose and `host.docker.internal`, the gap above);
   `CLAUDE.md` (the gotchas about the stores); ROADMAP `[x]` 5.5 and the gap in 6.3;
   `conventions-backlog.md`: the limits of the pool.
4. `pnpm lint && pnpm typecheck && pnpm test`, the e2e suites, `pnpm k8s:check`, `pnpm test:system`
   once: compose has to have stayed as it was. One e2e run of the api ended before its first test,
   beside the running cluster; the next was green. The cause was not seen.
5. Show it live.
