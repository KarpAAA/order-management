// `pnpm test:rules`: the tests of the recording rules (rules/slo.test.yaml, docs/adr/0028) and
// the syntax of the two configurations of Prometheus, by promtool from the image of Prometheus. A script and not a line of package.json: the
// folder is mounted by its absolute path, which every shell spells in its own way.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// the one of the cluster (k8s/overlays/local/observability). The version inside grafana/otel-lgtm
// does not matter here: the rules are plain PromQL
const IMAGE = 'prom/prometheus:v3.17.0';
const here = dirname(fileURLToPath(import.meta.url));
const CLUSTER = join(here, '..', '..', 'k8s', 'overlays', 'local', 'observability');

function promtool(...args) {
  const { status, error } = spawnSync(
    'docker',
    [
      ...['run', '--rm', '--entrypoint', 'promtool'],
      ...['--volume', `${here}:/compose:ro`, '--volume', `${CLUSTER}:/cluster:ro`],
      IMAGE,
      ...args,
    ],
    { stdio: 'inherit' },
  );
  if (error) console.error(`docker could not be started: ${error.message}`);
  if (status !== 0) process.exit(status ?? 1);
}

promtool('test', 'rules', '/compose/rules/slo.test.yaml');
// the files they name (the rules, a token) are elsewhere in a pod: the syntax alone
promtool('check', 'config', '--syntax-only', '/compose/prometheus.yaml');
promtool('check', 'config', '--syntax-only', '/cluster/prometheus.config.yaml');
