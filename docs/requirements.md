# Requirements (Step 0)

Numbered, testable requirements. Step 1 writes the tests **from this file**, not from the code.
Unless stated otherwise, routes are under `/v1`, workspace routes under
`/v1/workspaces/{workspaceId}`, and error bodies have the shape
`{ code, message, details? }` (`ErrorResponseDto`).

Status codes used by the API: `400` malformed or invalid input (`VALIDATION_FAILED` or a
domain `DomainError`), `401` no or invalid token, `403` member without permission, `404` not
found or not visible, `409` stale `version` or duplicate, `422` action not possible in the
current state.

## Test levels

The `Level` column says where a requirement is tested (Step 1).

| Level     | What runs                                                          | Vitest project | Files                             |
| --------- | ------------------------------------------------------------------ | -------------- | --------------------------------- |
| `unit`    | domain, value objects, policies; no Nest, no infrastructure        | `unit`         | `src/**/*.spec.ts`                |
| `adapter` | an outbound adapter: HTTP against MSW handlers (1.10), a publisher | `unit`         | `src/**/infrastructure/*.spec.ts` |
| `int`     | a repository or a DB constraint against a real Postgres (1.6)      | `e2e`          | `test/**/*.int-spec.ts`           |
| `api`     | the whole app through Supertest, with the worker and the broker    | `e2e`          | `test/**/*.e2e-spec.ts`           |

A rule is tested in full at the **lowest** level where it lives. A higher level adds only
what the lower one cannot see (HTTP mapping, guards, transactions, "nothing was written"),
with one or two representative cases, not the whole matrix again.

Since 3.2 a level prefixed with `payments` is a test of `services/payments` (the same two
Vitest projects there); every other level is a test of `services/api`. Each service is tested
to its boundary: the test is the other side of the broker. Since 3.6 the same holds for `inventory` and `services/inventory`. Since 3.10 for
`notifications` and `services/notifications` too: there the test publishes the events of the
api and reads what the mail server took.

Since 3.13 the path through all four services is run as well, by `devtools/system`
(`pnpm test:system`, ADR 0022): four scenarios on the stack built from the images. It is not
a level of this table: no requirement is tested there in full. It shows that the services,
each proven by its own rows, are put together: SYS-001…004 at the end of this file.

Distribution as counted in Step 1, before the PAY rows were split between the two services
(106 requirements; one with two levels counts in both):

| Level     | Requirements | Only this level |
| --------- | -----------: | --------------: |
| `unit`    |           39 |              14 |
| `adapter` |            4 |               1 |
| `int`     |           14 |               9 |
| `api`     |           81 |              50 |

Most requirements need the running API: the "testing trophy", not the pyramid.

---

## CALC: order calculations

All amounts are integers in minor units (BigInt in code). `roundHalfUp(x / d)` rounds half
away from zero, and all values here are non-negative.

| Id       | Requirement                                                                                                                                                                                                 | Level        |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| CALC-001 | `lineTotal = unitPrice × quantity` for every item.                                                                                                                                                          | `unit`       |
| CALC-002 | `subtotal = Σ lineTotal`; an order with no items has `subtotal = 0`.                                                                                                                                        | `unit`       |
| CALC-003 | Discount `NONE` → `discount = 0`.                                                                                                                                                                           | `unit`       |
| CALC-004 | Discount `PERCENT(valueBps)` → `discount = roundHalfUp(subtotal × valueBps / 10000)`.                                                                                                                       | `unit`       |
| CALC-005 | Discount `FIXED(valueMinor)` → `discount = min(valueMinor, subtotal)`.                                                                                                                                      | `unit`       |
| CALC-006 | `taxable = subtotal − discount`; `tax = roundHalfUp(taxable × taxRateBps / 10000)`.                                                                                                                         | `unit`       |
| CALC-007 | `total = taxable + tax`.                                                                                                                                                                                    | `unit`       |
| CALC-008 | Invariant: `0 ≤ discount ≤ subtotal` for every valid discount and item set.                                                                                                                                 | `unit`       |
| CALC-009 | Invariant: `total ≥ 0`.                                                                                                                                                                                     | `unit`       |
| CALC-010 | Invariant: `subtotal = Σ lineTotal` of the stored items; stored `lineTotalMinor = unitPriceMinor × quantity`.                                                                                               | `unit + int` |
| CALC-011 | Invariant: stored `totalMinor = subtotalMinor − discountMinor + taxMinor` (also a DB CHECK).                                                                                                                | `int`        |
| CALC-012 | `currency` of an order is copied from its workspace at creation and never changes.                                                                                                                          | `api`        |
| CALC-013 | `taxRateBps` of an order is a snapshot of the workspace rate at creation.                                                                                                                                   | `api`        |
| CALC-014 | Item `sku`, `name`, `unitPrice` are snapshots taken when the items are set (create / PATCH); later product edits do not change the order.                                                                   | `api`        |
| CALC-015 | Examples: 3 × 1250 EUR, PERCENT 1000, tax 2000 → subtotal 3750, discount 375, tax 675, total 4050. 2 × 299 EUR, no discount, tax 2000 → total 718. PERCENT 5000 of subtotal 3 → discount 2 (1.5 rounds up). | `unit + api` |
| CALC-016 | Money in JSON is `{ amountMinor: integer, currency: "XXX" }`.                                                                                                                                               | `api`        |

Property tests (Step 1) for CALC-008…011 over random items (0…50, quantity 1…1000, price
1…100 000 000), random discounts and tax 0…5000: `orders/domain/order-totals.prop.spec.ts`
(plus an independent oracle, rounding bounds, monotonicity, line order), with generators in
`orders/domain/__test__/arbitraries.ts`. `Money` and `discountOf` (ORD-007) have their own
`*.prop.spec.ts` next to them.

## ORD: order lifecycle and state machine

Allowed transitions (anything else is `422 ORDER_INVALID_TRANSITION`):

| From            | Action                                | To              |
| --------------- | ------------------------------------- | --------------- |
| DRAFT           | place                                 | PENDING_PAYMENT |
| DRAFT           | cancel                                | CANCELLED       |
| PENDING_PAYMENT | payment succeeded (worker)            | PAID            |
| PENDING_PAYMENT | declined / retries exhausted (worker) | PAYMENT_FAILED  |
| PAYMENT_FAILED  | place (retry)                         | PENDING_PAYMENT |
| PAYMENT_FAILED  | cancel                                | CANCELLED       |
| PAID            | fulfill                               | FULFILLED       |

| Id      | Requirement                                                                                                                                                                                                                                                                                                                                                      | Level        |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| ORD-001 | `POST /orders` creates an order in `DRAFT` with `paymentAttempt = 0`, `version = 0` → `201 { id }` + `Location`.                                                                                                                                                                                                                                                 | `api`        |
| ORD-002 | Create/PATCH accept 0…50 items; a DRAFT may be empty. 51 items → 400.                                                                                                                                                                                                                                                                                            | `unit + api` |
| ORD-003 | Item `quantity` must be an integer 1…1000, else 400.                                                                                                                                                                                                                                                                                                             | `unit + api` |
| ORD-004 | The same `productId` twice in one order → `400 INVALID_ORDER`.                                                                                                                                                                                                                                                                                                   | `unit + api` |
| ORD-005 | An unknown product id (or a product of another workspace) → `404 PRODUCT_NOT_FOUND`.                                                                                                                                                                                                                                                                             | `api`        |
| ORD-006 | An `ARCHIVED` product → `422 PRODUCT_NOT_ACTIVE`.                                                                                                                                                                                                                                                                                                                | `unit + api` |
| ORD-007 | Discount shape: `NONE` takes no value; `PERCENT` needs `valueBps` 0…10000 and no `valueMinor`; `FIXED` needs `valueMinor` ≥ 0 (≤ 2^53−1) and no `valueBps`. Otherwise 400.                                                                                                                                                                                       | `unit + api` |
| ORD-008 | `PATCH /orders/{id}` replaces items and discount (both required) only in DRAFT → 204; in any other status → `422 ORDER_NOT_EDITABLE`.                                                                                                                                                                                                                            | `unit + api` |
| ORD-009 | `PATCH`, `place`, `cancel`, `fulfill` require `{ version }` equal to the current order version, else `409 STALE_VERSION`. Missing `version` → 400.                                                                                                                                                                                                               | `unit + api` |
| ORD-010 | Every successful write increments `version` by exactly 1, a step of the saga that only adds a row to the history included.                                                                                                                                                                                                                                       | `int + api`  |
| ORD-011 | `place` from DRAFT or PAYMENT_FAILED → `202 { id, status: "PENDING_PAYMENT" }` + `Location` of the order; `paymentAttempt` increases by 1; `failureReason` is cleared; `placedAt` is set.                                                                                                                                                                        | `unit + api` |
| ORD-012 | `place` of an order with 0 items → `422 ORDER_HAS_NO_ITEMS`.                                                                                                                                                                                                                                                                                                     | `unit + api` |
| ORD-013 | `place` from PENDING_PAYMENT, PAID, FULFILLED or CANCELLED → 422.                                                                                                                                                                                                                                                                                                | `unit + api` |
| ORD-014 | `cancel` from DRAFT or PAYMENT_FAILED → 204, status CANCELLED, `cancelledAt` set.                                                                                                                                                                                                                                                                                | `unit + api` |
| ORD-015 | `cancel` from PENDING_PAYMENT is a request to the saga of the attempt: SAGA-020…023.                                                                                                                                                                                                                                                                             | `unit + api` |
| ORD-016 | `cancel` from PAID, FULFILLED, CANCELLED → 422.                                                                                                                                                                                                                                                                                                                  | `unit + api` |
| ORD-017 | `fulfill` from PAID → 204, status FULFILLED, `fulfilledAt` set; from any other status → 422.                                                                                                                                                                                                                                                                     | `unit + api` |
| ORD-018 | Every status change appends exactly one row to the order history in the same transaction; a step of the saga that changes no status appends a row with `fromStatus = toStatus`. `GET /orders/{id}/events` returns them oldest first: `type`, `fromStatus`, `toStatus`, `actor`, `payload`, `createdAt`.                                                          | `int + api`  |
| ORD-019 | Creation appends `ORDER_CREATED` (null → DRAFT). PATCH appends nothing (not a status change).                                                                                                                                                                                                                                                                    | `unit + api` |
| ORD-020 | `actor` is the user id for user actions and `system:consumer:orders` for what the saga does on an answer or a timeout.                                                                                                                                                                                                                                           | `api`        |
| ORD-021 | `ORDER_PLACED.payload = { paymentAttempt }`; `PAYMENT_SUCCEEDED.payload = { paymentAttempt, pspChargeId }`; `PAYMENT_FAILED.payload = { paymentAttempt, reason }`; `STOCK_RESERVED`, `STOCK_RELEASED`, `PAYMENT_TIMED_OUT` and `CANCELLATION_REQUESTED` carry `{ paymentAttempt }`; `STOCK_RESERVATION_FAILED.payload = { paymentAttempt, reason, shortages? }`. | `unit + api` |
| ORD-022 | A rejected transition writes nothing: no status change, no history row, no version change.                                                                                                                                                                                                                                                                       | `unit + api` |
| ORD-023 | `GET /orders` lists newest first with `{ items, nextCursor }`; `?status=` filters; `limit` 1…100 (default 20); a malformed `cursor` → `400 INVALID_CURSOR`; following `nextCursor` never repeats or skips an order.                                                                                                                                              | `api`        |
| ORD-024 | `GET /orders/{id}` returns items (in the order given), discount, totals, status and all timestamps; absent values are `null`, never missing.                                                                                                                                                                                                                     | `api`        |
| ORD-025 | Non-UUID `orderId` → 400.                                                                                                                                                                                                                                                                                                                                        | `api`        |

