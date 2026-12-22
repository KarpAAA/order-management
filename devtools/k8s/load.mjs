// A steady stream of requests through the Gateway, and how they ended (docs/adr/0031, 0032):
// what each got, how long it took, and which pod answered.
//
//   pnpm k8s:load                          40 a second for 20 seconds
//   pnpm k8s:load -- --rate 300 --seconds 60
//   pnpm k8s:load -- --restart             replaces every pod of the api meanwhile
//   pnpm k8s:load -- --url http://127.0.0.1:3000    past the Gateway (kubectl port-forward)
//
// Four of five requests read the list of orders, one creates a draft. The rate does not wait
// for the answers: a slow api gets as many requests as a fast one. Nothing is sent again: an
// error here is an error a client has seen.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { addressOf } from './addons.mjs';
import { attemptKubectl, CONTEXT, KUBECTL, NAMESPACE, readKubectl } from './shell.mjs';

const { values } = parseArgs({
  // pnpm 10 hands the `--` of `pnpm <script> -- --rate 40` on: past it every word is positional
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    url: { type: 'string' },
    rate: { type: 'string', default: '40' },
    seconds: { type: 'string', default: '20' },
    restart: { type: 'boolean', default: false },
  },
});
const RATE = Number(values.rate);
const SECONDS = Number(values.seconds);
const BASE = values.url ?? addressOf('public', NAMESPACE);
if (!BASE) {
  console.error('the Gateway has no address: pnpm k8s:up, pnpm k8s:deploy');
  process.exit(1);
}

const WORKSPACE = '01990000-0000-7000-8000-a00000000000';
const PRODUCT = '01990000-0000-7000-8000-a10000000001';
const USER = { email: 'member@acme.test', password: 'Passw0rd!' };
const ORDERS = `/v1/workspaces/${WORKSPACE}/orders`;

// connections are kept, as the ones of a real client are
const agent = new http.Agent({ keepAlive: true, maxSockets: 50 });

/** One request: its status, or the code of the error that ended it. */
function send(method, path, { token, body } = {}) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const done = (outcome, text) =>
      resolve({ outcome, ms: performance.now() - startedAt, text: text ?? '' });
    const req = http.request(
      new URL(path, BASE),
      {
        method,
        agent,
        timeout: 10_000,
        headers: {
          ...(token && { authorization: `Bearer ${token}` }),
          ...(body && { 'content-type': 'application/json' }),
          ...(method === 'POST' && { 'idempotency-key': randomUUID() }),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => done(String(res.statusCode), text));
        res.on('error', (err) => done(err.code ?? err.message));
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (err) => done(err.code ?? err.message));
    req.end(body && JSON.stringify(body));
  });
}

/** Requests each pod of the api has answered since its start, as its own metrics say. */
function answered() {
  const pods = readKubectl([
    ...['get', 'pods', '--namespace', NAMESPACE, '--selector', 'app.kubernetes.io/name=api'],
    ...['--output', 'jsonpath={.items[*].metadata.name}'],
  ]);
  const counts = new Map();
  for (const pod of pods.split(' ').filter(Boolean)) {
    const { status, stdout } = attemptKubectl([
      ...['get', '--raw', `/api/v1/namespaces/${NAMESPACE}/pods/${pod}:9464/proxy/metrics`],
    ]);
    // a pod that is starting or gone has no metrics
    if (status !== 0) continue;
    const total = [...stdout.matchAll(/^http_request_duration_seconds_count\{.*\} (\d+)/gm)]
      .map(([, count]) => Number(count))
      .reduce((sum, count) => sum + count, 0);
    counts.set(pod, total);
  }
  return counts;
}

/** Every pod of the api is replaced; how long until the last old one has left. */
function restart() {
  const kubectl = (args) =>
    new Promise((resolve) => {
      const child = spawn(KUBECTL, ['--context', CONTEXT, '--namespace', NAMESPACE, ...args], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let out = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.on('close', () => resolve(out.trim()));
    });
  const pods = ['get', 'pods', '--selector', 'app.kubernetes.io/name=api', '--output', 'name'];
  return (async () => {
    const old = (await kubectl(pods)).split(/\s+/);
    const startedAt = Date.now();
    await kubectl(['rollout', 'restart', 'deployment/api']);
    await kubectl(['rollout', 'status', 'deployment/api', '--timeout=300s']);
    const rolledOut = Date.now();
    for (;;) {
      const left = (await kubectl(pods)).split(/\s+/).filter((pod) => old.includes(pod));
      if (left.length === 0) break;
      await sleep(500);
    }
    const seconds = (from, to) => ((to - from) / 1000).toFixed(0);
    console.log(
      `rollout ${seconds(startedAt, rolledOut)} s, the last old pod gone after ${seconds(startedAt, Date.now())} s`,
    );
  })();
}

const login = await send('POST', '/v1/auth/login', { body: USER });
if (login.outcome !== '200') {
  console.error(`login answered ${login.outcome}: is the api up and the database seeded?`);
  process.exit(1);
}
const token = JSON.parse(login.text).accessToken;
console.log(`${BASE}, ${RATE} a second`);

const before = values.restart ? new Map() : answered();
const outcomes = new Map();
const times = [];
/** second → outcome → how many, of what went wrong. */
const failures = new Map();
const pending = new Set();
let sent = 0;
let over = false;
const startedAt = performance.now();

function fire() {
  sent += 1;
  const request =
    sent % 5 === 0
      ? send('POST', ORDERS, { token, body: { items: [{ productId: PRODUCT, quantity: 1 }] } })
      : send('GET', `${ORDERS}?limit=20`, { token });
  pending.add(request);
  const second = Math.floor((performance.now() - startedAt) / 1000);
  void request.then(({ outcome, ms }) => {
    pending.delete(request);
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
    times.push(ms);
    if (outcome.startsWith('2')) return;
    const inSecond = failures.get(second) ?? {};
    failures.set(second, { ...inSecond, [outcome]: (inSecond[outcome] ?? 0) + 1 });
  });
}

async function keepFiring() {
  while (!over) {
    const due = ((performance.now() - startedAt) / 1000) * RATE;
    while (sent < due) fire();
    await sleep(5);
  }
}

const firing = keepFiring();
if (values.restart) {
  await sleep(5000);
  console.log('restart at 5 s');
  await restart();
  await sleep(5000);
} else {
  await sleep(SECONDS * 1000);
}
over = true;
await firing;
await Promise.all(pending);
agent.destroy();

times.sort((a, b) => a - b);
const percentile = (share) => times[Math.min(times.length - 1, Math.floor(times.length * share))];
const failed = [...outcomes].filter(([outcome]) => !outcome.startsWith('2'));
const errors = failed.reduce((sum, [, count]) => sum + count, 0);
console.log(`sent ${sent}, errors ${errors}`);
for (const [outcome, count] of outcomes) console.log(`  ${outcome}: ${count}`);
for (const [second, kinds] of [...failures].sort(([a], [b]) => a - b)) {
  console.log(`  at ${second} s: ${JSON.stringify(kinds)}`);
}
console.log(
  `p50 ${percentile(0.5).toFixed(0)} ms, p95 ${percentile(0.95).toFixed(0)} ms, max ${times.at(-1).toFixed(0)} ms`,
);
if (!values.restart) {
  for (const [pod, count] of answered()) console.log(`  ${pod}: ${count - (before.get(pod) ?? 0)}`);
}
process.exitCode = errors === 0 ? 0 : 1;
