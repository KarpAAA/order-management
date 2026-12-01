// The operators of the stores (docs/adr/0034): a controller with the knowledge of one system.
// `pnpm k8s:up` installs them; what they are to run is in k8s/overlays/local/stores.
import { installRelease } from './install.mjs';
import { kubectl } from './shell.mjs';

const CERT_MANAGER = 'v1.21.3';
const RABBITMQ_OPERATOR = '2.23.3';
const CNPG = '1.30.2';
const CNPG_NAMESPACE = 'cnpg-system';
const CNPG_DEPLOYMENT = 'cnpg-controller-manager';

/** One of two leads; the other takes over when it goes, and they are on different nodes. */
const TWO_COPIES = {
  spec: {
    replicas: 2,
    template: {
      spec: {
        topologySpreadConstraints: [
          {
            maxSkew: 1,
            topologyKey: 'kubernetes.io/hostname',
            whenUnsatisfiable: 'DoNotSchedule',
            labelSelector: { matchLabels: { 'app.kubernetes.io/name': 'cloudnative-pg' } },
            // counts the pods of one version, or the last one of an update has no node
            matchLabelKeys: ['pod-template-hash'],
          },
        ],
      },
    },
  },
};

export async function installOperators() {
  // the certificates of the webhooks of the RabbitMQ operator are made by it
  await installRelease({
    manifest: `https://github.com/cert-manager/cert-manager/releases/download/${CERT_MANAGER}/cert-manager.yaml`,
    namespace: 'cert-manager',
    deployments: ['cert-manager', 'cert-manager-cainjector', 'cert-manager-webhook'],
    version: CERT_MANAGER,
  });
  await installRelease({
    manifest: `https://github.com/rabbitmq/cluster-operator/releases/download/v${RABBITMQ_OPERATOR}/cluster-operator.yml`,
    namespace: 'rabbitmq-system',
    deployments: ['rabbitmq-cluster-operator'],
    version: RABBITMQ_OPERATOR,
  });
  await installRelease({
    manifest: `https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v${CNPG}/cnpg-${CNPG}.yaml`,
    namespace: CNPG_NAMESPACE,
    deployments: [CNPG_DEPLOYMENT],
    version: CNPG,
  });
  // The operator promotes a replica. One copy on the node that died with the primary would be
  // five minutes with no failover: that is how long Kubernetes waits before it starts another.
  const operator = [`deployment/${CNPG_DEPLOYMENT}`, '--namespace', CNPG_NAMESPACE];
  kubectl(['patch', ...operator, '--patch', JSON.stringify(TWO_COPIES)]);
  kubectl(['rollout', 'status', ...operator, '--timeout=300s']);
}
