// The local cluster and its registry (docs/adr/0029).
//
//   pnpm k8s:up      create them with the add-ons, the operators and the autoscalers
//                    (addons.mjs, operators.mjs, autoscaling.mjs), or start what was stopped;
//                    safe to repeat
//   pnpm k8s:stop    stop the nodes and the registry: the memory is free, the cluster is kept
//   pnpm k8s:down    delete the cluster and the data of its stores; the registry keeps its images
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { installGateway, startProvider, stopProvider } from './addons.mjs';
import { installAutoscaling } from './autoscaling.mjs';
import { installOperators } from './operators.mjs';
import { attempt, attemptKubectl, CLUSTER, kubectl, read, REGISTRY, ROOT, run } from './shell.mjs';

const REGISTRY_NAME = 'oms-registry';
const REGISTRY_IMAGE = 'registry:2.8.3';
/** The network kind puts its nodes in. */
const NETWORK = 'kind';

function nodes() {
  const names = read('docker', [
    ...['ps', '--all', '--format', '{{.Names}}'],
    ...['--filter', `label=io.x-k8s.kind.cluster=${CLUSTER}`],
  ]);
  return names.split(/\r?\n/).filter(Boolean);
}

/** `undefined`: there is no such container. */
function isRunning(container) {
  const { status, stdout } = attempt('docker', [
    ...['inspect', '--type', 'container', '--format', '{{.State.Running}}', container],
  ]);
  return status === 0 ? stdout.trim() === 'true' : undefined;
}

function startRegistry() {
  const running = isRunning(REGISTRY_NAME);
  if (running) return;
  if (running === false) return run('docker', ['start', REGISTRY_NAME]);
  run('docker', [
    ...['run', '--detach', '--name', REGISTRY_NAME],
    // this machine only: the registry asks nobody for a password
    ...['--publish', '127.0.0.1:5001:5000'],
    ...['--volume', 'oms-registry-data:/var/lib/registry'],
    REGISTRY_IMAGE,
  ]);
}

function startCluster() {
  const existing = nodes();
  if (existing.length > 0) return run('docker', ['start', ...existing]);
  run('kind', ['create', 'cluster', '--config', join(ROOT, 'devtools', 'k8s', 'kind.yaml')]);
}

/**
 * An image is named `localhost:5001/…` everywhere. On a node localhost is the node itself, so
 * its containerd is told where that registry really is: in the same Docker network, by name.
 */
function connectRegistry() {
  const networks = read('docker', [
    ...['inspect', '--format', '{{json .NetworkSettings.Networks}}', REGISTRY_NAME],
  ]);
  if (!(NETWORK in JSON.parse(networks))) {
    run('docker', ['network', 'connect', NETWORK, REGISTRY_NAME]);
  }
  const folder = `/etc/containerd/certs.d/${REGISTRY}`;
  for (const node of nodes()) {
    run('docker', ['exec', node, 'mkdir', '-p', folder]);
    run('docker', ['exec', '-i', node, 'cp', '/dev/stdin', `${folder}/hosts.toml`], {
      input: `[host."http://${REGISTRY_NAME}:5000"]\n`,
    });
  }
}

async function waitForNodes() {
  const ready = () => attemptKubectl(['get', '--raw', '/readyz']);
  for (let tries = 1; ready().status !== 0; tries += 1) {
    if (tries === 180) {
      console.error('the API server does not answer');
      process.exit(1);
    }
    await sleep(1000);
  }
  kubectl(['wait', '--for=condition=Ready', 'nodes', '--all', '--timeout=180s']);
}

async function up() {
  startRegistry();
  startCluster();
  // kind starts its nodes with Docker: stopped means stopped, and `k8s:up` starts them
  run('docker', ['update', '--restart=no', ...nodes()]);
  connectRegistry();
  await waitForNodes();
  await installGateway();
  await installAutoscaling();
  await installOperators();
  startProvider();
  kubectl(['get', 'nodes']);
}

function stop() {
  stopProvider();
  const running = [...nodes(), REGISTRY_NAME].filter((name) => isRunning(name));
  if (running.length > 0) run('docker', ['stop', ...running]);
}

function down() {
  stopProvider();
  run('kind', ['delete', 'cluster', '--name', CLUSTER]);
}

const command = { up, stop, down }[process.argv[2]];
if (!command) {
  console.error('usage: cluster.mjs up | stop | down');
  process.exit(1);
}
await command();
