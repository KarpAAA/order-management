// What the cluster needs to change the number of copies by itself (docs/adr/0036). `pnpm k8s:up`
// installs both; safe to repeat.
//   metrics-server  the CPU and the memory of every pod, now: what a HorizontalPodAutoscaler reads
//   KEDA            the length of a queue, as a metric for one; it makes the HPA itself
import { installRelease } from './install.mjs';
import { kubectl, readKubectl } from './shell.mjs';

const METRICS_SERVER = 'v0.9.1';
const KEDA = '2.21.1';

/**
 * The kubelets of kind serve a certificate they signed themselves, which metrics-server does not
 * trust: it reads nothing and is never ready. A node of a real cluster has one of the cluster's
 * authority.
 */
const INSECURE_TLS = '--kubelet-insecure-tls';

function trustTheKubelets() {
  const deployment = ['deployment/metrics-server', '--namespace', 'kube-system'];
  const args = readKubectl([
    ...['get', ...deployment],
    ...['--output', 'jsonpath={.spec.template.spec.containers[0].args}'],
  ]);
  if (args.includes(INSECURE_TLS)) return;
  const patch = [
    { op: 'add', path: '/spec/template/spec/containers/0/args/-', value: INSECURE_TLS },
  ];
  kubectl(['patch', ...deployment, '--type', 'json', '--patch', JSON.stringify(patch)]);
}

export async function installAutoscaling() {
  await installRelease({
    manifest: `https://github.com/kubernetes-sigs/metrics-server/releases/download/${METRICS_SERVER}/components.yaml`,
    namespace: 'kube-system',
    deployments: ['metrics-server'],
    version: METRICS_SERVER,
    adjust: trustTheKubelets,
  });
  // the CRDs are in the manifest of the release
  await installRelease({
    manifest: `https://github.com/kedacore/keda/releases/download/v${KEDA}/keda-${KEDA}.yaml`,
    namespace: 'keda',
    deployments: ['keda-operator', 'keda-metrics-apiserver', 'keda-admission'],
    version: KEDA,
  });
}