## PAY: asynchronous payment (api → RabbitMQ → payments-service → api)

The api asks with the command `payments.charge-payment` and is answered with the event
`payments.payment-succeeded` or `payments.payment-failed` (`packages/contracts`, ADR 0011,
ADR 0012). It may take the question back with `payments.cancel-payment`, answered with
`payments.payment-cancelled` or with how the attempt had ended (ADR 0017).

| Id      | Requirement                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Level                           |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| PAY-001 | Once the stock of the attempt is reserved (SAGA-002) the api asks for the charge: `payments.charge-payment` v1 reaches the exchange `commands`, routed by its name, with the order's workspace in the envelope and `{ orderId, paymentAttempt }` (through the outbox, OBX-001).                                                                                                                                                                                                       | `unit + adapter + api`          |
| PAY-002 | One attempt of an order sends one charge command.                                                                                                                                                                                                                                                                                                                                                                                                                                     | `api`                           |
| PAY-003 | The command carries `total` in the order currency and the idempotency key `<orderId>:<attempt>`; payments charges exactly that, with reference `<orderId>`.                                                                                                                                                                                                                                                                                                                           | `adapter + api`, `payments e2e` |
| PAY-004 | PSP `succeeded` → `payments.payment-succeeded` with the charge id → PAID, `pspChargeId` set, `paidAt` set, history `PAYMENT_SUCCEEDED`.                                                                                                                                                                                                                                                                                                                                               | `unit + api`, `payments e2e`    |
| PAY-005 | PSP `declined` → `payments.payment-failed` with the decline code → PAYMENT_FAILED, `failureReason = declineCode`, history `PAYMENT_FAILED`; **no retry**.                                                                                                                                                                                                                                                                                                                             | `unit + api`, `payments e2e`    |
| PAY-006 | Transient failure of the provider (HTTP 5xx or 429, network error, a call slower than `PSP_TIMEOUT_MS`) that the gateway gives up (PAY-027 to PAY-030): the payment stays PENDING, nothing is answered, and the command is delivered again after `RABBITMQ_RETRY_DELAY_MS` with the same idempotency key, up to `PAYMENTS_COMMANDS_MAX_ATTEMPTS` deliveries.                                                                                                                          | `payments adapter + e2e`        |
| PAY-007 | A transient failure on the last delivery → `payments.payment-failed` with `declineCode = "psp_unavailable"`, no charge id → PAYMENT_FAILED with that reason. The command is answered, not parked.                                                                                                                                                                                                                                                                                     | `api`, `payments e2e`           |
| PAY-008 | A non-transient PSP failure (other 4xx, malformed body) → `declineCode = "psp_rejected"` → PAYMENT_FAILED with that reason, no retry.                                                                                                                                                                                                                                                                                                                                                 | `api`, `payments adapter + e2e` |
| PAY-009 | Idempotent by state, for a message the inbox does not know (IBX-006). api: an event for an order that is not PENDING_PAYMENT, or for another `paymentAttempt`, is acknowledged and writes nothing. payments: another command for a settled attempt calls no PSP and answers with the stored outcome again.                                                                                                                                                                            | `unit + api`, `payments e2e`    |
| PAY-010 | The same message handled twice, also by two processes at once, creates one charge at the PSP, one row in `payments`, one answer, one PAID and one history entry.                                                                                                                                                                                                                                                                                                                      | `api`, `payments e2e`           |
| PAY-011 | Placing again after PAYMENT_FAILED uses a new attempt and therefore a new idempotency key (`<orderId>:2`, …) and a new row in `payments`; a late answer for the old attempt changes nothing.                                                                                                                                                                                                                                                                                          | `unit + api`, `payments e2e`    |
| PAY-012 | The worker binds the tenant from the envelope's `workspaceId`; it can only read and write that workspace. payments stores the workspace and returns it in the answer.                                                                                                                                                                                                                                                                                                                 | `unit + api`, `payments e2e`    |
| PAY-013 | Only the actor `system:consumer:orders` may record a payment outcome in the api; only `system:consumer:payments` may charge or cancel in payments (policies).                                                                                                                                                                                                                                                                                                                         | `unit`, `payments unit`         |
| PAY-014 | With `PAYMENT_GATEWAY=fake` (payments) no network is used; amounts whose minor units end in `13` are declined (`card_declined`), everything else succeeds.                                                                                                                                                                                                                                                                                                                            | `payments adapter`              |
| PAY-015 | A message that cannot be processed (not JSON, no name, an unknown version, a broken payload, a message of another queue, an order that is not in the workspace of the envelope) is parked in `<queue>.dlq` on its first delivery, as it came, with `x-parked-from` and `x-last-error`; the consumer serves the next one.                                                                                                                                                              | `unit + api`, `payments e2e`    |
| PAY-016 | A message whose handling fails for another reason (the database, a concurrent write, a bug) is rejected without requeue and delivered again after the delay of its queue, up to its number of deliveries (`PAYMENT_EVENTS_MAX_ATTEMPTS`, `PAYMENTS_COMMANDS_MAX_ATTEMPTS`). Two workers on one event: one records it, the other gets it again and acknowledges.                                                                                                                       | `unit + api`, `payments e2e`    |
| PAY-017 | After its last delivery such a message is parked in `<queue>.dlq` with the broker's history in `x-parked-deaths`, and the order or payment is left as it was. Put back into its queue, it is delivered afresh and handled.                                                                                                                                                                                                                                                            | `unit + api`, `payments e2e`    |
| PAY-018 | A consumer that dies in the middle of a message loses nothing: the broker delivers the message again, and the result is one charge and one settled payment.                                                                                                                                                                                                                                                                                                                           | `payments e2e`                  |
| PAY-019 | A message the broker took back `RABBITMQ_REDELIVERY_LIMIT` times from consumers that died holding it is parked without being handed to a use case.                                                                                                                                                                                                                                                                                                                                    | `payments e2e`                  |
| PAY-020 | `payments.cancel-payment` for an attempt that is PENDING → the row is CANCELLED with `settledAt`, and the answer is `payments.payment-cancelled` with the tenant and the correlation id of the row. A charge command delivered afterwards calls no PSP and is answered `payment-cancelled`.                                                                                                                                                                                           | `payments e2e`                  |
| PAY-021 | `cancel-payment` for an attempt payments has never heard of writes a CANCELLED row without an amount and answers `payment-cancelled`; the charge command that arrives later calls no PSP and is answered the same.                                                                                                                                                                                                                                                                    | `payments e2e`                  |
| PAY-022 | `cancel-payment` for an attempt that is SUCCEEDED or FAILED changes nothing and is answered with the stored outcome (`payment-succeeded` / `payment-failed`).                                                                                                                                                                                                                                                                                                                         | `payments e2e`                  |
| PAY-023 | `cancel-payment` handled while the call to the PSP is in flight: the answer is `payment-cancelled` at once. When the call returns `succeeded`, the charge id is kept on the CANCELLED row, the charge is voided at the PSP and `voidedAt` is set; the charge command is answered `payment-cancelled`, never `payment-succeeded`. A decline is not voided.                                                                                                                             | `payments adapter + e2e`        |
| PAY-024 | A void that fails for a reason that may pass leaves `voidedAt` empty; the charge command is delivered again and the void is made again, with the same charge id.                                                                                                                                                                                                                                                                                                                      | `payments e2e`                  |
| PAY-025 | A charge command handled at or after its `expiresAt` calls no PSP: FAILED with `failureCode = "expired"`, `payment-failed` with that decline code and no charge id. Checked on every delivery, so a provider that is down past the moment ends the attempt as `expired`. A command without `expiresAt` never expires.                                                                                                                                                                 | `payments e2e`                  |
| PAY-026 | The same `cancel-payment` message again is answered once (inbox); another `cancel-payment` for the attempt is answered again with what is stored (state).                                                                                                                                                                                                                                                                                                                             | `payments e2e`                  |
| PAY-027 | A call that failed in a way that may pass is made again within the delivery: up to `PSP_MAX_RETRIES` more calls, each with the idempotency key of the command, after a pause that grows from `PSP_RETRY_INITIAL_DELAY_MS` to `PSP_RETRY_MAX_DELAY_MS` with jitter. A decline, a refusal (other 4xx) and a malformed body are not repeated. A void is repeated the same way.                                                                                                           | `payments adapter + e2e`        |
| PAY-028 | A `Retry-After` of the provider (seconds or an HTTP date) is the pause before the next call. One longer than `PSP_RETRY_MAX_DELAY_MS` is not waited for: the operation fails at once as transient, and the error carries the pause.                                                                                                                                                                                                                                                   | `payments adapter`              |
| PAY-029 | A charge or a void takes at most `PSP_CALL_BUDGET_MS` with its retries: a call under way at that moment is ended, and no further call is made (a pause that has begun is finished first). The outcome is a transient failure.                                                                                                                                                                                                                                                         | `payments adapter`              |
| PAY-030 | Circuit breaker: once more than `PSP_BREAKER_THRESHOLD` of at least `PSP_BREAKER_MIN_CALLS` calls of the last `PSP_BREAKER_WINDOW_MS` have failed in a way that may pass, no call is made for `PSP_BREAKER_HALF_OPEN_MS`: a charge or a void fails at once as transient, and an operation that was retrying stops. Then one call is let through: it closes the circuit or opens it again. Declines, refusals and malformed bodies are not counted. One circuit for charges and voids. | `payments adapter + e2e`        |
| PAY-031 | A command handled while the circuit is open calls no PSP and is treated as PAY-006: delivered again, and answered `psp_unavailable` on its last delivery (PAY-007), not parked.                                                                                                                                                                                                                                                                                                       | `payments e2e`                  |

