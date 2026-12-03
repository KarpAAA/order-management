// `pnpm k8s:check`: what can be said about the manifests without a cluster (docs/adr/0030).
// They build, they are valid objects of the Kubernetes version of devtools/k8s/kind.yaml, and
// the rules of this project hold. Runs in the CI job `static`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseAllDocuments } from 'yaml';

import { ensureSecrets, IMAGES, PLATFORM, STORES, writeRelease } from './release.mjs';
import { attempt, KUBECTL, read, ROOT } from './shell.mjs';

const KUBECONFORM = 'ghcr.io/yannh/kubeconform:v0.7.0';
// the schemas of the Gateway API and of Envoy Gateway, which Kubernetes itself does not have
const CRD_SCHEMAS =
  'https://raw.githubusercontent.com/datreeio/CRDs-catalog/b50f3fbc45169a14b6d2d3f767b32fd96ef4a3fa/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json';
/** The paths the outside may ask for. */
const PUBLIC_PATHS = ['/v1'];
const VERSION = readFileSync(join(ROOT, 'devtools', 'k8s', 'kind.yaml'), 'utf8').match(
  /kindest\/node:v([\d.]+)/,
)[1];

ensureSecrets();
const release = writeRelease(
  new Map([...IMAGES.keys()].map((image) => [image, 'check'])),
  '.check',
);
const rendered = [PLATFORM, STORES, release.migrations, release.services].map((path) =>
  read(KUBECTL, ['kustomize', path]),
);

const { status } = attempt(
  'docker',
  [
    'run',
    '--rm',
    '--interactive',
    KUBECONFORM,
    '-strict',
    ...['-schema-location', 'default', '-schema-location', CRD_SCHEMAS],
    '-summary',
    '-kubernetes-version',
    VERSION,
  ],
  { input: rendered.join('\n---\n'), stdio: ['pipe', 'inherit', 'inherit'] },
);
if (status !== 0) process.exit(status ?? 1);

const objects = rendered.flatMap((text) => parseAllDocuments(text).map((doc) => doc.toJS()));
const problems = [];
const expect = (ok, problem) => ok || problems.push(problem);

/** The settings a service knows: the keys of its env.schema.ts. */
const settingsOf = (service) => {
  const source = readFileSync(join(ROOT, 'services', service, 'src/config/env.schema.ts'), 'utf8');
  return new Set([...source.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm)].map((match) => match[1]));
};

