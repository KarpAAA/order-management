// A release: the overlays of the local cluster plus the tags of the images (docs/adr/0030).
// What is written here is not in git: a tag belongs to a build of this machine.
import {
  copyFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative } from 'node:path';

import { REGISTRY, ROOT } from './shell.mjs';

export const SERVICES = ['api', 'payments', 'inventory', 'notifications'];
/** Image → the stage of the Dockerfile it is, and the service whose Dockerfile that is. */
export const IMAGES = new Map(
  SERVICES.flatMap((service) => [
    [`oms-${service}`, { service, stage: 'runtime' }],
    [`oms-${service}-build`, { service, stage: 'build' }],
  ]),
);
/** The processes; api and worker are two of one image. */
export const DEPLOYMENTS = ['api', 'worker', 'payments', 'inventory', 'notifications'];

const LOCAL = join(ROOT, 'k8s', 'overlays', 'local');
export const PLATFORM = join(LOCAL, 'platform');
export const STORES = join(LOCAL, 'stores');
export const OBSERVABILITY = join(LOCAL, 'observability');

const keysOf = (path) =>
  readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.includes('=') && !line.startsWith('#'))
    .map((line) => line.slice(0, line.indexOf('=')));

/**
 * The secrets of the local cluster are files outside git. A missing one is copied from its
 * example; one that exists is never touched, and has to have the keys of its example.
 */
export function ensureSecrets() {
  for (const example of globSync(join(LOCAL, '*', '*.secrets.env.example'))) {
    const file = example.replace(/\.example$/, '');
    if (!existsSync(file)) {
      copyFileSync(example, file);
      console.log(`created ${relative(ROOT, file)} from its example`);
    }
    const missing = keysOf(example).filter((key) => !keysOf(file).includes(key));
    if (missing.length > 0) {
      throw new Error(
        `${relative(ROOT, file)} has no ${missing.join(', ')} (${basename(example)})`,
      );
    }
  }
}

/**
 * Writes `k8s/<folder>/services` and `k8s/<folder>/migrations`, what is applied: each is its
 * overlay with the tag of every image. `tags`: image → tag.
 */
export function writeRelease(tags, folder = '.release') {
  const write = (part, images) => {
    const path = join(ROOT, 'k8s', folder, part);
    mkdirSync(path, { recursive: true });
    const lines = images.map(
      (image) => `  - { name: ${REGISTRY}/${image}, newTag: '${tags.get(image)}' }`,
    );
    const text = [
      '# written by devtools/k8s/release.mjs',
      'apiVersion: kustomize.config.k8s.io/v1beta1',
      'kind: Kustomization',
      `resources: [../../overlays/local/${part}]`,
      'images:',
      ...lines,
      '',
    ].join('\n');
    writeFileSync(join(path, 'kustomization.yaml'), text);
    return path;
  };
  const isBuild = (image) => IMAGES.get(image).stage === 'build';
  const images = [...IMAGES.keys()];
  return {
    migrations: write('migrations', images.filter(isBuild)),
    services: write(
      'services',
      images.filter((image) => !isBuild(image)),
    ),
  };
}