## SAGA: the order saga (Step 3.7)

Placing an order is a process across three services: `place → reserve stock → charge →
confirm`, run by the api (`docs/adr/0017-order-saga.md`). Its state is a row of
`order_sagas` per `(order, paymentAttempt)`; every command goes through the outbox and every
answer through the inbox. The order stays PENDING_PAYMENT while the saga waits.

| Id       | Requirement                                                                                                                                                                                                                                                                                                                                                                                          | Level                  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| SAGA-001 | `place` starts the saga of the new attempt in the transaction of the placement: a row in `RESERVING` with the deadline of the step, `inventory.reserve-stock` with the lines of the order as `{ productId, quantity }`, and the timeout of the step. No charge is asked for yet.                                                                                                                     | `unit + int + api`     |
| SAGA-002 | `inventory.stock-reserved` for a saga in `RESERVING` → `CHARGING`: `payments.charge-payment` with `expiresAt` = the deadline of the step, the timeout of the step, history `STOCK_RESERVED`. The order stays PENDING_PAYMENT.                                                                                                                                                                        | `unit + api`           |
| SAGA-003 | `inventory.stock-reservation-failed` → the saga ends (`ABORTED`) and the order returns to DRAFT with `failureReason = "out_of_stock"` and `placedAt` cleared; history `STOCK_RESERVATION_FAILED` with the shortages. No charge and no release are sent. The order can be changed and placed again, as a new attempt.                                                                                 | `unit + api`           |
| SAGA-004 | `payments.payment-succeeded` for a saga in `CHARGING` or `CANCELLING_PAYMENT` → `COMPLETED`, the order is PAID (PAY-004).                                                                                                                                                                                                                                                                            | `unit + api`           |
| SAGA-005 | `payments.payment-failed` for a saga in `CHARGING` or `CANCELLING_PAYMENT` → the order is PAYMENT_FAILED with the decline code (PAY-005), the saga is `RELEASING`: `inventory.release-stock` for the attempt, with the timeout of the step.                                                                                                                                                          | `unit + api`           |
| SAGA-006 | `inventory.stock-released` for a saga in `RELEASING` → `ABORTED`; history `STOCK_RELEASED`. The status of the order does not change.                                                                                                                                                                                                                                                                 | `unit + api`           |
| SAGA-007 | Inventory does not answer within `ORDER_SAGA_RESERVE_TIMEOUT_MS`: the order returns to DRAFT with `failureReason = "inventory_unavailable"`, `inventory.release-stock` is sent without knowing whether anything is held, and the saga is `RELEASING`. A `stock-reserved` that arrives later changes nothing.                                                                                         | `unit + api`           |
| SAGA-008 | Payments does not answer within `ORDER_SAGA_CHARGE_TIMEOUT_MS`: `payments.cancel-payment` is sent, the saga is `CANCELLING_PAYMENT`, history `PAYMENT_TIMED_OUT`; the order stays PENDING_PAYMENT. What payments answers decides: `payment-cancelled` → PAYMENT_FAILED with `payment_timeout` and the release (SAGA-005); `payment-failed` → SAGA-005 with its code; `payment-succeeded` → SAGA-004. | `unit + api`           |
| SAGA-009 | No answer within `ORDER_SAGA_COMPENSATION_TIMEOUT_MS` in `CANCELLING_PAYMENT` or `RELEASING`: nothing about the order changes, the command of the step is sent again with a new timeout, and an error is logged.                                                                                                                                                                                     | `unit + api`           |
| SAGA-010 | A timeout of a step the saga has left changes nothing and is acknowledged.                                                                                                                                                                                                                                                                                                                           | `unit + api`           |
| SAGA-011 | An answer the saga is not waiting for (another step, a saga that has ended, an earlier attempt of the order) is acknowledged and writes nothing. So is another message about the same fact; the same message again is absorbed by the inbox (IBX-001).                                                                                                                                               | `unit + api`           |
| SAGA-012 | Two messages of one saga handled at the same moment: one of them moves the saga, the other is delivered again and finds the state the first one left.                                                                                                                                                                                                                                                | `unit + api`           |
| SAGA-013 | An answer or a timeout for an attempt that has no saga in the workspace of its envelope is parked at once (PAY-015).                                                                                                                                                                                                                                                                                 | `api`                  |
| SAGA-014 | Only the actor `system:consumer:orders` may move a saga on an answer or a timeout (policy).                                                                                                                                                                                                                                                                                                          | `unit`                 |
| SAGA-015 | `order_sagas` is a tenant table: a workspace sees and writes only its own sagas, by the scoped client and by Row-Level Security (TEN-010).                                                                                                                                                                                                                                                           | `int`                  |
| SAGA-016 | A timeout is a delayed message of the outbox (OBX-011), written in the transaction that starts the wait; every command of the saga carries the correlation id of the request or the message that caused it (OBX-008).                                                                                                                                                                                | `unit + adapter + api` |
| SAGA-020 | `cancel` of a PENDING_PAYMENT order whose saga is `RESERVING` → 204: the order is CANCELLED at once (`orders.order-cancelled`), `inventory.release-stock` is sent without waiting for the answer to the reservation, the saga is `RELEASING`. A `stock-reserved` that arrives later changes nothing.                                                                                                 | `unit + api`           |
| SAGA-021 | `cancel` while the saga is `CHARGING` → `202 { id, status: "PENDING_PAYMENT" }`: `payments.cancel-payment` is sent, the saga is `CANCELLING_PAYMENT` and remembers the request, history `CANCELLATION_REQUESTED` by the user. Then `payment-cancelled` or `payment-failed` → CANCELLED, `orders.order-cancelled`, and the release (SAGA-005); `payment-succeeded` → PAID: the payment was first.     | `unit + api`           |
| SAGA-022 | `cancel` while the saga is `CANCELLING_PAYMENT` after a timeout → 202: the saga remembers the request, and the order ends CANCELLED instead of PAYMENT_FAILED. A second request → 202 and nothing is written.                                                                                                                                                                                        | `unit + api`           |
| SAGA-023 | `cancel` of a PENDING_PAYMENT order checks `version` (409) and the role (403) like any other cancel, and writes nothing when refused.                                                                                                                                                                                                                                                                | `unit + api`           |

## IDK: idempotency of HTTP writes (Step 3.7)

A client that did not get the answer to a write sends it again. `POST /orders` and
`POST /orders/{id}/place` require the header `Idempotency-Key`, a uuid the client chooses and
repeats on every retry of that request (`docs/adr/0018-http-idempotency-key.md`). The other
writes need none: a second `POST` of a workspace, a member or a product is refused by its
unique key (409), and `cancel`, `fulfill`, `archive` and `PATCH` by `version` and state.

