// What is installed into the cluster from the manifest of a release.
import { setTimeout as sleep } from 'node:timers/promises';

import { attemptKubectl, kubectl } from './shell.mjs';

const TRIES = 20;

/**
 * Applies the manifest of a release unless its first Deployment already runs that version, and
 * waits for its Deployments. Server-side: the CRDs are larger than the annotation a client-side
 * apply would keep them in. Tried again: a webhook of what was installed before answers a
 * moment after it is ready. `adjust` changes what the manifest made before it is waited for: a
 * Deployment that cannot become ready as released.
 */
export async function installRelease({ manifest, namespace, deployments, version, adjust }) {
  const inNamespace = (...args) => [...args, '--namespace', namespace];
  const { status, stdout } = attemptKubectl([
    ...inNamespace('get', `deployment/${deployments[0]}`),
    ...['--output', 'jsonpath={.spec.template.spec.containers[0].image}'],
  ]);
  if (status !== 0 || !stdout.endsWith(`:${version}`)) {
    const apply = ['apply', '--server-side', '--force-conflicts', '--filename', manifest];
    for (let tries = 1; attemptKubectl(apply, { stdio: 'inherit' }).status !== 0; tries += 1) {
      if (tries === TRIES) {
        console.error(`${manifest} cannot be applied`);
        process.exit(1);
      }
      await sleep(3000);
    }
  }
  adjust?.();
  for (const name of deployments) {
    kubectl(inNamespace('rollout', 'status', `deployment/${name}`, '--timeout=300s'));
  }
}