/** `localhost:5001/oms-payments:check` → payments */
const serviceOf = (image) => IMAGES.get(image.replace(/^.*\//, '').replace(/:.*$/, ''))?.service;

/** The default a setting of a service has, as its env.schema.ts writes it. */
const defaultOf = (service, key) => {
  const source = readFileSync(join(ROOT, 'services', service, 'src/config/env.schema.ts'), 'utf8');
  return Number(
    source.match(new RegExp(`^  ${key}:.*\\.default\\(([\\d_]+)\\)`, 'm'))[1].replaceAll('_', ''),
  );
};

const byName = (kind, name) => objects.find((o) => o.kind === kind && o.metadata.name === name);

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'Deployment' && kind !== 'Job') continue;
  const pod = spec.template.spec;
  const at = `${kind} ${metadata.name}`;
  expect(pod.enableServiceLinks === false, `${at}: enableServiceLinks is not false`);
  expect(pod.automountServiceAccountToken === false, `${at}: has a token of the API server`);
  expect(pod.securityContext?.runAsNonRoot === true, `${at}: may run as root`);

  for (const { image, resources, envFrom = [], env = [], securityContext } of pod.containers) {
    const service = serviceOf(image);
    if (service === undefined) {
      problems.push(`${at}: ${image} is not an image of devtools/k8s/release.mjs`);
      continue;
    }
    expect(image.endsWith(':check'), `${at}: ${image} takes no tag from the release`);
    expect(securityContext?.readOnlyRootFilesystem === true, `${at}: may write to its image`);
    expect(resources?.requests?.cpu && resources.requests.memory, `${at}: requests are missing`);
    expect(resources?.limits?.memory, `${at}: no limit of memory`);
    // a limit of CPU makes the process wait on a node that has nothing else to do
    expect(!resources?.limits?.cpu, `${at}: has a limit of CPU`);

    const sources = envFrom.map(({ configMapRef, secretRef }) =>
      configMapRef ? byName('ConfigMap', configMapRef.name) : byName('Secret', secretRef.name),
    );
    expect(!sources.includes(undefined), `${at}: reads a ConfigMap or a Secret that is not made`);
    const keys = [
      ...sources.flatMap((s) => Object.keys(s?.data ?? {})),
      ...env.map(({ name }) => name),
    ];
    if (kind === 'Job') {
      expect(keys.join() === 'DATABASE_ADMIN_URL', `${at}: gets ${keys}, not the owner alone`);
      continue;
    }
    expect(!keys.includes('DATABASE_ADMIN_URL'), `${at}: gets the owner of the tables`);
    // a setting nobody reads is a misspelt one: zod ignores it and takes the default
    const known = settingsOf(service);
    for (const key of keys) expect(known.has(key), `${at}: ${key} is not in env.schema.ts`);
  }

  if (kind === 'Deployment') {
    const [app] = pod.containers;
    for (const probe of ['startupProbe', 'livenessProbe', 'readinessProbe']) {
      const port = app[probe]?.httpGet?.port;
      expect(
        app.ports.some(({ name }) => name === port),
        `${at}: ${probe} asks a port it does not have`,
      );
    }
    // a restart does not bring back what is somewhere else
    expect(app.livenessProbe?.httpGet?.path === '/health/live', `${at}: liveness asks too much`);
    expect(spec.strategy?.rollingUpdate?.maxUnavailable === 0, `${at}: may update with fewer pods`);
    const service = serviceOf(app.image);
    const settings = app.envFrom.map(({ configMapRef }) => byName('ConfigMap', configMapRef?.name));
    const set = settings.map((map) => map?.data?.SHUTDOWN_DRAIN_TIMEOUT_MS).find(Boolean);
    const drainMs = Number(set ?? defaultOf(service, 'SHUTDOWN_DRAIN_TIMEOUT_MS'));
    const pauseMs = (app.lifecycle?.preStop?.sleep?.seconds ?? 0) * 1000;
    // and the 3 s the telemetry may take
    expect(
      pauseMs + drainMs + 3000 < pod.terminationGracePeriodSeconds * 1000,
      `${at}: would be killed before its drain is over`,
    );
    const labels = Object.entries(spec.selector.matchLabels);
    expect(
      labels.every(([key, value]) => spec.template.metadata.labels[key] === value),
      `${at}: its selector does not find its pods`,
    );
  }
}

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'HorizontalPodAutoscaler' && kind !== 'ScaledObject') continue;
  const at = `${kind} ${metadata.name}`;
  const target = byName('Deployment', spec.scaleTargetRef.name);
  if (!target) {
    problems.push(`${at}: there is no Deployment ${spec.scaleTargetRef.name}`);
    continue;
  }
  // apply sets a number of the manifest back at every deploy, under whatever load there is
  expect(target.spec.replicas === undefined, `${at}: its Deployment has copies in the manifest`);
  if (kind === 'HorizontalPodAutoscaler') {
    const shares = spec.metrics.filter(({ resource }) => resource?.target.type === 'Utilization');
    const requests = (name) =>
      target.spec.template.spec.containers.every(({ resources }) => resources?.requests?.[name]);
    for (const { resource } of shares) {
      expect(requests(resource.name), `${at}: a share of a ${resource.name} request not made`);
    }
    continue;
  }
  // the consumers and the relay of an outbox live in the process: no copy is no work at all
  expect(spec.minReplicaCount >= 1, `${at}: may scale to no copy`);
  const [app] = target.spec.template.spec.containers;
  const service = serviceOf(app.image);
  const maps = app.envFrom.map(({ configMapRef }) => byName('ConfigMap', configMapRef?.name));
  const prefetch = Number(
    maps.map((map) => map?.data?.RABBITMQ_PREFETCH).find(Boolean) ??
      defaultOf(service, 'RABBITMQ_PREFETCH'),
  );
  for (const { type, metadata: trigger } of spec.triggers) {
    if (type !== 'rabbitmq') continue;
    // the management API counts what a copy holds: it is full at its prefetch
    expect(trigger.protocol === 'http', `${at}: counts only the messages nobody holds`);
    expect(
      Number(trigger.value) === prefetch,
      `${at}: a copy holds ${prefetch}, not ${trigger.value}`,
    );
  }
  // a long queue may be a provider that is down: more copies would only call it more
  expect(spec.maxReplicaCount > 0, `${at}: has no limit of copies`);
}

