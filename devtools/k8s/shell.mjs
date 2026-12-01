// What the scripts of devtools/k8s share: running a tool, and the names of the cluster.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLUSTER = 'oms';
export const NAMESPACE = 'oms';
/** Named in every call: the current context of the person may be another cluster. */
export const CONTEXT = `kind-${CLUSTER}`;
/** The registry as the host and the nodes both name it. */
export const REGISTRY = 'localhost:5001';

/** Runs a tool that may fail: what it did is the caller's to read. */
export function attempt(tool, args, options = {}) {
  const result = spawnSync(tool, args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) {
    console.error(`${tool} could not be started: ${result.error.message}`);
    process.exit(1);
  }
  return result;
}

/** Runs a tool with its output on the terminal; a failure ends the script. */
export function run(tool, args, options = {}) {
  const stdin = options.input === undefined ? 'ignore' : 'pipe';
  const { status } = attempt(tool, args, { stdio: [stdin, 'inherit', 'inherit'], ...options });
  if (status !== 0) process.exit(status ?? 1);
}

/** Runs a tool and gives its output; a failure is told and ends the script. */
export function read(tool, args, options = {}) {
  const { status, stdout, stderr } = attempt(tool, args, options);
  if (status !== 0) {
    console.error(stderr);
    process.exit(status ?? 1);
  }
  return stdout.trim();
}

/**
 * The newest kubectl of the PATH. Docker Desktop brings one of its own and comes first in the
 * PATH of the machine, older by more than the one minor version a server allows.
 */
function newestKubectl() {
  const name = process.platform === 'win32' ? 'kubectl.exe' : 'kubectl';
  const found = process.env.PATH.split(delimiter)
    .map((folder) => join(folder, name))
    .filter((path) => existsSync(path))
    .map((path) => {
      const { stdout } = attempt(path, ['version', '--client', '--output', 'json']);
      return { path, minor: Number.parseInt(JSON.parse(stdout).clientVersion.minor, 10) };
    })
    .sort((a, b) => b.minor - a.minor);
  if (found.length === 0) {
    console.error('kubectl is not installed (README, Kubernetes)');
    process.exit(1);
  }
  return found[0].path;
}

export const KUBECTL = newestKubectl();

/** kubectl against the local cluster, whatever the current context is. */
export const kubectl = (args, options) => run(KUBECTL, ['--context', CONTEXT, ...args], options);

/** The same, for a script that reads the answer. */
export const readKubectl = (args) => read(KUBECTL, ['--context', CONTEXT, ...args]);

/** The same, for a call that may fail. */
export const attemptKubectl = (args, options) =>
  attempt(KUBECTL, ['--context', CONTEXT, ...args], options);
