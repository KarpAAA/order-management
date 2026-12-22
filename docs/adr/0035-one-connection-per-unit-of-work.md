# 0035 — One connection per unit of work

Date: 2026-12-02 Status: accepted

## Context

A burst of writes made the api answer 503 with a healthy database (ADR 0034, measured in the
cluster): 40 `POST /orders` at once were 30 × 201 and 10 × 503, 80 were 21 and 59.

`POST /orders` and `…/place` run inside the transaction of their `Idempotency-Key` (ADR 0018),
which the interceptor opens before the use case. In it the use case reads another module through
its facade: the terms of the workspace and the products (`READ_DB`), and the translator of an
order event reads the address of its recipient (`PrismaService`). Both are root clients: each
read asks the pool for a second connection while the transaction holds the first. With ten
transactions open, ten connections are taken, their reads wait for an eleventh, and give up after
`CONNECT_TIMEOUT_MS`. The same in the worker: `inbox.once()` opens the transaction, the translator
reads.

The same wait is there one level down: PgBouncer gives a pool ten server connections, and a
client that holds one in a transaction waits for its own second one there too, for
`query_wait_timeout` (120 s).

## Decision

- **A read inside a transaction of the current scope is a read of that transaction.**
  `ReadSource.transaction()` gives it when one is open in CLS, and `READ_DB` forwards to it before
  it asks about the replica. Outside a transaction nothing changes: the replica for a `GET`, the
  primary for the rest.
- **The address of a recipient is read through `READ_DB`**, not `PrismaService`: it is read in
  the transaction of the event.
- A request, a message and a job hold one connection at a time. `ERR-004` runs the order to
  `PAID` with a pool of one (`test/database/one-connection.e2e-spec.ts`).

## Considered

- **Read before the transaction.** The conventions ask for it (`write-service.md`), and
  `CreateOrderService` was written so. But the transaction of the key opens above the use case
  (ADR 0018), and a translator reads inside the transaction by design (ADR 0019): neither can move.
- **A pool of its own for the reads.** The process would stop waiting for itself, and PgBouncer
  would not: ten server connections, taken by transactions whose reads wait behind them.
- **A larger pool.** The burst that blocks it is larger, nothing else.

## Consequences

- A read in a transaction sees what that transaction wrote: the trap of "`READ_DB` inside
  `@Transactional()` does not see its writes" is gone.
- The reads of a write are in its transaction, so it lasts their time longer. They were inside it
  already, waiting for a connection.
- Reads of a facade inside a transaction run one after the other on one connection, also when
  the caller starts them together (`Promise.all`).
- A query service that would open a transaction of its own (`$transaction`) cannot do it in a
  transaction: the handle there is the transaction. None does.
