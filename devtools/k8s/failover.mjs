// What a client sees while a store of the cluster dies, and whether the data agrees afterwards
// (docs/adr/0034).
//
//   pnpm k8s:failover -- --target postgres     the pod of the primary is deleted
//   pnpm k8s:failover -- --target node         its node is switched off, and on again after --down
//   pnpm k8s:failover -- --target switchover   the primary hands over, as in a planned stop
//   pnpm k8s:failover -- --target rabbitmq     the pod of one node of the broker
//   pnpm k8s:failover -- --target redis | payments
//       --force          no graceful stop: the pod is killed
//       --rate 2 --before 10 --after 60 --down 90      orders a second, and seconds
//
// Orders are created and placed. A 5xx or a lost connection is counted and the request is sent
// again with the SAME Idempotency-Key, when Retry-After says, as a client should. Reads are counted and not repeated. At
// the end everything the API acknowledged is looked for: the orders, their status, and the
// charges at the provider (fake-psp).
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { addressOf } from './addons.mjs';
import { attemptKubectl, kubectl, NAMESPACE, readKubectl, run } from './shell.mjs';

const { values } = parseArgs({
  // pnpm 10 hands the `--` of `pnpm <script> -- --rate 40` on: past it every word is positional
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    target: { type: 'string', default: 'postgres' },
    force: { type: 'boolean', default: false },
    rate: { type: 'string', default: '2' },
    before: { type: 'string', default: '10' },
    after: { type: 'string', default: '60' },
    down: { type: 'string', default: '90' },
  },
});
const seconds = (name) => Number(values[name]) * 1000;
const BASE = addressOf('public', NAMESPACE);
if (!BASE) {
  console.error('the Gateway has no address: pnpm k8s:up, pnpm k8s:deploy');
  process.exit(1);
}
const PSP = 'http://127.0.0.1:4010';
const WORKSPACE = '01990000-0000-7000-8000-a00000000000';
const USER = { email: 'member@acme.test', password: 'Passw0rd!' };
const ORDERS = `/v1/workspaces/${WORKSPACE}/orders`;
// products 1…16 of the seed that are for sale: 17 and 18 have no stock or the last unit of it
const PRODUCTS = [1, 2, 3, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15].map(
  (n) => `01990000-0000-7000-8000-a100000000${n.toString(16).padStart(2, '0')}`,
);
/** Longer than any client of ours would wait. */
const GIVE_UP_MS = 300_000;
const SETTLE_MS = 300_000;
const HEAL_MS = 600_000;

// ── the client ──────────────────────────────────────────────────────────────
let token;
const startedAt = performance.now();
const second = () => Math.floor((performance.now() - startedAt) / 1000);
/** What went wrong, per kind of request: second → outcome → how many. */
const failures = { write: new Map(), read: new Map() };
const times = { write: [], read: [] };

function fail(kind, outcome) {
  const at = failures[kind].get(second()) ?? {};
  failures[kind].set(second(), { ...at, [outcome]: (at[outcome] ?? 0) + 1 });
}

async function call(method, path, { body, key, timeoutMs = 10_000 } = {}) {
  const response = await fetch(new URL(path, BASE), {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      ...(body && { 'content-type': 'application/json' }),
      ...(key && { 'idempotency-key': key }),
    },
    body: body && JSON.stringify(body),
  });
  const text = await response.text();
  const retryAfter = Number(response.headers.get('retry-after') ?? 0);
  // an error of Envoy is a line of text
  const isJson = response.headers.get('content-type')?.includes('json');
  return { status: response.status, retryAfter, body: isJson ? JSON.parse(text) : undefined };
}

const nameOf = (err) => err.cause?.code ?? err.name;

/** Sent until it is answered; every failure on the way is counted. */
async function write(path, body) {
  const key = randomUUID();
  const begun = performance.now();
  for (;;) {
    let answer;
    try {
      answer = await call('POST', path, { body, key });
    } catch (err) {
      answer = { status: nameOf(err) };
    }
    const inProgress = answer.body?.code === 'IDEMPOTENCY_KEY_IN_PROGRESS';
    if (Number.isInteger(answer.status) && answer.status < 500 && !inProgress) {
      times.write.push({ at: second(), ms: performance.now() - begun });
      return answer;
    }
    const byEnvoy = Number.isInteger(answer.status) && !answer.body ? ' of Envoy' : '';
    fail('write', inProgress ? '409 in progress' : `${answer.status}${byEnvoy}`);
    if (performance.now() - begun > GIVE_UP_MS) return answer;
    // some sooner and some later: all at once is what a store that comes back cannot take
    await sleep((answer.retryAfter || 0.5) * 1000 * (0.5 + Math.random()));
  }
}

/** Order id → what was acknowledged for it. */
const acknowledged = new Map();
const refused = [];