| Id      | Requirement                                                                                                                                                                                                 | Level              |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| IDK-001 | Without the header, or with one that is not a uuid, the route answers `400 IDEMPOTENCY_KEY_REQUIRED` and does nothing.                                                                                      | `unit + api`       |
| IDK-002 | The first request with a key is handled as usual, and its answer is stored with the key in the transaction of the write: status, body. The response echoes the header.                                      | `unit + int + api` |
| IDK-003 | The same key again with the same body gets the stored answer: the same status, body and `Location`. The use case does not run: one order is created, an order is placed once, no second message is written. | `unit + int + api` |
| IDK-004 | The same key with another body → `422 IDEMPOTENCY_KEY_REUSED`, and nothing is done. The order of the keys in the JSON body does not make it another body.                                                   | `unit + int + api` |
| IDK-005 | A key belongs to its user and its route (the method and the path): the same key sent by another user, or to another route or workspace, is a key nobody has seen.                                           | `int + api`        |
| IDK-006 | A second request with a key whose first request is still being handled → `409 IDEMPOTENCY_KEY_IN_PROGRESS` with `Retry-After`; it does not wait and nothing is done twice.                                  | `int + api`        |
| IDK-007 | A request that is refused or fails stores nothing: its key can be sent again, and is handled.                                                                                                               | `int + api`        |
| IDK-008 | A key is deleted `IDEMPOTENCY_RETENTION_HOURS` after its request was answered; sent again after that, the request is handled anew.                                                                          | `int`              |
| IDK-009 | A route that does not require the header ignores it.                                                                                                                                                        | `api`              |

## AUTH: authentication

| Id       | Requirement                                                                                                                                      | Level |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| AUTH-001 | `POST /auth/register { email, password }` → `201 { id }`; email is stored lower-cased.                                                           | `api` |
| AUTH-002 | Registering an email that exists in any letter case → `409 EMAIL_ALREADY_REGISTERED`.                                                            | `api` |
| AUTH-003 | Password 8…128 chars; email valid and ≤ 254 chars; else 400. Unknown body fields → 400.                                                          | `api` |
| AUTH-004 | `POST /auth/login` with valid credentials → `200 { accessToken, expiresIn }` (HS256 JWT, claims `sub`, `iat`, `exp`, `jti`; no email, no roles). | `api` |
| AUTH-005 | Wrong password or unknown email → `401 INVALID_CREDENTIALS`, same body for both.                                                                 | `api` |
| AUTH-006 | Every non-public route without a token, with a malformed, wrongly signed or expired token → `401 UNAUTHORIZED`.                                  | `api` |
| AUTH-007 | `GET /me` → the user (`id`, `email`, `createdAt`) and all memberships (`workspaceId`, `workspaceName`, `workspaceSlug`, `role`).                 | `api` |

## NET: the address of a caller (Step 5.4)

What stands in front of the api writes `X-Forwarded-For` (`docs/adr/0031-inbound-traffic.md`).

| ID      | Requirement                                                                                                                                   | Level |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| NET-001 | With one trusted proxy the address a refused login is logged with is the one that proxy wrote; what the caller put before it is not believed. | `api` |
| NET-002 | With no trusted proxy it is the address of the connection, and the header is not read.                                                        | `api` |

## TEN: tenancy and isolation

| Id      | Requirement                                                                                                                                                                                                                    | Level       |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| TEN-001 | A caller who is not a member of `{workspaceId}` gets `404 WORKSPACE_NOT_FOUND` on every workspace route, for existing and non-existing workspaces alike.                                                                       | `api`       |
| TEN-002 | A non-UUID `{workspaceId}` → 404 (never 500).                                                                                                                                                                                  | `api`       |
| TEN-003 | A member of workspace A requesting a product/order id that belongs to workspace B under A's path → 404 (`PRODUCT_NOT_FOUND` / `ORDER_NOT_FOUND`).                                                                              | `api`       |
| TEN-004 | Lists (`products`, `orders`, `members`, `events`) never contain rows of another workspace.                                                                                                                                     | `api`       |
| TEN-005 | An order cannot reference a product of another workspace (TEN-003 + DB composite FK).                                                                                                                                          | `int + api` |
| TEN-006 | Any query on a tenant table without a tenant in context fails (500), never returns data.                                                                                                                                       | `int`       |
| TEN-007 | The user who belongs to both seeded workspaces sees each with its own role.                                                                                                                                                    | `api`       |
| TEN-008 | `GET /workspaces` lists only the caller's workspaces, with `myRole`.                                                                                                                                                           | `api`       |
| TEN-009 | As the application's database role, without a tenant in the transaction, a tenant table returns no row and refuses every write; the tenant ends with the transaction.                                                          | `int`       |
| TEN-010 | With a tenant in the transaction the database returns, updates, deletes and accepts only that tenant's rows, with no filter in the query.                                                                                      | `int`       |
| TEN-011 | With a user in the transaction the database returns that user's memberships in every workspace and nobody else's; it accepts no membership write.                                                                              | `int`       |
| TEN-012 | The application role is no superuser, cannot bypass row security and owns no table; every table with `workspace_id` has a policy; partitions and the migration history carry no grant.                                         | `int`       |
| TEN-013 | Through PgBouncer in transaction mode every tenant still gets only its rows and a transaction keeps one server connection; a transaction-local setting ends with the transaction, a session-level one reaches the next client. | `int`       |

## PERM: permissions (member of the workspace)

| Action                                                 | VIEWER | MEMBER | ADMIN | OWNER |
| ------------------------------------------------------ | ------ | ------ | ----- | ----- |
| Read catalog, orders, order events, members, workspace | 200    | 200    | 200   | 200   |
| Create / edit draft order, place, cancel               | 403    | ✓      | ✓     | ✓     |
| Create / edit / archive products                       | 403    | 403    | ✓     | ✓     |
| Fulfill order                                          | 403    | 403    | ✓     | ✓     |
| Add member with role MEMBER or VIEWER                  | 403    | 403    | ✓     | ✓     |
| Add member with role ADMIN or OWNER                    | 403    | 403    | 403   | ✓     |

| Id       | Requirement                                                                                                        | Level        |
| -------- | ------------------------------------------------------------------------------------------------------------------ | ------------ |
| PERM-001 | Every cell of the table above holds; `403` has body `{ code: "FORBIDDEN", message: "Forbidden" }` without details. | `unit + api` |
| PERM-002 | The permission check happens before the state check: a VIEWER cancelling a PAID order gets 403, not 422.           | `api`        |
| PERM-003 | A 403 changes nothing (no write, no history, no version bump).                                                     | `api`        |

## WS: workspaces and members

| Id     | Requirement                                                                                                                             | Level |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| WS-001 | `POST /workspaces { name 1…100, slug 3…50 [a-z0-9-], currency ISO 4217, taxRateBps 0…5000 }` → 201; the creator becomes OWNER.          | `api` |
| WS-002 | A taken slug → `409 WORKSPACE_SLUG_TAKEN`.                                                                                              | `api` |
| WS-003 | `POST /members { email, role }`: unknown email → `404 USER_NOT_FOUND`; already a member → `409 ALREADY_MEMBER`; success → `201 { id }`. | `api` |
| WS-004 | `GET /members` lists members with `userId`, `email`, `role`, cursor-paginated.                                                          | `api` |

## CAT: catalog

| Id      | Requirement                                                                                                                      | Level       |
| ------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| CAT-001 | `POST /products { sku, name, description?, priceMinor }` → 201; product is ACTIVE.                                               | `api`       |
| CAT-002 | `sku` 1…64 chars `[A-Za-z0-9._-]`, unique per workspace (`409 PRODUCT_SKU_TAKEN`); the same sku in another workspace is allowed. | `int + api` |
| CAT-003 | `priceMinor` integer 1…100 000 000; `name` 1…200; `description` ≤ 2000 or null.                                                  | `api`       |
| CAT-004 | `PATCH /products/{id}` updates `name`, `description` (null clears), `priceMinor` → 204; `sku` is immutable (sending it → 400).   | `api`       |
| CAT-005 | `POST /products/{id}/archive` → 204, status ARCHIVED; archiving again is a no-op 204. Products are never deleted.                | `api`       |
| CAT-006 | `GET /products` newest first, `?status=ACTIVE\|ARCHIVED`, cursor pagination as ORD-023.                                          | `api`       |
| CAT-007 | Product `price` is returned as money in the workspace currency.                                                                  | `api`       |

## VAL: validation and API contract

| Id      | Requirement                                                                                                                                                              | Level |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----- |
| VAL-001 | Unknown fields in any body or query → `400 VALIDATION_FAILED` with `details.fields[] = { path, code, message }` (dot paths with array indices, e.g. `items.0.quantity`). | `api` |
| VAL-002 | Malformed JSON → 400; body > 10 kB → 413.                                                                                                                                | `api` |
| VAL-003 | Every documented status code in `/docs-json` is the only set of codes an operation returns (Schemathesis).                                                               | `api` |
| VAL-004 | Responses match their documented schema: all declared fields present, `null` where absent; dates ISO-8601 UTC.                                                           | `api` |
| VAL-005 | `Location` header on every 201 (new resource) and 202 (the order).                                                                                                       | `api` |

## ERR: the database is away (Step 5.5)

A failover takes seconds (ADR 0034). A client that is told so comes back, with the same
`Idempotency-Key`: a commit that was under way may have gone through.

| Id      | Requirement                                                                                                                                                                                                    | Level        |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| ERR-001 | A request that meets a database that is away, or a server that stopped being the primary, is a 503 `DATABASE_UNAVAILABLE` with `Retry-After`, wherever in the request it happened, and one `error` line.       | `unit + api` |
| ERR-002 | An error that asking again does not repair stays what it was.                                                                                                                                                  | `unit`       |
| ERR-003 | A statement that got no answer for 15 s ends its connection, so that its place in the pool is free; a transaction that pauses is left alone. A connection that does not open in 3 s is given up.               | `int`        |
| ERR-004 | A request, a message and a job hold one connection of the pool at a time: a read inside a transaction is a read of that transaction. With a pool of one, orders are created, placed and paid, several at once. | `unit + api` |

## OPS: order history partitions (Step 2.3)

