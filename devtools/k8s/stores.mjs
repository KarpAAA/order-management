// The stores of the local cluster (docs/adr/0034): applied, and waited for. A process that starts
// before its store dies and is started again, but a migration would fail the deploy.
import { STORES } from './release.mjs';
import { kubectl, NAMESPACE } from './shell.mjs';

const POOLERS = ['pgbouncer', 'pgbouncer-ro'];
const TIMEOUT = '--timeout=600s';

const inNamespace = (...args) => ['--namespace', NAMESPACE, ...args];
const waitFor = (condition, ...what) =>
  kubectl(inNamespace('wait', `--for=${condition}`, ...what, TIMEOUT));

export function applyStores() {
  kubectl(['apply', '--kustomize', STORES]);
  waitFor('condition=Ready', 'clusters.postgresql.cnpg.io', '--all');
  kubectl(inNamespace('rollout', 'status', 'statefulset/redis', TIMEOUT));
  // the migrations give these roles their rights
  waitFor('jsonpath={.status.applied}=true', 'databaseroles.postgresql.cnpg.io', '--all');
  for (const name of POOLERS) {
    waitFor('create', `deployment/${name}`);
    kubectl(inNamespace('rollout', 'status', `deployment/${name}`, TIMEOUT));
  }
}
