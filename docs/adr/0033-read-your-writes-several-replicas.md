# 0033 — Read-your-writes with several replicas

Date: 2026-12-01 Status: accepted (changes the check of ADR 0009)

## Context

ADR 0009 asks the replica once per `GET` whether it has replayed the last write of the caller,
and then reads. Two statements, each in a transaction of its own. With one replica that is
enough. In the cluster there are two behind one address (5.5), and PgBouncer gives every
transaction another server connection: the one that says "replayed" and the one that answers
the read may be two servers.

A test with two standbys behind one pooler, one of them frozen: 6 of 24 reads did not show the
caller the order they had just created.

## Decision

- **The position is asked in the transaction of the read.** For a caller with a marker the
  tenant scope sends `[set_config + pg_last_wal_replay_lsn() >= <position>, the read]` as one
  batch, so one server answers both. Not replayed, or not answered: the same operation goes to
  the primary.
- **The interceptor decides less**: it puts the position into CLS (`ReadSource`), the extension
  does the rest. A caller with no marker reads any replica, as before; a pinned one the primary.
- **A model of no tenant waits too.** `workspaces` has no tenant to set and was read with no
  transaction; with a position it gets one.

## Considered

- **A writer reads the primary until the marker expires.** A few lines, and right for any number
  of replicas. But then the replicas serve nobody who works, and ADR 0009 refused it.
- **Asking the primary which standbys have replayed** (`pg_stat_replication`): a standby that
  lost its connection is not in that view and still behind the address.
- **`remote_apply` on every standby**: one that is away stops every write.
- **`sessionAffinity` of the Service**: holds one pooler to one replica until a restart of either
  mixes its connections, without an error.

## Consequences

- One round trip less per `GET` of a writer: the check is in the batch.
- A read that has to go to the primary has been run on the replica first. It is a read nobody
  needed, for the milliseconds of the lag.
- A `GET` with several queries may mix servers: some answered by a replica, some by the primary.
  None is older than the last write of the caller.
- A query of `READ_DB` that is not an operation of a model (`$queryRaw`) is not covered. There is
  none.
- The position is one of a timeline. After a failover that lost commits it would mean nothing:
  with the synchronous replication of ADR 0034 an acknowledged commit is not lost.