`order_events` is partitioned by month on `created_at` (UTC). The worker job
`maintain-order-event-partitions` keeps it writable and, when a retention is set, bounded.

| Id      | Requirement                                                                                                                                                                             | Level        |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| OPS-001 | After a maintenance run the current month and `ORDER_EVENTS_PARTITIONS_AHEAD` months after it have a partition; existing ones are left alone. A worker runs it at boot and daily.       | `unit + api` |
| OPS-002 | With `ORDER_EVENTS_RETENTION_MONTHS = N > 0`, partitions older than N full months are dropped, after the coming months exist; `0` keeps everything; the current month is never dropped. | `unit`       |
| OPS-003 | Only `system:job:maintain-order-event-partitions` may run the maintenance.                                                                                                              | `unit`       |
| OPS-004 | A run fails (and is retried, then alerted as a dead job) when a required month still has no partition.                                                                                  | `unit`       |
| OPS-005 | An event is stored in the partition of its UTC month; a month without a partition rejects the write (there is no DEFAULT partition).                                                    | `int`        |
| OPS-006 | Dropping a partition removes the events of that month and nothing else; a repeated drop is a no-op. The application role does it through a function and cannot run the DDL itself.      | `int`        |

## RPL: read replica and read-your-writes (Step 2.8)

With `DATABASE_REPLICA_URL` set, reads are routed between the primary and an asynchronous
streaming replica (`docs/adr/0009-read-replica-routing.md`, 0033). "Behind" below means the replica
has not replayed a commit of the primary yet.

| Id      | Requirement                                                                                                                                                                                                                                           | Level        |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| RPL-001 | A `GET` of a user who has written nothing lately is served by the replica: it shows what the replica has replayed, and the newer rows once it caught up.                                                                                              | `api`        |
| RPL-002 | After a mutating request, successful or failed, the caller's `GET`s are served by the primary while the replica is behind that request, and by the replica again once it has replayed it. Other users are not affected.                               | `unit + api` |
| RPL-003 | A mutating request reads the primary: an order snapshots the price the primary has, whatever the replica still shows.                                                                                                                                 | `api`        |
| RPL-004 | `GET /me` answers for a user who registered and logged in while the replica was behind.                                                                                                                                                               | `api`        |
| RPL-005 | Through the replica a tenant still gets only its rows, and the application role sees no tenant row without a tenant.                                                                                                                                  | `api`        |
| RPL-006 | The position of the primary unreadable → the writer reads the primary until the marker expires. Redis not answering → the read goes to the replica; the replica not answering the position check → to the primary; a write never fails on its marker. | `unit + api` |
| RPL-007 | With several replicas behind one address a writer sees their writes on every read, whichever of them is behind.                                                                                                                                       | `api`        |

## CCH: catalog cache (Step 2.9)

`GET /products` and `GET /products/{id}` are served from Redis when they can be
(`docs/adr/0010-catalog-cache.md`). A cached answer is the same body the database would give.

| Id      | Requirement                                                                                                                                                                                    | Level        |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| CCH-001 | A repeated read of a product or of a list page (same status, limit, cursor) is answered from the cache, without the catalog queries. A missing product is not cached.                          | `unit + api` |
| CCH-002 | After `POST /products`, `PATCH /products/{id}` or `POST /products/{id}/archive` the next read of that product and of every list of the workspace shows the change.                             | `unit + api` |
| CCH-003 | The cache keeps tenants apart: a workspace gets its own lists, never a cached product of another, and a change in one workspace leaves the cache of another warm. A non-member still gets 404. | `api`        |
| CCH-004 | Callers that miss the same key together cause one database read, across processes too; a lock is released by its holder only, and a lock nobody releases delays a read and never blocks it.    | `unit + int` |
| CCH-005 | Redis not answering: the read is served from the database and a write succeeds; nothing fails on the cache.                                                                                    | `unit`       |
| CCH-006 | The cache is filled from the primary: after a change, a user whose other reads still come from a replica that is behind gets the new product, and keeps getting it.                            | `unit + api` |
| CCH-007 | A connection to Redis that went silent is given up within seconds and another is opened; meanwhile a command fails after 500 ms.                                                               | `int`        |

## OBX: transactional outbox (Step 3.4)

A message for the broker is a row of the table `outbox`, written with the change it tells
about and published by the relay of the worker (`docs/adr/0014-transactional-outbox.md`).
The relay is the same code in both services; its passes are tested in the api.

| Id      | Requirement                                                                                                                                                                                                                                                                                                                             | Level                        |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| OBX-001 | A change and its messages commit together or not at all. api: `place` writes the order, its history row, `payments.charge-payment` and `orders.order-placed` in one transaction; a message that cannot be written rolls the order back. payments: the settled row and its answer.                                                       | `unit + int`, `payments e2e` |
| OBX-002 | The relay publishes the unpublished messages oldest first and marks them published; the id of a message on the broker is the id of its row. The api process publishes nothing: with no worker running, the messages wait.                                                                                                               | `int + api`, `payments e2e`  |
| OBX-003 | A message that cannot be published ends the pass: the ones before it are marked, it and the ones behind it wait, and a later pass publishes it before them.                                                                                                                                                                             | `int`                        |
| OBX-004 | "Published" means confirmed by the broker, on a channel of the relay's own; no confirm within `OUTBOX_PUBLISH_TIMEOUT_MS` is a failure.                                                                                                                                                                                                 | `adapter`                    |
| OBX-005 | A command is published `mandatory`: with no queue bound for it the publish fails and the row stays unpublished; once the queue exists it is published. An event with no subscriber is published.                                                                                                                                        | `adapter + int`              |
| OBX-006 | One relay publishes at a time: a second one skips its pass while the first is inside its own, and no message is published twice by the two.                                                                                                                                                                                             | `int`                        |
| OBX-007 | The life of an order is published to `events`: `orders.order-placed` (attempt, amount), `orders.order-paid` (attempt, charge id, amount), `orders.order-cancelled`, `orders.order-fulfilled`, and since 3.10 `orders.order-payment-failed` and `orders.order-returned-to-draft` (NTF-032). A request that is refused publishes nothing. | `unit + adapter + api`       |
| OBX-008 | The messages one request causes share a correlation id; `orders.order-paid` carries the correlation id of the payment event that caused it.                                                                                                                                                                                             | `unit + api`                 |
| OBX-009 | A published message is deleted `OUTBOX_RETENTION_DAYS` after it was published; an unpublished one is never deleted.                                                                                                                                                                                                                     | `int`, `payments e2e`        |
| OBX-010 | A message committed while the connection to the broker is down is published when it is back, at least once and with the same message id.                                                                                                                                                                                                | `payments e2e`               |
| OBX-011 | A message the service sends to itself for later is a row of the outbox as well, written in the transaction that starts the wait: exchange `api.delayed`, routing key `<queue>.delay.<ms>`. It cannot be written outside a transaction.                                                                                                  | `int`                        |
| OBX-012 | A delayed message reaches the queue of its reader when its delay is over and not before; a delay is a queue of its own, so a message never waits behind one with a longer delay. It is published `mandatory`: for a delay no queue was declared for, the publish fails and the row stays unpublished.                                   | `adapter + int`              |

## IBX: idempotent consumers (Step 3.5)

A consumer records the messages it has handled in the table `inbox` of its service, in the
transaction of what the message causes (`docs/adr/0015-idempotent-consumers.md`). The inbox
is the same code in both services; its behaviour delivery by delivery is tested in the api.

| Id      | Requirement                                                                                                                                                                                                                                                            | Level                              |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| IBX-001 | A message takes effect once per consumer: delivered five times, it is handled once, and the other four are acknowledged without a call to the use case. api: one PAID, one history entry, one `orders.order-paid`. payments: one call to the PSP, one row, one answer. | `unit + int + api`, `payments e2e` |
| IBX-002 | The record and the effect commit together or not at all: a handler that fails leaves no record, and the next delivery handles the message; a record that cannot be written leaves no effect.                                                                           | `unit + int`, `payments e2e`       |
| IBX-003 | Deliveries of one message at the same moment: one of them handles it, the others wait for it and find the message recorded; if it fails, one of the others handles it.                                                                                                 | `int`, `api`, `payments e2e`       |
| IBX-004 | A record belongs to a consumer (the queue the message was read from): two consumers of one message each handle it once.                                                                                                                                                | `int`                              |
| IBX-005 | A record is deleted `INBOX_RETENTION_DAYS` after the message was handled; a message that comes again after that is handled again.                                                                                                                                      | `int`, `payments e2e`              |
| IBX-006 | A duplicate is a message with the same id. Another message about the same fact is not one to the inbox, and is absorbed by state (PAY-009).                                                                                                                            | `unit`, `payments e2e`             |

## INV: stock and reservations (Step 3.6, `services/inventory`)

inventory-service holds, gives back and adjusts stock on a command and answers with an event
(`packages/contracts/src/inventory/`, `docs/adr/0016-inventory-service.md`). The api does not
send these commands yet (3.7): the test is the other side of the broker. Free stock of a
product is `on_hand - reserved`; a reservation belongs to one attempt of an order.

