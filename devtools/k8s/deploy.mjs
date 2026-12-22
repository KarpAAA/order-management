// From the code to the local cluster (docs/adr/0030). Needs `pnpm k8s:infra` and `pnpm k8s:up`.
//
//   pnpm k8s:images    build the images and push them to the registry
//   pnpm k8s:deploy    the same, then: namespace → observability → stores → migrations → the
//                      processes → the images of old releases (images.mjs)
//   pnpm k8s:seed      the dev data of the seeds, into the stores of the cluster
//   pnpm k8s:diff      what the last release would change in the cluster now
//   pnpm k8s:url       where the API is reached from this machine
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { parseAllDocuments } from 'yaml';

import { addressOf } from './addons.mjs';
import { cleanImages, inRegistry, lockImages } from './images.mjs';
import { applyObservability, waitForObservability } from './observability.mjs';
import { DEPLOYMENTS, ensureSecrets, IMAGES, PLATFORM, writeRelease } from './release.mjs';
import {
  attemptKubectl,
  KUBECTL,
  kubectl,
  NAMESPACE,
  read,
  readKubectl,
  REGISTRY,
  ROOT,
  run,
} from './shell.mjs';
import { applyStores, checkQueues } from './stores.mjs';

const MIGRATIONS = ['--selector', 'app.kubernetes.io/component=migration'];
const MIGRATIONS_DEADLINE_MS = 300_000;
/** Seed → the migration Job it is made of: the same image and owner, another program. */
const SEEDS = new Map([
  ['seed-api', 'migrate-api'],
  ['seed-inventory', 'migrate-inventory'],
]);
const GATEWAY = 'public';
const GATEWAY_DEADLINE_MS = 60_000;

/**
 * A tag is never given to another content: the name of the image in the manifest is what
 * tells a Deployment that there is a new version. A clean tree is its commit; with changes
 * that are in no commit the content itself is in the tag.
 */
function tagOf(imageId) {
  const { commit, dirty } = tree();
  return dirty ? `${commit}-${imageId.replace('sha256:', '').slice(0, 10)}` : commit;
}

const tree = () => ({
  commit: read('git', ['rev-parse', '--short=10', 'HEAD']),
  dirty: read('git', ['status', '--porcelain']) !== '',
});

/** Image → the tag it was pushed with. */
async function buildAndPush() {
  lockImages();
  const tags = new Map();
  const { commit, dirty } = tree();
  for (const [image, { service, stage }] of IMAGES) {
    console.log(`
== ${image}`);
    // Built again without the cache, which Docker empties by itself, the same commit gives other
    // bytes: the tag would move to them, and what the pods run would have no name (docs/adr/0029)
    if (!dirty && (await inRegistry(`${REGISTRY}/${image}:${commit}`))) {
      console.log(`${commit} is in the registry already`);
      tags.set(image, commit);
      continue;
    }
    const built = `${image}:k8s`;
    run('docker', [
      ...['build', '--file', `services/${service}/Dockerfile`, '--target', stage],
      // no build record in the image: the same content is the same id
      ...['--provenance=false', '--tag', built, '.'],
    ]);
    const tag = tagOf(read('docker', ['image', 'inspect', '--format', '{{.Id}}', built]));
    run('docker', ['tag', built, `${REGISTRY}/${image}:${tag}`]);
    run('docker', ['push', '--quiet', `${REGISTRY}/${image}:${tag}`]);
    tags.set(image, tag);
  }
  return tags;
}

const inNamespace = (...args) => ['--namespace', NAMESPACE, ...args];

/** The Jobs of the migrations, to their end: one that fails ends the deploy. */
async function migrate(release) {
  // the template of a Job cannot be changed, and `migrate deploy` is safe to repeat
  kubectl(inNamespace('delete', 'jobs', ...MIGRATIONS, '--ignore-not-found'));
  kubectl(['apply', '--kustomize', release]);
  const deadline = Date.now() + MIGRATIONS_DEADLINE_MS;
  const is = (type) => (job) =>
    (job.status.conditions ?? []).some((c) => c.type === type && c.status === 'True');
  for (;;) {
    const jobs = JSON.parse(readKubectl(inNamespace('get', 'jobs', ...MIGRATIONS, '-o', 'json')));
    const waiting = jobs.items.filter((job) => !is('Complete')(job));
    if (waiting.length === 0) return;
    if (waiting.some(is('Failed')) || Date.now() > deadline) return tellAndExit(waiting);
    await sleep(2000);
  }
}

/** The Deployments whose copies an autoscaler counts: what an HPA or a ScaledObject names. */
function autoscaled(release) {
  const objects = parseAllDocuments(read(KUBECTL, ['kustomize', release])).map((d) => d.toJS());
  return objects
    .filter(({ kind }) => kind === 'HorizontalPodAutoscaler' || kind === 'ScaledObject')
    .map(({ spec }) => spec.scaleTargetRef.name);
}

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/**
 * Leaves the copies of a Deployment to its autoscaler (docs/adr/0036). `apply` deletes a field it
 * applied before and no longer finds: the first deploy without `replicas` would set it to the
 * default, one copy, under load. Taken out of what apply remembers, the field is nobody's but the
 * autoscaler's. Nothing to do for a Deployment that is not there yet or was handed over before.
 */
