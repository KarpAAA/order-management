// The observability stack of the local cluster (docs/adr/0038).
//
//   pnpm k8s:grafana   Grafana on http://localhost:3001, for as long as the command runs
import { pathToFileURL } from 'node:url';

import { OBSERVABILITY } from './release.mjs';
import { kubectl } from './shell.mjs';

const NAMESPACE = 'observability';
/** The port of the Grafana of compose: the links of a mail name it, and one of the two runs. */
const PORT = 3001;
const WORKLOADS = [
  'statefulset/prometheus',
  'statefulset/loki',
  'statefulset/tempo',
  'daemonset/alloy',
  'deployment/otel-collector',
  'deployment/kube-state-metrics',
  'deployment/grafana',
];

const inNamespace = (...args) => ['--namespace', NAMESPACE, ...args];

export const applyObservability = () => kubectl(['apply', '--kustomize', OBSERVABILITY]);

/** No process needs it to run, but one that starts before it loses its first spans. */
export function waitForObservability() {
  for (const name of WORKLOADS) {
    kubectl(inNamespace('rollout', 'status', name, '--timeout=600s'));
  }
}

/**
 * Not a route of the Gateway: whoever reaches this Grafana is its administrator. A forward ends
 * with its pod: after a rollout of Grafana the command is given again.
 */
function openGrafana() {
  console.log(`http://localhost:${PORT}/dashboards  (Ctrl+C ends it)`);
  const address = ['--address', '127.0.0.1'];
  kubectl(inNamespace('port-forward', ...address, 'service/grafana', `${PORT}:3000`));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== 'grafana') {
    console.error('usage: observability.mjs grafana');
    process.exit(1);
  }
  openGrafana();
}