| Id      | Requirement                                                                                                                                                                                                                                            | Level                            |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| INV-001 | `inventory.adjust-stock` for a product with no stock opens its stock item with `delta` on hand and answers `inventory.stock-adjusted` with the levels, the workspace and the correlation id of the command.                                            | `inventory unit + adapter + e2e` |
| INV-002 | `delta` is a difference added to what the stock is, positive or negative; it is never 0 and never a level.                                                                                                                                             | `inventory unit + e2e`           |
| INV-003 | Stock that reservations hold cannot leave: an adjustment that would bring `on_hand` below `reserved` (or below 0) changes nothing, is not answered and is parked in `inventory.commands.dlq` on its first delivery.                                    | `inventory unit + e2e`           |
| INV-004 | The same `adjust` message delivered twice counts once. Nothing but the inbox says it came before.                                                                                                                                                      | `inventory e2e`                  |
| INV-010 | `inventory.reserve-stock` holds every line (`reserved` grows, `on_hand` does not), writes one reservation `RESERVED` for `(orderId, attempt)` and answers `inventory.stock-reserved`.                                                                  | `inventory unit + adapter + e2e` |
| INV-011 | Every line or none: when one line asks for more than is free, nothing is held, the reservation is `REJECTED`, and `inventory.stock-reservation-failed` names every product that fell short with what was asked and what was free.                      | `inventory unit + e2e`           |
| INV-012 | A product with no stock item has nothing free: a shortage with `available = 0`, not an error.                                                                                                                                                          | `inventory unit + e2e`           |
| INV-013 | The same product on two lines is checked and held as their sum.                                                                                                                                                                                        | `inventory unit + e2e`           |
| INV-014 | The same `reserve` message delivered twice makes one reservation and one answer (IBX-001).                                                                                                                                                             | `inventory e2e`                  |
| INV-015 | Another `reserve` message for an attempt that has a reservation changes nothing and is answered again with what is stored, under its own correlation id.                                                                                               | `inventory unit + e2e`           |
| INV-016 | A rejected attempt is final: stock that arrives later does not revive it. The next attempt of the order gets a reservation of its own.                                                                                                                 | `inventory unit + e2e`           |
| INV-020 | `inventory.release-stock` gives back the lines of a `RESERVED` reservation, makes it `RELEASED` and answers `inventory.stock-released`; what other orders hold of the same products stays held.                                                        | `inventory unit + e2e`           |
| INV-021 | A release of a reservation that is already `RELEASED` gives nothing back and is answered again.                                                                                                                                                        | `inventory unit + e2e`           |
| INV-022 | A release that arrives before its reserve records the attempt as `RELEASED` with no lines; the reserve that arrives later holds nothing and is answered `inventory.stock-released`.                                                                    | `inventory unit + adapter + e2e` |
| INV-023 | A release of a `REJECTED` attempt changes nothing and is answered `inventory.stock-released`.                                                                                                                                                          | `inventory unit + e2e`           |
| INV-024 | One reservation per attempt: an order that was released and is placed again holds stock again under attempt 2, and releasing one attempt leaves the other.                                                                                             | `inventory unit + e2e`           |
| INV-025 | The levels of a stock item always satisfy `0 <= reserved <= on_hand`, and `reserved` equals what its `RESERVED` reservations hold, after any sequence of reserve, release and adjust; the database refuses a row that does not (`stock_items_levels`). | `inventory unit` (property)      |
| INV-030 | The tenant comes from the envelope: stock of another workspace is not there to be held.                                                                                                                                                                | `inventory unit + e2e`           |
| INV-031 | A command for an attempt that belongs to another workspace changes nothing and is parked on its first delivery.                                                                                                                                        | `inventory unit + e2e`           |
| INV-032 | Only the actor `system:consumer:inventory` may reserve, release or adjust (policy).                                                                                                                                                                    | `inventory unit`                 |
| INV-040 | The stock, the reservation, the answer (an outbox row) and the record of the message commit together.                                                                                                                                                  | `inventory e2e`                  |
| INV-041 | When one of them cannot be written, none is: the command is delivered again, then parked unanswered with no stock held and no record of the message; put back into its queue, it is handled as a new message.                                          | `inventory e2e`                  |
| INV-050 | A message that cannot be processed (not JSON, an unknown name or version, a broken payload, a message that is not a command of the queue) is parked on its first delivery, as it came; the consumer serves the next one.                               | `inventory e2e`                  |
| INV-060 | The last unit: of 20 orders that ask for it at the same moment, through four processes, exactly one is answered `stock-reserved` and 19 `stock-reservation-failed`; `reserved = 1`.                                                                    | `inventory e2e`                  |
| INV-061 | With 5 units and 20 orders, 5 are held, and the held reservations add up to `reserved`.                                                                                                                                                                | `inventory e2e`                  |
| INV-062 | Orders that name the same products in a different order are all served, and the database breaks no deadlock (`pg_stat_database.deadlocks` does not grow).                                                                                              | `inventory e2e`                  |
| INV-063 | Two releases of one reservation at the same moment give the stock back once (the reservation is saved once: `version = 1`), and both are answered.                                                                                                     | `inventory unit + e2e`           |
| INV-064 | A reserve and its release at the same moment end with nothing held, whichever was handled first.                                                                                                                                                       | `inventory e2e`                  |
| INV-065 | Stock that arrives while it is being reserved loses no unit: `on_hand` is the sum of the adjustments, and `reserved` is the number of orders answered `stock-reserved`.                                                                                | `inventory e2e`                  |
| INV-066 | Deliveries that open the stock of the same new product at the same moment all count.                                                                                                                                                                   | `inventory unit + e2e`           |
| INV-067 | None of the races above parks a message: a lost race is delivered again and handled.                                                                                                                                                                   | `inventory e2e`                  |

## NTF: notifications (Step 3.10, `services/notifications`)

notifications-service writes to the user of an order when an event about it arrives
(`docs/adr/0019-notifications-service.md`). It reads the events of the api from a queue of
its own on `events`, and sends mails over SMTP; in a test the mail server is a Mailpit
container, and the test is the publisher. A notification is a row first (`PENDING`), written
with the record of the event, and a mail afterwards. NTF-030…032 are what the api publishes
for it, tested in `services/api`.

| Id      | Requirement                                                                                                                                                                                                                                                                                                                        | Level                                |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| NTF-001 | An event of an order becomes one notification for the recipient the event names, and one mail: `orders.order-placed`, `-paid`, `-cancelled`, `-fulfilled`, `-payment-failed`, `-returned-to-draft`, each with a subject and a text of its own. A mail that tells of money says the amount of its event; a reason is said in words. | `notifications unit + e2e`           |
| NTF-002 | A mail is made of its own event and nothing else: it names the order and says when the fact happened (`occurredAt` of the event, in UTC), not when the event arrived or the mail left. The text is written when the event arrives, and what is sent is that text.                                                                  | `notifications unit + e2e`           |
| NTF-003 | The same message delivered twice is one notification and one mail (IBX-001): the record of the message and the notification are written in one transaction.                                                                                                                                                                        | `notifications e2e`                  |
| NTF-004 | One notification per fact, `(orderId, kind, attempt)`: another message about the same fact is handled and writes nothing; it is not an error and is not parked. The next payment attempt of the order is another fact; `attempt` is 0 for what happens to an order once (cancelled, fulfilled).                                    | `notifications unit + e2e`           |
| NTF-005 | No mail waits for another event: "paid" and "fulfilled" that arrive before "placed", or "paid" after "cancelled", each become their mail when they arrive.                                                                                                                                                                         | `notifications unit + e2e`           |
| NTF-010 | The dispatcher hands a notification that is due to the mail server and records it: `SENT`, the moment, the try counted. One notification per pass, the one that has waited longest first. Nothing is sent by the consumer.                                                                                                         | `notifications unit + e2e`           |
| NTF-011 | A try that fails leaves the notification `PENDING` with the reason, due again after `NOTIFICATIONS_SEND_RETRY_DELAY_MS`, doubled with every next failure; when the mail server is back it is sent. A failure the adapter did not classify counts as one that may pass.                                                             | `notifications unit + adapter + e2e` |
| NTF-012 | After `NOTIFICATIONS_MAX_SEND_ATTEMPTS` tries the notification is `FAILED`, an error is logged, and it is never sent again, also when the mail server comes back. A `SENT` or `FAILED` notification is not tried.                                                                                                                  | `notifications unit + e2e`           |
| NTF-013 | A mail the server refuses for good (an SMTP reply of class 5) is `FAILED` on its first try.                                                                                                                                                                                                                                        | `notifications unit + adapter + e2e` |
| NTF-014 | A notification that waits for its next try, or was given up, does not hold the ones behind it.                                                                                                                                                                                                                                     | `notifications unit + e2e`           |
| NTF-015 | Two processes of the service share the events and the notifications: every mail is sent once.                                                                                                                                                                                                                                      | `notifications e2e`                  |
| NTF-016 | Every try of one notification carries the same `Message-ID`, made of the id of the notification.                                                                                                                                                                                                                                   | `notifications unit + e2e`           |
| NTF-020 | The tenant comes from the envelope: a notification is stored with the workspace of its event.                                                                                                                                                                                                                                      | `notifications unit + e2e`           |
| NTF-021 | What is not an event of this queue is parked in `notifications.order-events.dlq` on its first delivery and writes nothing: a version of a contract this build does not know, an event that names no recipient, a contract of another service.                                                                                      | `notifications e2e`                  |
| NTF-022 | Only the actor `system:consumer:notifications` may ask for a notification, and only `system:dispatcher:notifications` may send one (policy).                                                                                                                                                                                       | `notifications unit`                 |
| NTF-023 | A notification that was sent or given up is deleted `NOTIFICATIONS_RETENTION_DAYS` after that; one that still waits is never deleted.                                                                                                                                                                                              | `notifications e2e`                  |
| NTF-030 | Every event of an order carries `recipient { userId, email }`: the user who created the order, whoever acted on it.                                                                                                                                                                                                                | `unit + adapter + api`               |
| NTF-031 | The address is read from identity when the event is written, inside the transaction of the change: a creator identity does not know fails the write, and no event is published without a recipient.                                                                                                                                | `adapter`                            |
| NTF-032 | `PENDING_PAYMENT → PAYMENT_FAILED` publishes `orders.order-payment-failed` (attempt, reason, amount); `PENDING_PAYMENT → DRAFT` publishes `orders.order-returned-to-draft` (attempt, reason `out_of_stock` or `inventory_unavailable`). An order cancelled on a failed charge publishes `orders.order-cancelled` only.             | `unit + adapter + api`               |