async function order() {
  const productId = PRODUCTS[Math.floor(Math.random() * PRODUCTS.length)];
  const created = await write(ORDERS, { items: [{ productId, quantity: 1 }] });
  if (created.status !== 201) return refused.push(`create ${created.status}`);
  const { id } = created.body;
  acknowledged.set(id, 'created');
  const placed = await write(`${ORDERS}/${id}/place`, { version: 0 });
  if (placed.status !== 202) return refused.push(`place ${placed.status} ${placed.body?.code}`);
  acknowledged.set(id, 'placed');
}

async function read() {
  const begun = performance.now();
  try {
    const { status } = await call('GET', `${ORDERS}?limit=20`);
    if (status !== 200) return fail('read', status);
    times.read.push({ at: second(), ms: performance.now() - begun });
  } catch (err) {
    fail('read', nameOf(err));
  }
}

// ── the failure ─────────────────────────────────────────────────────────────
const inNamespace = (...args) => [...args, '--namespace', NAMESPACE];
const field = (what, path) =>
  readKubectl(inNamespace('get', ...what, '--output', `jsonpath={${path}}`));
const primary = () => field(['cluster.postgresql.cnpg.io', 'postgres'], '.status.currentPrimary');

/** Does not wait for the end of the pod: what is measured goes on meanwhile. */
function deletePod(name) {
  const how = values.force ? ['--grace-period=0', '--force'] : [];
  console.log(`${second()} s: delete pod ${name}${values.force ? ' (killed)' : ''}`);
  kubectl(inNamespace('delete', 'pod', name, '--wait=false', ...how));
}

async function switchOff(node) {
  console.log(`${second()} s: ${node} is switched off`);
  run('docker', ['kill', node]);
  void sleep(seconds('down')).then(() => {
    run('docker', ['start', node]);
    console.log(`${second()} s: ${node} is on again`);
  });
}

