// What the cluster itself has, beside what we deploy into it (docs/adr/0031): the controller
// of the Gateway API, and what gives a Service of type LoadBalancer an address. `pnpm k8s:up`
// installs both; safe to repeat.
import { installRelease } from './install.mjs';
import { attempt, attemptKubectl, CLUSTER, kubectl, read, run } from './shell.mjs';

/** Its compatibility matrix names the Kubernetes version of kind.yaml. */
const ENVOY_GATEWAY = 'v1.10.0';
const ENVOY_GATEWAY_NAMESPACE = 'envoy-gateway-system';
/** What Envoy Gateway writes on the Service it makes for a Gateway. */
const OWNER = 'gateway.envoyproxy.io/owning-gateway';

const PROVIDER_NAME = 'oms-cloud-provider';
const PROVIDER_IMAGE =
  'registry.k8s.io/cloud-provider-kind/cloud-controller-manager:v0.12.0@sha256:1b97632e5dfec8f83c7e970cf18cedb9e6b707e272011d712cabf6ab59d323c9';
const PROVIDER_LABEL = 'io.x-k8s.cloud-provider-kind';

/**
 * Two controllers on two nodes (docs/adr/0037). The proxies learn the addresses of the pods from
 * it: with the one copy of the release gone with its node, they kept sending to a pod that was
 * gone and never heard of its successor. Every copy serves the proxies; one leads the rest.
 */
const CONTROLLER = {
  spec: {
    replicas: 2,
    template: {
      spec: {
        topologySpreadConstraints: [
          {
            topologyKey: 'kubernetes.io/hostname',
            maxSkew: 1,
            whenUnsatisfiable: 'DoNotSchedule',
            labelSelector: { matchLabels: { 'control-plane': 'envoy-gateway' } },
            matchLabelKeys: ['pod-template-hash'],
          },
        ],
      },
    },
  },
};

/** Its manifest brings the CRDs of the Gateway API. */
export const installGateway = () =>
  installRelease({
    manifest: `https://github.com/envoyproxy/gateway/releases/download/${ENVOY_GATEWAY}/install.yaml`,
    namespace: ENVOY_GATEWAY_NAMESPACE,
    deployments: ['envoy-gateway'],
    version: ENVOY_GATEWAY,
    adjust: () =>
      kubectl([
        ...['patch', 'deployment/envoy-gateway', '--namespace', ENVOY_GATEWAY_NAMESPACE],
        ...['--type', 'strategic', '--patch', JSON.stringify(CONTROLLER)],
      ]),
  });

/**
 * The cloud of the local cluster: it runs a container for every Service of type LoadBalancer
 * and publishes its port on the host. Its own implementation of the Gateway API stays off.
 */
export function startProvider() {
  const { status, stdout } = attempt('docker', [
    ...['inspect', '--type', 'container', '--format', '{{.State.Running}}', PROVIDER_NAME],
  ]);
  if (status === 0 && stdout.trim() === 'true') return;
  stopProvider();
  run('docker', [
    ...['run', '--detach', '--name', PROVIDER_NAME, '--network', 'kind'],
    // it starts and removes the containers of the load balancers
    ...['--volume', '/var/run/docker.sock:/var/run/docker.sock'],
    PROVIDER_IMAGE,
    ...['--enable-lb-port-mapping', '--enable-default-ingress=false'],
    ...['--gateway-channel', 'disabled'],
  ]);
}

const balancers = (...filters) =>
  read('docker', [
    ...['ps', '--all', '--format', '{{.Names}}'],
    ...['--filter', `label=${PROVIDER_LABEL}.cluster=${CLUSTER}`],
    ...filters.flatMap((filter) => ['--filter', filter]),
  ])
    .split(/\r?\n/)
    .filter(Boolean);

/** The provider and its load balancers: it makes them again when it is started. */
export function stopProvider() {
  attempt('docker', ['rm', '--force', PROVIDER_NAME, ...balancers()]);
}

/**
 * Where a Gateway is reached from this machine, or `undefined` while it is not. The address it
 * has in the cluster is one of the Docker network, which Windows has no way into. The port its
 * load balancer publishes on the host is another at every start of the provider.
 */
export function addressOf(gateway, namespace) {
  const { stdout } = attemptKubectl([
    ...['get', 'services', '--namespace', ENVOY_GATEWAY_NAMESPACE],
    ...['--selector', `${OWNER}-name=${gateway},${OWNER}-namespace=${namespace}`],
    ...['--output', 'jsonpath={.items[*].metadata.name}'],
  ]);
  if (!stdout) return undefined;
  const name = `${CLUSTER}/${ENVOY_GATEWAY_NAMESPACE}/${stdout.trim()}`;
  const [balancer] = balancers(`label=${PROVIDER_LABEL}.loadbalancer.name=${name}`);
  if (!balancer) return undefined;
  const { status, stdout: ports } = attempt('docker', ['port', balancer, '80/tcp']);
  const port = status === 0 ? ports.trim().split(/\r?\n/)[0].replace(/^.*:/, '') : '';
  return port ? `http://127.0.0.1:${port}` : undefined;
}