function handOver(names) {
  for (const name of names) {
    const { status, stdout } = attemptKubectl(
      inNamespace(
        ...['get', `deployment/${name}`, '--output'],
        `jsonpath={.metadata.annotations.${LAST_APPLIED.replaceAll('.', '\\.')}}`,
      ),
    );
    if (status !== 0 || !stdout) continue;
    const last = JSON.parse(stdout);
    if (last.spec?.replicas === undefined) continue;
    delete last.spec.replicas;
    const annotation = `${LAST_APPLIED}=${JSON.stringify(last)}`;
    kubectl(inNamespace('annotate', `deployment/${name}`, '--overwrite', annotation));
    console.log(`deployment/${name}: its copies are the autoscaler's`);
  }
}

function tellAndExit(jobs) {
  for (const { metadata } of jobs) {
    console.error(`\n== ${metadata.name} did not complete`);
    const job = `job/${metadata.name}`;
    attemptKubectl(inNamespace('describe', job), { stdio: 'inherit' });
    attemptKubectl(inNamespace('logs', job, '--tail=40'), { stdio: 'inherit' });
  }
  console.error('\nThe processes were not touched.');
  process.exit(1);
}

async function deploy() {
  ensureSecrets();
  const release = writeRelease(await buildAndPush());
  console.log('\n== namespace, names and the way in');
  kubectl(['apply', '--kustomize', PLATFORM]);
  console.log('\n== observability');
  applyObservability();
  console.log('\n== stores');
  applyStores();
  waitForObservability();
  console.log('\n== migrations');
  await migrate(release.migrations);
  console.log('\n== processes');
  handOver(autoscaled(release.services));
  kubectl(['apply', '--kustomize', release.services]);
  for (const name of DEPLOYMENTS) {
    kubectl(inNamespace('rollout', 'status', `deployment/${name}`));
  }
  kubectl(inNamespace('get', 'pods', '-o', 'wide'));
  console.log('\n== queues');
  checkQueues();
  console.log('\n== the API');
  await url();
  // the last step: whatever failed before it has ended the script, and nothing is removed
  console.log('\n== images of old releases');
  await cleanImages().catch((error) => {
    console.error(`the deploy is done, the clean-up is not: ${error.message}`);
  });
}

/** The address of the API. The port is published a moment after the Gateway is ready. */
async function url() {
  kubectl(
    inNamespace('wait', '--for=condition=Programmed', `gateway/${GATEWAY}`, '--timeout=180s'),
    // what this command prints is the address alone
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const deadline = Date.now() + GATEWAY_DEADLINE_MS;
  for (;;) {
    const address = addressOf(GATEWAY, NAMESPACE);
    if (address) return console.log(address);
    if (Date.now() > deadline) {
      console.error('the Gateway has no port on this machine: docker logs oms-cloud-provider');
      process.exit(1);
    }
    await sleep(1000);
  }
}

/** kubectl answers 1 when there is a difference, which is no failure here. */
function diff() {
  const release = join(ROOT, 'k8s', '.release', 'services');
  const { status } = attemptKubectl(['diff', '--kustomize', release], { stdio: 'inherit' });
  if (status > 1) process.exit(status);
}

/**
 * The seeds, from the images of the last deploy. In the cluster and not from here: they are run
 * as the owner, and nothing but a migration is given its URL.
 */
function seed() {
  const release = join(ROOT, 'k8s', '.release', 'migrations');
  const objects = parseAllDocuments(read(KUBECTL, ['kustomize', release])).map((d) => d.toJS());
  const names = [...SEEDS.keys()];
  const jobs = names.map((name) => {
    const job = objects.find((o) => o.kind === 'Job' && o.metadata.name === SEEDS.get(name));
    job.spec.template.spec.containers[0].args = ['node_modules/.bin/tsx', 'prisma/seed.ts'];
    return { ...job, metadata: { name, namespace: NAMESPACE } };
  });
  kubectl(inNamespace('delete', 'jobs', ...names, '--ignore-not-found'));
  for (const job of jobs) kubectl(['apply', '--filename', '-'], { input: JSON.stringify(job) });
  kubectl(
    inNamespace(
      'wait',
      '--for=condition=Complete',
      ...names.map((n) => `job/${n}`),
      '--timeout=180s',
    ),
  );
}

const command = { images: buildAndPush, deploy, diff, seed, url }[process.argv[2]];
if (!command) {
  console.error('usage: deploy.mjs images | deploy | seed | diff | url');
  process.exit(1);
}
await command();