/** What the plugin of CloudNativePG does: the operator does the rest. */
function switchover() {
  const replicas = field(['cluster.postgresql.cnpg.io', 'postgres'], '.status.instanceNames')
    .replace(/[[\]"]/g, '')
    .split(',')
    .filter((name) => name !== primary());
  const status = {
    targetPrimary: replicas[0],
    targetPrimaryTimestamp: new Date().toISOString(),
    phase: 'Switchover in progress',
    phaseReason: `Switching over to ${replicas[0]}`,
  };
  console.log(`${second()} s: ${primary()} hands over to ${replicas[0]}`);
  kubectl(
    inNamespace(
      ...['patch', 'cluster.postgresql.cnpg.io', 'postgres', '--subresource=status'],
      ...['--type=merge', '--patch', JSON.stringify({ status })],
    ),
  );
}

/**
 * A failure in a cluster that has not healed from the last one measures that one: a replica that
 * has not joined again holds the commits that wait for it.
 */
async function healed() {
  const until = performance.now() + HEAL_MS;
  for (;;) {
    const phase = field(['cluster.postgresql.cnpg.io', 'postgres'], '.status.phase');
    const sql = "SELECT count(*) FROM pg_stat_replication WHERE state = 'streaming'";
    const streaming =
      phase === 'Cluster in healthy state' &&
      readKubectl([
        '--namespace',
        NAMESPACE,
        'exec',
        primary(),
        '-c',
        'postgres',
        '--',
        'psql',
        '-Atc',
        sql,
      ]);
    if (streaming === '2') return;
    if (performance.now() > until) {
      console.error(`the database has not healed: ${phase}, ${streaming || 0} replicas streaming`);
      process.exit(1);
    }
    await sleep(5000);
  }
}

const FAILURES = {
  postgres: () => deletePod(primary()),
  node: () => switchOff(field(['pod', primary()], '.spec.nodeName')),
  switchover,
  rabbitmq: () => deletePod('rabbitmq-server-1'),
  redis: () => deletePod('redis-0'),
  payments: () => deletePod('postgres-payments-1'),
};

/** When another pod is the primary, seen from outside the database. */
async function watchPrimary(before) {
  const until = performance.now() + seconds('after');
  while (performance.now() < until) {
    const { status, stdout } = attemptKubectl(
      inNamespace(
        ...['get', 'cluster.postgresql.cnpg.io', 'postgres'],
        ...['--output', 'jsonpath={.status.currentPrimary}', '--request-timeout=2s'],
      ),
    );
    if (status === 0 && stdout && stdout !== before) {
      return console.log(`${second()} s: ${stdout} is the primary`);
    }
    await sleep(500);
  }
}

// ── the run ─────────────────────────────────────────────────────────────────
await healed();
const login = await call('POST', '/v1/auth/login', { body: USER });
if (login.status !== 200) {
  console.error(`login answered ${login.status}: pnpm k8s:seed?`);
  process.exit(1);
}
token = login.body.accessToken;

const breakIt = FAILURES[values.target];
if (!breakIt) {
  console.error(`--target ${Object.keys(FAILURES).join(' | ')}`);
  process.exit(1);
}

const pending = new Set();
let over = false;
const track = (promise) => {
  pending.add(promise);
  void promise.finally(() => pending.delete(promise));
};
async function every(ms, work) {
  while (!over) {
    track(work());
    await sleep(ms);
  }
}
const firing = [every(1000 / Number(values.rate), order), every(200, read)];

await sleep(seconds('before'));
const was = primary();
const brokenAt = second();
await breakIt();
const watching = ['postgres', 'node', 'switchover'].includes(values.target)
  ? watchPrimary(was)
  : undefined;
await sleep(seconds('after'));
over = true;
await Promise.all([...firing, watching]);
await Promise.all(pending);

// ── the account ─────────────────────────────────────────────────────────────
/** Asked again until it is answered: the failure may not be over yet. */
async function look(path) {
  for (let tries = 1; ; tries += 1) {
    try {
      const answer = await call('GET', path);
      if (answer.status < 500 || tries > 60) return answer;
    } catch (err) {
      if (tries > 60) throw err;
    }
    await sleep(1000);
  }
}

const waiting = new Set(acknowledged.keys());
const ended = {};
const lost = [];
const paid = new Set();
const settleUntil = Date.now() + SETTLE_MS;
while (waiting.size > 0 && Date.now() < settleUntil) {
  for (const id of [...waiting]) {
    const { status, body } = await look(`${ORDERS}/${id}`);
    if (status === 200 && body.status === 'PENDING_PAYMENT') continue;
    waiting.delete(id);
    const wasPlaced = acknowledged.get(id) === 'placed';
    // an order given back by the saga says why; one that says nothing was never placed
    const forgotten = status === 200 && body.status === 'DRAFT' && !body.failureReason;
    if (status !== 200 || (wasPlaced && forgotten)) {
      lost.push(`${id} ${status} ${body?.status}`);
      continue;
    }
    if (body.status === 'PAID') paid.add(id);
    const how = body.failureReason ? `${body.status} (${body.failureReason})` : body.status;
    ended[how] = (ended[how] ?? 0) + 1;
  }
  if (waiting.size > 0) await sleep(2000);
}
const settledAt = second();

/** A row nobody was told about: the same request done twice. */
const strangers = [];
let cursor;
const newestAge = Date.now() - (performance.now() - startedAt);
for (;;) {
  const { body } = await look(`${ORDERS}?limit=100${cursor ? `&cursor=${cursor}` : ''}`);
  const mine = body.items.filter((o) => Date.parse(o.createdAt) >= newestAge);
  strangers.push(...mine.filter((o) => !acknowledged.has(o.id)).map((o) => o.id));
  cursor = body.nextCursor;
  if (mine.length < body.items.length || !cursor) break;
}

const charges = (await (await fetch(`${PSP}/charges`)).json()).filter(
  ({ reference, status }) => acknowledged.has(reference) && status === 'succeeded',
);
const chargesOf = new Map();
for (const { reference } of charges) {
  chargesOf.set(reference, (chargesOf.get(reference) ?? 0) + 1);
}
const twice = [...chargesOf].filter(([, count]) => count > 1);
const unpaid = [...chargesOf.keys()].filter((id) => !paid.has(id));
const uncharged = [...paid].filter((id) => !chargesOf.has(id));

const percentiles = (answers) => {
  const sorted = answers.map(({ ms }) => ms).sort((a, b) => a - b);
  const at = (share) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
  return `p50 ${at(0.5).toFixed(0)} ms, p95 ${at(0.95).toFixed(0)} ms, max ${at(1).toFixed(0)} ms`;
};
for (const kind of ['write', 'read']) {
  const at = [...failures[kind]].sort(([a], [b]) => a - b);
  const total = at.reduce((n, [, kinds]) => n + Object.values(kinds).reduce((a, b) => a + b, 0), 0);
  const window = total > 0 ? `, from ${at[0][0]} s to ${at.at(-1)[0]} s` : '';
  console.log(`${kind}s answered ${times[kind].length}, errors ${total}${window}`);
  console.log(`  before: ${percentiles(times[kind].filter(({ at }) => at < brokenAt))}`);
  console.log(`  after:  ${percentiles(times[kind].filter(({ at }) => at >= brokenAt))}`);
  for (const [when, kinds] of at) console.log(`  at ${when} s: ${JSON.stringify(kinds)}`);
}
console.log(`acknowledged ${acknowledged.size} orders, ended by ${settledAt} s:`, ended);
if (refused.length > 0) {
  const kinds = {};
  for (const what of refused) kinds[what] = (kinds[what] ?? 0) + 1;
  console.log('refused:', kinds);
}
console.log(
  `lost ${lost.length}, done twice ${strangers.length}, charged twice ${twice.length}, ` +
    `charged and not paid ${unpaid.length}, paid and not charged ${uncharged.length}, ` +
    `still waiting ${waiting.size}`,
);
for (const line of [...lost, ...waiting]) console.log(`  ${line}`);
const wrong =
  lost.length + strangers.length + twice.length + unpaid.length + uncharged.length + waiting.size;
process.exitCode = wrong === 0 ? 0 : 1;