## CTR: message contracts (Step 3.12)

A contract of `@oms/contracts` is tested against the version of it that was released, and
every service against the map of who writes a contract and who reads it
(`packages/contracts/src/parties.ts`, `docs/adr/0021-contract-testing.md`). No broker and no
second service: the level `contracts unit` is the Vitest run of `packages/contracts`, and
`<service> unit` is `src/modules/<m>/<m>.contract.spec.ts` of each of the four services.

| ID      | Requirement                                                                                                                                                                                                                              | Level                       |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| CTR-001 | Every contract of the registry is released: its schema and one message of that day are kept in `packages/contracts/released/`. A released file whose contract is gone from the registry is an error.                                     | `contracts unit`            |
| CTR-002 | The schema of a contract is the released one: a compatible change is written by `pnpm contracts:freeze` and shows in the diff.                                                                                                           | `contracts unit`            |
| CTR-003 | A released version changes in one way only: a field that is not required is added. A removed field, a new required field, a field that became required or stopped being, another type or constraint are refused and named by their path. | `contracts unit`            |
| CTR-004 | The schema of a contract still reads the message kept on the day the version was released.                                                                                                                                               | `contracts unit`            |
| CTR-005 | Against the base branch no released file is deleted, no sample is changed, and a schema changes only as CTR-003 allows.                                                                                                                  | `pnpm contracts:check` (CI) |
| CTR-010 | Every contract has exactly one row in the map of parties, and every row a contract.                                                                                                                                                      | `contracts unit`            |
| CTR-011 | A command is read by the service it is named after and by nobody else; an event is written by the service it is named after and by nobody else. A command no service sends and an event nobody reads are allowed.                        | `contracts unit`            |
| CTR-012 | A service that reads one version of a contract reads every version somebody writes: a new version gets its readers before its producer.                                                                                                  | `contracts unit`            |
| CTR-020 | The queues of a service are bound to exactly the contracts the map says it reads, on the exchange the map names. An exchange that belongs to the service alone is not counted.                                                           | `<service> unit`            |
| CTR-021 | A consumer handles the released message of every contract it reads: it does not refuse it, and calls one use case.                                                                                                                       | `<service> unit`            |
| CTR-030 | A service writes, through its real adapters, exactly the contracts the map says it writes; each is accepted by `parseMessage()` after JSON and addressed to the exchange the map names.                                                  | `<service> unit`            |

## LOG: structured logs and the correlation id (Step 4.1)

One logger per service, JSON lines, and a correlation id that is read from CLS and never
passed (`docs/adr/0023-structured-logs-and-correlation-id.md`). The logger and the
correlation context are copies in the four services: LOG-001…011 run in each of them
(`<service> unit`), the rest where the rule lives. An e2e app logs to memory
(`test/helpers/log-capture.ts`), and a test reads the lines as their collector would.

| ID      | Requirement                                                                                                                                                                                    | Level                                     |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| LOG-001 | A log line is one JSON object: `level` by name, `time`, `service` (and `process` in the api), the fields, and `msg`.                                                                           | `<service> unit`                          |
| LOG-002 | A line written inside a chain carries its `correlationId`, a child logger included; a line outside a chain has no such field.                                                                  | `<service> unit`                          |
| LOG-003 | The message of a line is the same every time: the values are fields.                                                                                                                           | `unit`                                    |
| LOG-004 | Nothing below `LOG_LEVEL` is written.                                                                                                                                                          | `<service> unit`                          |
| LOG-005 | An error is logged under `err` with its type, message, stack, and the `code` and `details` of ours.                                                                                            | `<service> unit`                          |
| LOG-006 | A secret or an address (`authorization`, `cookie`, `password`, `token`, `secret`, `apiKey`, `email`, …) is never written, as a field, as a field of a field, or one below.                     | `<service> unit`                          |
| LOG-010 | Only a UUID is continued as a correlation id; anything else (a word, a line break, a repeated header) is not.                                                                                  | `<service> unit`                          |
| LOG-011 | Work run as a part of a chain reads its id, two chains under way at once stay apart, a nested chain keeps what the scope around it holds (a transaction), and the chain is left with the work. | `<service> unit`                          |
| LOG-012 | What settles a failed message logs under the correlation id of that message, though the handler has left its scope; a message that names none gets a chain of its own.                         | `<service> unit`                          |
| LOG-013 | A job runs under the `correlationId` of its data, or under a new id when it has none (a scheduler tick), and its run is logged: queue, job, attempt, duration, outcome.                        | `unit`                                    |
| LOG-020 | A use case logs one line: its name, the actor, the duration, and `ok`, the code of the `DomainError`, or `error`. Never the command, never the error itself.                                   | `unit`                                    |
| LOG-021 | An HTTP request is logged once, when it is answered: method, the route as its pattern, status, duration, the actor; inside the chain of the request.                                           | `unit`                                    |
| LOG-030 | The answer to a request names the chain the caller named (`x-correlation-id`).                                                                                                                 | `api`                                     |
| LOG-031 | Every command of the saga and every event of the order carries the correlation id of the request that placed it, also after the answers of inventory and payments.                             | `api`                                     |
| LOG-032 | The api logs the request and its use case under that id.                                                                                                                                       | `api`                                     |
| LOG-033 | The worker logs every delivery and every use case of the saga under that id.                                                                                                                   | `api`                                     |
| LOG-034 | A request without the header, or with one that is not a UUID, starts a chain of its own: its id is on the answer and in the command.                                                           | `api`                                     |
| LOG-035 | A refused request is logged at `warn` with its code, under the id the caller was given; the token of a caller is on no line.                                                                   | `api`                                     |
| LOG-040 | payments names the chain of the command to the provider on every call (`x-correlation-id`), and sends no such header outside a chain.                                                          | `payments adapter`                        |
| LOG-041 | A notification keeps the correlation id of the event that asked for it.                                                                                                                        | `notifications unit`, `notifications api` |
| LOG-042 | A pass of the dispatcher tells its caller what it tried and why a try failed: ids, counts, the reply code of the server. Never the address, never the text of the server.                      | `notifications unit`                      |
| LOG-043 | notifications logs the delivery of an event and its mail under the id of the event; a mail given up is an `error` with the code of the server. The address of the recipient is on no line.     | `notifications api`                       |
| LOG-050 | A line written inside a span carries its `traceId` and `spanId`, beside the correlation id, a child logger included (Step 4.4, `docs/adr/0026-logs-to-loki-and-trace-id.md`).                  | `<service> unit`                          |
| LOG-051 | A line written outside a trace, or with no SDK in the process, has neither field.                                                                                                              | `<service> unit`                          |
| LOG-052 | What a library logs through the Nest logger keeps its stack as `stack`: a stack given alone is never the `context` of the line.                                                                | `<service> unit`                          |
| LOG-053 | A handler that threw is not an error line of the broker library: the delivery has its own (`warn` when it comes again, `error` when parked).                                                   | `<service> unit`                          |
| LOG-054 | A line about a mail is written in the trace its notification kept, though no span is under way; a notification with no trace gives its line none.                                              | `notifications unit`                      |

## TRC: traces (Step 4.3)

One trace from the request that places an order to its mail, through every row that waits
for a timer (`docs/adr/0025-traces-opentelemetry.md`). The carrier of a trace is a copy in
the four services: TRC-001…004 run in each of them. What is tested is our code: the
instrumentations and the waterfall in Tempo were checked by hand (ADR 0025 → Known gaps).

| ID      | Requirement                                                                                                             | Level                |
| ------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------- |
| TRC-001 | Outside a trace nothing is captured: a row written there carries no trace.                                              | `<service> unit`     |
| TRC-002 | Work run in a captured context is a child of the span that captured it, though no trace was under way when it began.    | `<service> unit`     |
| TRC-003 | A link is not continued: the work is not traced and hands no context on; the link still names the span it was taken in. | `unit`               |
| TRC-004 | A carrier is read back from JSON; anything that is not one is no trace.                                                 | `<service> unit`     |
| TRC-010 | A row of the outbox is published in the trace of the request that wrote it.                                             | `unit`               |
| TRC-011 | A row written outside a trace is published outside one.                                                                 | `unit`               |
| TRC-012 | A delayed message keeps its trace as a link and is published outside any.                                               | `unit`               |
| TRC-013 | The publisher names a linked trace in the header `x-trace-link`, and sends no such header otherwise.                    | `unit`               |
| TRC-020 | A use case is a span named after it, with the kind of its actor and its outcome; never an id of the actor.              | `unit`               |
| TRC-021 | A `DomainError` is an outcome of the span; anything else marks it as failed.                                            | `unit`               |
| TRC-030 | A job runs as a span of the trace in its data (`traceparent`); a scheduler tick begins a trace.                         | `unit`               |
| TRC-040 | A send to the mail server is a span `smtp send` that names the server and how it ended, never the address.              | `notifications unit` |

## MET: metrics (Step 4.5)