/** The fewest copies a Deployment has: its autoscaler's minimum, or its own number. */
const fewestCopies = (deployment) => {
  const scaler = objects.find(
    ({ kind, spec }) =>
      (kind === 'HorizontalPodAutoscaler' || kind === 'ScaledObject') &&
      spec.scaleTargetRef.name === deployment.metadata.name,
  );
  return scaler?.spec.minReplicas ?? scaler?.spec.minReplicaCount ?? deployment.spec.replicas ?? 1;
};
const selects = (selector, deployment) =>
  Object.entries(selector.matchLabels).every(
    ([key, value]) => deployment.spec.template.metadata.labels[key] === value,
  );
const budgets = objects.filter(({ kind }) => kind === 'PodDisruptionBudget');
for (const deployment of objects.filter(({ kind }) => kind === 'Deployment')) {
  const at = `Deployment ${deployment.metadata.name}`;
  const pod = deployment.spec.template.spec;
  // two copies on one node are lost with it
  const spread = (pod.topologySpreadConstraints ?? []).find(
    ({ topologyKey }) => topologyKey === 'kubernetes.io/hostname',
  );
  expect(spread?.maxSkew === 1, `${at}: its copies may stand on one node`);
  // without it the old copies of a rolling update count against the new ones
  expect(spread?.matchLabelKeys?.includes('pod-template-hash'), `${at}: spreads across versions`);
  // a node that is gone: 300 s by default before a copy starts elsewhere
  for (const taint of ['node.kubernetes.io/unreachable', 'node.kubernetes.io/not-ready']) {
    const toleration = (pod.tolerations ?? []).find(({ key }) => key === taint);
    expect(toleration?.tolerationSeconds <= 60, `${at}: waits too long on a node that is gone`);
  }
  const covering = budgets.filter(({ spec }) => selects(spec.selector, deployment));
  // a drain would take every copy at once
  if (fewestCopies(deployment) >= 2) expect(covering.length === 1, `${at}: has no budget`);
  // `minAvailable` of one copy forbids a drain for good, `maxUnavailable` allows it anyway
  else expect(covering.length === 0, `${at}: a budget for one copy`);
}
for (const { metadata, spec } of budgets) {
  const found = objects.some((o) => o.kind === 'Deployment' && selects(spec.selector, o));
  expect(found, `PodDisruptionBudget ${metadata.name}: its selector finds no pod`);
}

/** The names something in the namespace answers to: ours, and the ones the operators make. */
const hosts = new Set(
  objects.flatMap(({ kind, metadata: { name } }) => {
    if (['Service', 'Pooler', 'RabbitmqCluster'].includes(kind)) return [name];
    if (kind === 'Cluster') return ['rw', 'ro', 'r'].map((suffix) => `${name}-${suffix}`);
    return [];
  }),
);
const poolers = objects
  .filter(({ kind }) => kind === 'Pooler')
  .map(({ metadata }) => metadata.name);
