// The images of old releases, removed from the three places they pile up in (docs/adr/0029): the
// registry, the Docker of this machine, and the containerd of every node.
//
//   pnpm k8s:images-clean                 remove them
//   pnpm k8s:images-clean -- --dry-run    only tell what would go and what stays
//
// What stays: the images of the last deploy (the processes and the migrations), the ones a pod
// uses, and the version before, which `kubectl rollout undo` goes back to. `pnpm k8s:deploy` does
// this as its last step, so a deploy that failed removes nothing. Only the images of
// devtools/k8s/release.mjs: nothing of another project, and not the build cache.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { parse } from 'yaml';

import { DEPLOYMENTS, IMAGES } from './release.mjs';
import { attempt, attemptKubectl, CLUSTER, NAMESPACE, REGISTRY, ROOT } from './shell.mjs';

export const REGISTRY_NAME = 'oms-registry';
export const REGISTRY_IMAGE = 'registry:2.8.3';
const REPOSITORIES = '/var/lib/registry/docker/registry/v2/repositories';
const RELEASE = join(ROOT, 'k8s', '.release');
const LOCK = join(RELEASE, 'images.lock');
const INDEXES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
];
const MANIFESTS = [
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

const isOurs = (reference) => IMAGES.has(reference.match(/^localhost:5001\/([^:@]+)/)?.[1]);
const lines = (text) => text.split(/\r?\n/).filter(Boolean);
const gigabytes = (bytes) => `${(bytes / 1e9).toFixed(2)} GB`;
const total = (images) => images.reduce((sum, { size }) => sum + size, 0);

/** Throws, where `read` of shell.mjs ends the script: a deploy that is done must not look failed. */
function output({ status, stdout, stderr }) {
  if (status !== 0) throw new Error(stderr.trim());
  return stdout.trim();
}
const docker = (...args) => output(attempt('docker', args));
const readKubectl = (args) => output(attemptKubectl(args));

/**
 * One at a time pushes images or removes them: the garbage collection of a registry takes the
 * layers of an image that is just being pushed for garbage. The lock of a process that is gone
 * counts for nothing.
 */
export function lockImages() {
  mkdirSync(RELEASE, { recursive: true });
  if (existsSync(LOCK)) {
    const pid = Number(readFileSync(LOCK, 'utf8'));
    if (pid !== process.pid && isAlive(pid)) {
      console.error(`another deploy or clean-up of the images is running (process ${pid})`);
      process.exit(1);
    }
    rmSync(LOCK);
  }
  // `wx`: of two that start together one fails here
  writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
  process.on('exit', () => rmSync(LOCK, { force: true }));
}

function isAlive(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** Reference → why it stays. */
function kept() {
  const reasons = new Map();
  const keep = (reference, reason) => {
    if (isOurs(reference) && !reasons.has(reference)) reasons.set(reference, reason);
  };
  for (const part of ['services', 'migrations']) {
    const { images } = parse(readFileSync(join(RELEASE, part, 'kustomization.yaml'), 'utf8'));
    for (const { name, newTag } of images) keep(`${name}:${newTag}`, 'last deploy');
  }
  const pods = JSON.parse(readKubectl(['get', 'pods', '--all-namespaces', '-o', 'json'])).items;
  for (const { spec, status } of pods) {
    // the pod of a Job that has ended needs its image no more
    if (['Succeeded', 'Failed'].includes(status.phase)) continue;
    for (const { image } of [...spec.containers, ...(spec.initContainers ?? [])]) {
      keep(image, 'a pod uses it');
    }
  }
  for (const image of DEPLOYMENTS.flatMap(versionsOf)) keep(image, 'rollout undo');
  return reasons;
}

/**
 * The image of a Deployment now, and the last one that was another. `rollout undo` goes one
 * revision back; when that changed only a setting, the image before it is the version before.
 */
function versionsOf(deployment) {
  const revision = ({ metadata }) =>
    Number(metadata.annotations['deployment.kubernetes.io/revision']);
  const { items } = JSON.parse(
    readKubectl(['--namespace', NAMESPACE, 'get', 'replicasets', '-o', 'json']),
  );
  const images = items
    .filter(({ metadata }) => metadata.ownerReferences?.some(({ name }) => name === deployment))
    .sort((a, b) => revision(b) - revision(a))
    .map(({ spec }) => spec.template.spec.containers[0].image);
  return [...new Set(images)].slice(0, 2);
}

async function registryTags() {
  const get = async (path) => {
    const response = await fetch(`http://${REGISTRY.replace('localhost', '127.0.0.1')}/v2/${path}`);
    // a repository all of whose tags are gone is still in the catalog
    if (response.status === 404) return {};
    if (!response.ok) throw new Error(`the registry answered ${response.status} to ${path}`);
    return response.json();
  };
  const { repositories = [] } = await get('_catalog?n=1000');
  const found = [];
  for (const name of repositories) {
    const { tags } = await get(`${name}/tags/list`);
    for (const tag of tags ?? []) found.push(`${REGISTRY}/${name}:${tag}`);
  }
  return found;
}

/** A manifest of the registry with its media type, or undefined. */
async function manifestOf(reference) {
  const [, name, tag] = reference.match(/^[^/]+\/(.+):([^:]+)$/);
  const base = `http://${REGISTRY.replace('localhost', '127.0.0.1')}/v2/${name}`;
  const accept = [...INDEXES, ...MANIFESTS].join(', ');
  const response = await fetch(`${base}/manifests/${tag}`, { headers: { accept } });
  return response.ok ? { base, body: await response.json() } : undefined;
}

/** Whether the registry has this image. */
export const inRegistry = async (reference) => (await manifestOf(reference)) !== undefined;

/** Versions no tag names: a tag that was pushed again with another content leaves one. */
function untagged() {
  const script = [
    `for name in ${REPOSITORIES}/*/_manifests; do`,
    '  for link in "$name"/revisions/sha256/*/link; do',
    '    [ -e "$link" ] || continue',
    '    grep -qxF "$(cat "$link")" "$name"/tags/*/current/link 2>/dev/null || echo "$link"',
    '  done',
    'done',
  ].join('\n');
  return lines(docker('exec', REGISTRY_NAME, 'sh', '-c', script)).length;
}

/**
 * Deletes the tags and what only they needed. A tag that is deleted frees nothing by itself, the
 * collection does. The registry is stopped meanwhile: nothing can be pushed, and its memory of the
 * layers it had goes too. With it, the next push would be told that a deleted layer is there.
 */
async function cleanRegistry(drop, keep) {
  for (const reference of keep) {
    const manifest = await manifestOf(reference);
    // the collection of 2.8 takes the parts of an index for untagged images
    if (INDEXES.includes(manifest?.body.mediaType)) {
      throw new Error(`${reference} is an index: this registry would lose its parts`);
    }
  }
  const paths = drop.map((reference) => {
    const [, name, tag] = reference.match(/^[^/]+\/(.+):([^:]+)$/);
    return `${REPOSITORIES}/${name}/_manifests/tags/${tag}`;
  });
  const script = [
    'set -e',
    'while read -r path; do rm -rf "$path"; done',
    // a repository with no tag left would stay in the catalog
    `for name in ${REPOSITORIES}/*; do [ -n "$(ls "$name/_manifests/tags")" ] || rm -rf "$name"; done`,
    'registry garbage-collect --delete-untagged /etc/docker/registry/config.yml > /tmp/gc.log 2>&1 || { tail -20 /tmp/gc.log; exit 1; }',
  ].join('\n');
  docker('stop', REGISTRY_NAME);
  let collected;
  try {
    collected = attempt(
      'docker',
      [
        ...['run', '--rm', '--interactive', '--volumes-from', REGISTRY_NAME],
        ...['--entrypoint', 'sh', REGISTRY_IMAGE, '-c', script],
      ],
      { input: `${paths.join('\n')}\n` },
    );
  } finally {
    docker('start', REGISTRY_NAME);
  }
  if (collected.status !== 0) throw new Error(`${collected.stdout}${collected.stderr}`);
  await waitForRegistry();
  await checkKept(keep);
}

const registrySize = () =>
  1024 * Number(docker('exec', REGISTRY_NAME, 'du', '-sk', '/var/lib/registry').split(/\s/)[0]);

async function waitForRegistry() {
  for (let i = 0; i < 50; i += 1) {
    const answer = await fetch(`http://${REGISTRY.replace('localhost', '127.0.0.1')}/v2/`).catch(
      () => undefined,
    );
    if (answer?.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('the registry did not come back: docker logs oms-registry');
}

/** Every image that stays still has all of its parts. */
async function checkKept(keep) {
  for (const reference of keep) {
    const manifest = await manifestOf(reference);
    if (!manifest) throw new Error(`${reference} is gone from the registry`);
    for (const { digest } of [manifest.body.config, ...manifest.body.layers]) {
      const { ok } = await fetch(`${manifest.base}/blobs/${digest}`, { method: 'HEAD' });
      if (!ok) throw new Error(`${reference} lost ${digest}`);
    }
  }
}

/** The images of ours in the Docker of this machine. Layers they share are counted in each. */
function localImages(keep) {
  const references = lines(docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')).filter(
    (reference) => isOurs(reference) && !reference.endsWith(':<none>'),
  );
  if (references.length === 0) return [];
  const sizes = lines(docker('image', 'inspect', '--format', '{{.Size}}', ...references));
  return references.map((reference, i) => ({
    names: [reference],
    size: Number(sizes[i]),
    stays: keep.has(reference),
  }));
}

const nodeNames = () =>
  lines(
    docker('ps', '--format', '{{.Names}}', '--filter', `label=io.x-k8s.kind.cluster=${CLUSTER}`),
  );

/** The images of ours on a node that no reference to keep names. An id may have several names. */
function nodeImages(node, keep) {
  const { images } = JSON.parse(docker('exec', node, 'crictl', 'images', '-o', 'json'));
  return images
    .map(({ id, repoTags = [], repoDigests = [], size }) => ({
      id,
      names: repoTags.length > 0 ? repoTags : repoDigests,
      size: Number(size),
    }))
    .filter(({ names }) => names.length > 0 && names.every(isOurs))
    .map((image) => ({ ...image, stays: image.names.some((name) => keep.has(name)) }));
}

export async function cleanImages({ dryRun = false } = {}) {
  const keep = kept();
  const pushed = await registryTags();
  const nameless = untagged();
  const registryDrop = pushed.filter((name) => isOurs(name) && !keep.has(name));
  const before = registrySize();
  const places = [
    {
      place: 'Docker of this machine',
      images: localImages(keep),
      // an image a container uses is refused, not forced
      remove: (image) => docker('image', 'rm', ...image.names),
    },
    ...nodeNames().map((node) => ({
      place: node,
      images: nodeImages(node, keep),
      // a node that is busy needs more than the 2 s crictl waits by itself
      remove: (image) => docker('exec', node, 'crictl', '--timeout', '60s', 'rmi', image.id),
    })),
  ];

  if (dryRun) {
    console.log('stays:');
    for (const [reference, reason] of [...keep].sort()) console.log(`  ${reference}  (${reason})`);
    console.log(
      `\nregistry (${gigabytes(before)}), goes: ${registryDrop.length} tags, ${nameless} with no tag`,
    );
    for (const reference of registryDrop) console.log(`  ${reference}`);
    for (const { place, images } of places) {
      const drop = images.filter(({ stays }) => !stays);
      console.log(`\n${place} (${gigabytes(total(images))}), goes: ${drop.length}`);
      for (const { names, size } of drop) console.log(`  ${names.join(', ')}  ${gigabytes(size)}`);
    }
    return;
  }

  if (registryDrop.length + nameless > 0) {
    const gone = new Set(registryDrop);
    await cleanRegistry(
      registryDrop,
      pushed.filter((reference) => !gone.has(reference)),
    );
  }
  const report = (place, count, was, is) =>
    console.log(`${place}: ${count} removed, ${gigabytes(was)} → ${gigabytes(is)}`);
  report('registry', registryDrop.length + nameless, before, registrySize());
  const failed = [];
  for (const { place, images, remove } of places) {
    const drop = images.filter(({ stays }) => !stays);
    const removed = drop.filter((image) => {
      try {
        remove(image);
        return true;
      } catch (error) {
        failed.push(`${place}, ${image.names.join(', ')}: ${error.message}`);
        return false;
      }
    });
    report(place, removed.length, total(images), total(images) - total(removed));
  }
  // one image that stays for now is no reason to leave the others; the next clean-up takes it
  if (failed.length > 0) throw new Error(failed.join('\n'));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    // pnpm 10 hands the `--` of `pnpm <script> -- --dry-run` on
    args: process.argv.slice(2).filter((arg) => arg !== '--'),
    options: { 'dry-run': { type: 'boolean', default: false } },
  });
  if (attemptKubectl(['get', '--raw', '/readyz']).status !== 0) {
    console.error('the cluster does not answer, and only it knows which images are in use');
    process.exit(1);
  }
  lockImages();
  await cleanImages({ dryRun: values['dry-run'] }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