Every process counts what its entries do and serves it to Prometheus
(`docs/adr/0027-metrics-prometheus.md`). The port `METRICS` and its implementation are copies
in the four services: MET-001…005 and MET-013, MET-016 run in each of them. An e2e test reads
the registry of the application (`test/helpers/metrics.ts`), as its scrape would. The scrape
itself, the exporters and the dashboards were checked by hand (ADR 0027).

| ID      | Requirement                                                                                                                                                   | Level               |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| MET-001 | A metric counts under the labels it declared and no other, names its process on every series, and is one metric however often it is asked for.                | `<service> unit`    |
| MET-002 | A histogram keeps a duration in the buckets of the configuration, or in its own.                                                                              | `<service> unit`    |
| MET-003 | A collected gauge is asked when the metrics are read, every collector of it; one that fails shows no value (never 0), and the read goes through.              | `<service> unit`    |
| MET-004 | An observation made inside a recorded trace keeps `trace_id` and `span_id` as an exemplar; outside a trace, or in one that is not recorded, it keeps none.    | `<service> unit`    |
| MET-005 | `GET /metrics` answers with OpenMetrics; any other path or method is a 404.                                                                                   | `<service> unit`    |
| MET-010 | An HTTP request is observed once, when it is answered: method, the route as its pattern, status, in seconds; a request no route matched is `unmatched`.       | `unit`              |
| MET-011 | A use case is observed by its name and outcome: `ok`, the code of the `DomainError`, or `error`. One built by hand counts nothing.                            | `unit`              |
| MET-012 | A job is observed by queue, name and outcome; a run that went through sets the time of its last success, one that failed does not; a job given up is counted. | `unit`              |
| MET-013 | A delivery is observed by its queue and outcome; a failed one that comes again is counted as retried, one given up as parked.                                 | `<service> unit`    |
| MET-016 | The pool of a process is read when the metrics are read: held, free, and queries that wait; before the client connects it has no sample.                      | `<service> unit`    |
| MET-020 | Every event of an order is counted once, after the commit: nothing while the transaction is open, nothing for a write that is rolled back.                    | `unit`              |
| MET-021 | A failed payment and an attempt that never reached a charge are counted by their cause.                                                                       | `unit`              |
| MET-022 | The cause is a closed set: whatever a provider writes as its reason is `declined`, and never a new value of the label.                                        | `unit`              |
| MET-030 | The api observes a request under the pattern of its route.                                                                                                    | `api`               |
| MET-031 | An order is counted as placed by the process that placed it and as paid by the one that paid it.                                                              | `api`               |
| MET-032 | The use cases are observed in the process that ran them.                                                                                                      | `api`               |
| MET-033 | The worker observes every delivery by its queue, and counts what the relay published.                                                                         | `api`               |
| MET-034 | A payment the provider never answered is counted as `provider_unavailable`, a refused card as `declined`; the reason of the provider is on no series.         | `api`               |
| MET-035 | The worker alone reports the backlog of the outbox and the depth of every BullMQ queue; every process reports its own pool.                                   | `api`               |
| MET-036 | A message the worker gives up is counted as parked, under its queue.                                                                                          | `api`               |
| MET-037 | No label of any process carries an id (of a tenant, an order, a user); a request no route matched is one series; `/metrics` is not on the port of the API.    | `api`               |
| MET-040 | payments observes every call to the provider by operation and status, `no_answer` when none came; a charge id is on no series.                                | `payments adapter`  |
| MET-041 | The state of the circuit is a gauge: closed from the start, open, half-open, closed again; an operation that was not called is counted.                       | `payments adapter`  |
| MET-050 | payments observes the delivery of a command, reports its outbox and its pool, and carries no id on a label.                                                   | `payments api`      |
| MET-051 | inventory does the same.                                                                                                                                      | `inventory api`     |
| MET-052 | notifications observes the delivery of an event and counts its mail as sent, or as given up; no id and no address is on a label.                              | `notifications api` |

## SLO: the objectives of `place` and their alert (Step 4.6)

Two indicators as recording rules of Prometheus, tested with promtool
(`docs/adr/0028-slo-and-alert.md`; `devtools/observability/rules/slo.test.yaml`,
`pnpm test:rules`). The alert of Grafana that reads them, and its mail, were checked by hand
with the provider stopped (ADR 0028).

| ID      | Requirement                                                                                                          | Level   |
| ------- | -------------------------------------------------------------------------------------------------------------------- | ------- |
| SLO-001 | Every attempt is paid: the ratio is 1 and the error budget untouched, whichever process counted.                     | `rules` |
| SLO-002 | The provider is away: the ratio is 0, and the budget of the window is spent many times over.                         | `rules` |
| SLO-003 | Declined cards alone do not lower the ratio.                                                                         | `rules` |
| SLO-004 | No attempt ended in the window: the ratio has no value.                                                              | `rules` |
| SLO-005 | One attempt in a hundred fails on a timeout: the ratio is the objective, and the budget is spent to the end exactly. | `rules` |
| SLO-006 | The latency is the 95th percentile of `POST …/place` alone.                                                          | `rules` |

## HLT: probes and the end of a process (Step 5.3)

Every process says when it can work, and ends what it has begun when it is told to stop
(`docs/adr/0032-probes-and-graceful-shutdown.md`). The rolling update itself was measured by hand
(ADR 0032). The lifecycle and the readiness are copies in the four services: HLT-001…005 and
HLT-020…026 run in each of them.

| ID      | Requirement                                                                                                                | Level                                                       |
| ------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| HLT-001 | A process is ready when everything it needs answers.                                                                       | `unit`                                                      |
| HLT-002 | It is not when one does not: the answer names which, and not why.                                                          | `unit`                                                      |
| HLT-003 | A check that does not answer in 2 s has failed.                                                                            | `unit`                                                      |
| HLT-004 | A process that was told to stop is not ready, whatever answers.                                                            | `unit`                                                      |
| HLT-005 | A change of readiness is one line in the log, not one per probe.                                                           | `unit`                                                      |
| HLT-010 | The api process has no connection to the broker; the worker has.                                                           | `unit`                                                      |
| HLT-011 | The probes answer with no token and no version; the api checks its database only.                                          | `api`, `payments api`, `inventory api`, `notifications api` |
| HLT-012 | A probe leaves no line in the log and no observation.                                                                      | `api`                                                       |
| HLT-013 | With its database away a process is alive and not ready, and no error is logged for it.                                    | `api`, `payments api`, `inventory api`, `notifications api` |
| HLT-014 | Told to stop, a process is alive and not ready.                                                                            | `api`, `payments api`, `inventory api`, `notifications api` |
| HLT-015 | The worker checks its database, Redis and its consumers, and serves its probes only.                                       | `api`                                                       |
| HLT-016 | The other services serve their probes and nothing else.                                                                    | `payments api`, `inventory api`, `notifications api`        |
| HLT-020 | On SIGTERM and SIGINT: not ready, the application closes, the telemetry is sent, exit 0.                                   | `unit`                                                      |
| HLT-021 | The application is waited for as long as the drain may take.                                                               | `unit`                                                      |
| HLT-022 | After that the process says so and exits 1, its telemetry sent.                                                            | `unit`                                                      |
| HLT-023 | An application that fails to close is an error in the log and exit 1.                                                      | `unit`                                                      |
| HLT-024 | A Collector that is away does not hold the exit.                                                                           | `unit`                                                      |
| HLT-025 | Told to stop while it boots, the process exits at once.                                                                    | `unit`                                                      |
| HLT-026 | Told more than once, it closes once.                                                                                       | `unit`                                                      |
| HLT-030 | While the process stops every answer closes its connection, the ones it had begun too.                                     | `unit`                                                      |
| HLT-031 | The HTTP server closes under a client that never stops asking.                                                             | `unit`                                                      |
| HLT-040 | A charge under way at the stop ends, with its rows; its command is acknowledged and no connection to the database is left. | `payments api`                                              |
| HLT-041 | A command that comes after the stop is not taken.                                                                          | `payments api`                                              |
| HLT-042 | The service does not close before its work has ended.                                                                      | `payments api`                                              |
| HLT-044 | Every BullMQ worker is closed and its job waited for; one that cannot be closed does not keep the others.                  | `unit`                                                      |

## SYS: the system as a whole (Step 3.13)

The four services from their images, in the compose project `oms-system`, with their
default configuration (`docker-compose.system.yml`, `docs/adr/0022-system-tests.md`). A
scenario acts through the HTTP API and sees what a client and an operator see: the order,
the charges at the payment provider, the mails of the user. Each rule named here is tested
in full by the service it belongs to; these rows say that the services reach each other.
Level `system`: `devtools/system/test/order-lifecycle.system-spec.ts`, `pnpm test:system`.

| ID      | Requirement                                                                                                                                                                                                                                              | Level    |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| SYS-001 | A placed order whose products are in stock becomes `PAID`: the provider holds one charge of the total of the order under the key `<orderId>:1`, the order carries its id, and the user gets the mails "received" and "paid".                             | `system` |
| SYS-002 | An order whose charge is declined becomes `PAYMENT_FAILED` with the code of the provider, and its stock is given back: placed again, the same order gets the last unit of its product and becomes `PAID` under the key `<orderId>:2`. Four mails in all. | `system` |
| SYS-003 | An order with a product that is not in stock goes back to `DRAFT` with `out_of_stock`: the provider is never asked, and the user gets the mails "received" and "could not be placed".                                                                    | `system` |
| SYS-004 | An order cancelled while the provider is making its charge is answered 202 and becomes `CANCELLED`: the charge is taken back at the provider, the stock is released, and the user gets the mails "received" and "cancelled".                             | `system` |