for (const { kind, metadata, data = {} } of objects) {
  if (kind !== 'ConfigMap' && kind !== 'Secret') continue;
  for (const [key, value] of Object.entries(data)) {
    if (!/_(URL|ENDPOINT)$/.test(key)) continue;
    const { hostname } = new URL(kind === 'Secret' ? atob(value) : value);
    const at = `${kind} ${metadata.name}: ${key}`;
    // a file of secrets is written once and kept: this is how an old address in it is found
    expect(hosts.has(hostname), `${at} names ${hostname}, which is not in the cluster`);
    const isOwner = key === 'DATABASE_ADMIN_URL';
    expect(!isOwner || !poolers.includes(hostname), `${at} goes through PgBouncer`);
  }
}

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'RabbitmqCluster') continue;
  const at = `RabbitmqCluster ${metadata.name}`;
  expect(spec.replicas >= 3 && spec.replicas % 2 === 1, `${at}: no majority without a node`);
  expect(spec.resources?.requests?.memory, `${at}: requests are missing`);
  expect(spec.resources?.limits?.memory, `${at}: no limit of memory`);
  const apart = spec.affinity?.podAntiAffinity?.requiredDuringSchedulingIgnoredDuringExecution;
  expect(apart?.length > 0, `${at}: two nodes on one machine`);
}

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'StatefulSet') continue;
  const at = `StatefulSet ${metadata.name}`;
  const pod = spec.template.spec;
  expect(pod.enableServiceLinks === false, `${at}: enableServiceLinks is not false`);
  expect(pod.automountServiceAccountToken === false, `${at}: has a token of the API server`);
  expect(pod.securityContext?.runAsNonRoot === true, `${at}: may run as root`);
  expect(spec.volumeClaimTemplates?.length > 0, `${at}: keeps nothing`);
  for (const { image, resources, securityContext } of pod.containers) {
    expect(/:\d+\.\d+\.\d+/.test(image), `${at}: ${image} is not one version`);
    expect(securityContext?.readOnlyRootFilesystem === true, `${at}: may write to its image`);
    expect(resources?.requests?.memory, `${at}: requests are missing`);
    expect(resources?.limits?.memory, `${at}: no limit of memory`);
  }
}

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'Cluster') continue;
  const at = `Cluster ${metadata.name}`;
  expect(spec.resources?.requests?.memory, `${at}: requests are missing`);
  expect(spec.resources?.limits?.memory, `${at}: no limit of memory`);
  if (spec.instances === 1) continue;
  const { dataDurability, failoverQuorum } = spec.postgresql.synchronous ?? {};
  // asynchronous, a failover loses commits that were acknowledged
  expect(dataDurability === 'required' && failoverQuorum, `${at}: may lose a commit`);
  expect(spec.affinity?.podAntiAffinityType === 'required', `${at}: two copies on one node`);
}

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'Service' || spec.type === 'ExternalName') continue;
  const found = objects.some(
    (o) =>
      ['Deployment', 'StatefulSet'].includes(o.kind) &&
      Object.entries(spec.selector).every(
        ([key, value]) => o.spec.template.metadata.labels[key] === value,
      ),
  );
  expect(found, `Service ${metadata.name}: its selector finds no pod`);
}

for (const { kind, metadata, spec } of objects) {
  if (kind !== 'HTTPRoute') continue;
  const at = `HTTPRoute ${metadata.name}`;
  for (const { name, sectionName } of spec.parentRefs) {
    const listeners = byName('Gateway', name)?.spec.listeners ?? [];
    expect(
      listeners.some((listener) => listener.name === sectionName),
      `${at}: there is no listener ${sectionName} of a Gateway ${name}`,
    );
  }
  for (const { matches = [], filters = [], backendRefs = [], retry } of spec.rules) {
    // a rule with no match takes every path
    const paths = matches.length === 0 ? ['/'] : matches.map(({ path }) => path?.value ?? '/');
    for (const path of paths) {
      expect(PUBLIC_PATHS.includes(path), `${at}: ${path} is open to the outside`);
    }
    // sent again, a POST with no Idempotency-Key is done twice
    expect(retry === undefined, `${at}: sends requests again`);
    for (const { name, port } of backendRefs) {
      const ports = byName('Service', name)?.spec.ports ?? [];
      expect(
        ports.some((p) => p.port === port),
        `${at}: there is no port ${port} of a Service ${name}`,
      );
    }
    expect(filters.length > 0 || backendRefs.length > 0, `${at}: a rule leads nowhere`);
  }
}

/** What Envoy may send again: a request that never reached a copy, so nothing of it was done. */
const CONNECTION_TRIGGERS = ['connect-failure', 'refused-stream', 'reset-before-request'];
for (const { kind, metadata, spec } of objects) {
  if (kind !== 'BackendTrafficPolicy') continue;
  const at = `BackendTrafficPolicy ${metadata.name}`;
  for (const { kind: target, name } of spec.targetRefs ?? []) {
    expect(byName(target, name), `${at}: there is no ${target} ${name}`);
  }
  const { retryOn } = spec.retry ?? {};
  if (!spec.retry) continue;
  // a status, or a reset after the request went out: the copy may have done it
  expect(!retryOn?.httpStatusCodes?.length, `${at}: sends again on an answer`);
  for (const trigger of retryOn?.triggers ?? []) {
    expect(CONNECTION_TRIGGERS.includes(trigger), `${at}: sends again on ${trigger}`);
  }
  expect(retryOn?.triggers?.length > 0, `${at}: sends again on anything`);
}

if (problems.length > 0) {
  console.error(problems.map((problem) => `✖ ${problem}`).join('\n'));
  process.exit(1);
}
console.log(`${objects.length} objects, the rules hold`);
