# 0029 — A local Kubernetes cluster

Date: 2026-12-01 Status: accepted

## Context

Until now the system runs in docker compose: one machine, one copy of every process, and
nothing that brings a process back after it has died. Step 5 needs a cluster to run it in, on
a developer's machine, with several nodes: a node that is switched off has to be something we
can do (5.5, 5.7).

The machine is Windows with Docker Desktop on WSL 2. It has 31 GB, of which WSL is given 6 by a
`.wslconfig` that other projects share.

## Decision

- **kind, four nodes: a control plane and three workers** (`devtools/k8s/kind.yaml`). Three
  workers because a primary and two replicas of Postgres need a node each (5.5), and because
  two nodes are left when one is off.
- **The version is pinned**: Kubernetes 1.37.0, by the digest published with kind 0.33.0.
- **A registry of its own** (`oms-registry`, `127.0.0.1:5001`, a volume for its images). An
  image is called `localhost:5001/<name>` on the host and in the manifests alike. On a node
  that name is the node itself, so `pnpm k8s:up` writes into the containerd of every node
  where the registry really is.
- **Three commands**: `k8s:up` creates or starts (safe to repeat), `k8s:stop` gives the
  memory back and keeps the cluster, `k8s:down` deletes it. Every call of kubectl in our
  scripts names the context `kind-oms`: the current context of the person may be another
  cluster.
- **The scripts take the newest kubectl of the PATH.** Docker Desktop brings 1.32 and stands
  first in the PATH of the machine; a client may be one minor version away from its server.
- **More memory only while somebody works here**: `pnpm k8s:memory on` sets 8 GB and six
  processors in `.wslconfig` and keeps the file as it was beside it, `off` puts it back byte
  for byte. The script does not stop WSL: that stops every container of the machine, and is
  for the person to do.
- **The databases, Redis and the broker stay in compose** until 5.5. A pod reaches them
  through `host.docker.internal` and the ports they already publish.

## Considered

- **k3d**: lighter, and the memory is short here. But k3s is one process: the
  etcd, the scheduler and the controllers this step wants to look at are not pods there. And
  it comes with a Traefik, a load balancer and a metrics-server, which 5.4 and 5.6 install on
  purpose.
- **`kind load docker-image`** instead of a registry: copies the whole image into every node,
  at every build. A registry sends the layers that changed, and is how a real cluster gets
  its images.
- **The nodes in the network of compose** (`docker network connect`): the containers would be
  reached by name and by their own port. It is a step by hand after every `k8s:up`, and it
  ties the cluster to the name of a compose project.

## What it looks like

- `k8s:up` takes 3 min 24 s the first time (the node image is downloaded) and about a minute
  and a half from stopped.
- The empty cluster takes 1.15 GB: the control plane 690 MB, a worker 140–170 MB.
- With the seven pods of 5.2 and the infrastructure of compose it is about 3.3 GB: block A runs
  within 6 GB, and 8 is the estimate for the replicas and the operators of the next blocks.
- An image of the registry was started on each of the three workers.
- `host.docker.internal` resolves in a pod to an IPv6 and an IPv4 address, and 5672, 6379 and
  6432 are open from every worker.
- A worker that is stopped is `NotReady` after 38 s and `Ready` 7 s after its start. The nodes
  came back with other addresses after `k8s:stop` and `k8s:up`, and the cluster did not mind.

## Consequences

- kind does not divide the machine: every node believes it has all the memory of Docker. The
  scheduler can promise four times what there is. Requests do not protect from that, a limit
  per container does (5.2).
- A change of `kind.yaml` is a new cluster. What runs in it comes from git, and no data lives
  in it yet.
- `docker stop` of a node is a power cut, not a drain: nothing is told to leave it.

## Known gaps

- `host.docker.internal` is a name of Docker Desktop. On a Linux machine it does not exist
  for the nodes of kind, and the aliases of 5.2 would need an address. It ends with 5.5.
- The registry has no cleanup: every build adds its layers to the volume `oms-registry-data`.
  (Closed, 2026-12-22: below.)
- 1.32 of kubectl still answers when a person types `kubectl`, unless they change the order
  of the PATH.

## Addition (2026-12-22): the images of old releases

Every deploy left its images in three places: the registry (15 GB by then), the Docker of the
machine, and the containerd of every node that ever ran one.

- `devtools/k8s/images.mjs` removes them from all three by one rule. **What stays**: the images of
  the last deploy (the processes and the migrations), the ones a pod uses, and the version before,
  for `rollout undo`. The migrations of the version before do not stay: an undo runs none.
- **It is the last step of `pnpm k8s:deploy`**, and `pnpm k8s:images-clean` by itself
  (`-- --dry-run` tells what would go). A deploy that failed ends before it and removes nothing.
- **In the registry a tag that is deleted frees nothing**: the layers go with
  `registry garbage-collect --delete-untagged`. A push at that moment would lose the layers that no
  image names yet, so the registry is stopped meanwhile and started again. That also empties its
  memory of the layers it had: it would tell the next push that a deleted layer is still there.
  A pod that wants an image in those seconds is refused and asks again.
- Pushing and removing hold one lock (`k8s/.release/images.lock`): a second deploy is refused and
  not mixed in.
- After it every image that stays is read again, with each of its layers.
- **An image of a clean commit that is in the registry is not built again.** Docker keeps 20 GB of
  build cache for all projects and then forgets: the second of two deploys in a row built payments
  anew, other bytes went under the same tag, and the registry grew by 1 GB with nothing to delete
  by name. The clean-up takes such versions without a tag too.
- An image that cannot be removed is told and left for the next clean-up. The deploy stays a success.

Measured: the registry from 17.2 to 2.3 GB, 2.8 with the version before. A pod moved to a node
without its image pulled it in 12 s, and `rollout undo` of the api found the version before.

- Only the names of `devtools/k8s/release.mjs`: no other image, no volume, and not the build cache,
  which is what makes the next build short.

## What 5.2 starts from

- An empty cluster, a registry its nodes can read, and the stores of compose within reach of
  a pod by the ports of the host.
- `devtools/k8s/shell.mjs`: how a script calls docker and kubectl.
- Four images that are built by compose today, and a `build` stage in each that runs the
  migrations.
