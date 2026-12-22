// The stores of the local cluster (docs/adr/0034): applied, and waited for. A process that starts
// before its store dies and is started again, but a migration would fail the deploy.
import { STORES } from './release.mjs';
import { kubectl, NAMESPACE, readKubectl } from './shell.mjs';

const POOLERS = ['pgbouncer', 'pgbouncer-ro'];
const BROKER = 'rabbitmq';
const TIMEOUT = '--timeout=600s';

const inNamespace = (...args) => ['--namespace', NAMESPACE, ...args];
const waitFor = (condition, ...what) =>
  kubectl(inNamespace('wait', `--for=${condition}`, ...what, TIMEOUT));

export function applyStores() {
  kubectl(['apply', '--kustomize', STORES]);
  waitFor('condition=Ready', 'clusters.postgresql.cnpg.io', '--all');
  kubectl(inNamespace('rollout', 'status', 'statefulset/redis', TIMEOUT));
  // all three nodes: a queue gets its copies when it is declared, on the nodes there are
  waitFor('condition=AllReplicasReady', `rabbitmqclusters.rabbitmq.com/${BROKER}`);
  // the migrations give these roles their rights
  waitFor('jsonpath={.status.applied}=true', 'databaseroles.postgresql.cnpg.io', '--all');
  for (const name of POOLERS) {
    waitFor('create', `deployment/${name}`);
    kubectl(inNamespace('rollout', 'status', `deployment/${name}`, TIMEOUT));
  }
}

/**
 * Every queue has a copy on every node. One that was declared while a node was away has fewer,
 * works all the same, and is gone with the next node: nothing else would tell.
 */
export function checkQueues() {
  const pod = `${BROKER}-server-0`;
  const ctl = (...args) =>
    readKubectl(inNamespace('exec', pod, '--container', 'rabbitmq', '--', ...args));
  const nodes = JSON.parse(ctl('rabbitmqctl', 'cluster_status', '--formatter', 'json'));
  const expected = nodes.disk_nodes.length;
  const list = ['rabbitmqctl', 'list_queues', 'name', 'members', '--formatter', 'json', '--silent'];
  const queues = JSON.parse(ctl(...list));
  const short = queues.filter(({ members }) => members.length < expected);
  if (short.length === 0) return console.log(`${queues.length} queues, ${expected} copies of each`);
  for (const { name, members } of short) console.error(`${name}: ${members.length} of ${expected}`);
  console.error(`grow them: kubectl exec ${pod} -- rabbitmq-queues grow <node> all`);
  process.exit(1);
}
