// Process graph (principles #12, ops/process-model.md): walks the Nest module metadata of each
// entrypoint without starting it. A @Processor or a class with a @RabbitSubscribe method that
// reaches the api graph makes every api replica a consumer; a controller in the worker graph serves nothing. The lint rules
// catch the imports; this checks where the classes actually end up registered.
import { AmqpConnection, RABBIT_HANDLER } from '@golevelup/nestjs-rabbitmq';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { beforeAll, describe, expect, it } from 'vitest';

// relative: entrypoints have no alias, and test/ reaches them only here
import { ApiModule } from '../../src/entrypoints/api.module';
import { WorkerModule } from '../../src/entrypoints/worker.module';
import { HealthModule } from '../../src/infrastructure/health/health.module';
import { MessagingModule } from '../../src/infrastructure/messaging/messaging.module';
import { Outbox } from '../../src/infrastructure/outbox/outbox';
import { OutboxRelayRunner } from '../../src/infrastructure/outbox/outbox-relay.runner';

// @nestjs/bullmq keeps it in dist/bull.constants.js and does not export it
const PROCESSOR_METADATA = 'bullmq:processor_metadata';

type Ctor = abstract new (...args: never[]) => unknown;

interface ModuleNode {
  name: string;
  controllers: Ctor[];
  providers: Ctor[];
}

const isCtor = (value: unknown): value is Ctor => typeof value === 'function';

const metadata = (key: string, target: object): unknown[] =>
  (Reflect.getMetadata(key, target) as unknown[] | undefined) ?? [];

/**
 * A class, `forwardRef(() => X)`, or a dynamic module `{ module, imports, providers }`
 * (already awaited: `ConfigModule.forRoot` returns a promise of one).
 */
function unwrapImport(entry: unknown): { module: Ctor; extra: Record<string, unknown[]> } | null {
  if (isCtor(entry)) return { module: entry, extra: {} };
  if (entry === null || typeof entry !== 'object') return null;
  if ('forwardRef' in entry && typeof entry.forwardRef === 'function') {
    return unwrapImport((entry.forwardRef as () => unknown)());
  }
  if ('module' in entry && isCtor(entry.module)) {
    const dynamic = entry as Record<string, unknown>;
    const list = (key: string): unknown[] => (Array.isArray(dynamic[key]) ? dynamic[key] : []);
    return {
      module: entry.module,
      extra: {
        imports: list('imports'),
        providers: list('providers'),
        controllers: list('controllers'),
      },
    };
  }
  return null;
}

/** `X` or `{ provide, useClass: X }`; value and factory providers carry no class. */
function providerClass(provider: unknown): Ctor | null {
  if (isCtor(provider)) return provider;
  if (provider !== null && typeof provider === 'object' && 'useClass' in provider) {
    return isCtor(provider.useClass) ? provider.useClass : null;
  }
  return null;
}

async function moduleGraph(root: Ctor): Promise<ModuleNode[]> {
  const nodes = new Map<Ctor, ModuleNode>();
  const visit = async (entry: unknown): Promise<void> => {
    const unwrapped = unwrapImport(await entry);
    if (!unwrapped) return;
    const { module, extra } = unwrapped;
    const node = nodes.get(module) ?? { name: module.name, controllers: [], providers: [] };
    const firstVisit = !nodes.has(module);
    nodes.set(module, node);

    const controllers = [
      ...(firstVisit ? metadata(MODULE_METADATA.CONTROLLERS, module) : []),
      ...(extra.controllers ?? []),
    ];
    const providers = [
      ...(firstVisit ? metadata(MODULE_METADATA.PROVIDERS, module) : []),
      ...(extra.providers ?? []),
    ];
    node.controllers.push(...controllers.filter(isCtor));
    node.providers.push(...providers.map(providerClass).filter((ctor) => ctor !== null));

    const imports = [
      ...(firstVisit ? metadata(MODULE_METADATA.IMPORTS, module) : []),
      ...(extra.imports ?? []),
    ];
    for (const imported of imports) await visit(imported);
  };
  await visit(root);
  return [...nodes.values()];
}

const isProcessor = (ctor: Ctor): boolean =>
  Reflect.getMetadata(PROCESSOR_METADATA, ctor) !== undefined;

/** A class with at least one @RabbitSubscribe method: it consumes from the broker. */
const isSubscriber = (ctor: Ctor): boolean => {
  const prototype = ctor.prototype as Record<string, unknown> | undefined;
  if (!prototype) return false;
  return Object.getOwnPropertyNames(prototype).some((name) => {
    const method = Object.getOwnPropertyDescriptor(prototype, name)?.value as unknown;
    return (
      typeof method === 'function' && Reflect.getMetadata(RABBIT_HANDLER, method) !== undefined
    );
  });
};

const subscribersOf = (nodes: ModuleNode[]): string[] =>
  nodes.flatMap((node) => node.providers.filter(isSubscriber).map((ctor) => ctor.name));

const processorsOf = (nodes: ModuleNode[]): string[] =>
  nodes.flatMap((node) => node.providers.filter(isProcessor).map((ctor) => ctor.name));

const providersOf = (nodes: ModuleNode[]): string[] =>
  nodes.flatMap((node) => node.providers.map((ctor) => ctor.name));

const controllersOf = (nodes: ModuleNode[]): string[] =>
  nodes.flatMap((node) => node.controllers.map((ctor) => ctor.name));

/** Names of the modules in `graph` that declare a matching class but are not `*<suffix>`. */
const declaredOutside = (
  graph: ModuleNode[],
  suffix: string,
  declares: (node: ModuleNode) => boolean,
): string[] =>
  graph.filter((node) => declares(node) && !node.name.endsWith(suffix)).map((node) => node.name);

let apiGraph: ModuleNode[];
let workerGraph: ModuleNode[];

beforeAll(async () => {
  apiGraph = await moduleGraph(ApiModule);
  workerGraph = await moduleGraph(WorkerModule);
});

describe('api process', () => {
  it('registers no queue consumer', () => {
    expect(processorsOf(apiGraph)).toEqual([]);
  });

  it('registers no broker consumer', () => {
    expect(subscribersOf(apiGraph)).toEqual([]);
  });

  it('has no connection to the broker: what it sends is a row of the outbox (HLT-010)', () => {
    expect(apiGraph.map((node) => node.name)).not.toContain(MessagingModule.name);
    expect(metadata(MODULE_METADATA.EXPORTS, MessagingModule)).toContain(AmqpConnection);
  });

  it('writes to the outbox and never relays it: the relay starts on its own', () => {
    expect(providersOf(apiGraph)).toContain(Outbox.name);
    expect(providersOf(apiGraph)).not.toContain(OutboxRelayRunner.name);
  });

  it('declares controllers only in *HttpModule, and the probes', () => {
    expect(declaredOutside(apiGraph, 'HttpModule', (node) => node.controllers.length > 0)).toEqual([
      HealthModule.name,
    ]);
  });

  it('serves the controllers of every module (the walk is not vacuous)', () => {
    expect(controllersOf(apiGraph)).toEqual(
      expect.arrayContaining(['IdentityController', 'CatalogController', 'OrdersController']),
    );
  });
});

describe('worker process', () => {
  it('serves its probes over HTTP and nothing else', () => {
    expect(controllersOf(workerGraph)).toEqual(['HealthController']);
  });

  it('declares @Processor classes only in *WorkerModule', () => {
    expect(
      declaredOutside(workerGraph, 'WorkerModule', (node) => node.providers.some(isProcessor)),
    ).toEqual([]);
  });

  it('declares broker consumers only in *WorkerModule', () => {
    expect(
      declaredOutside(workerGraph, 'WorkerModule', (node) => node.providers.some(isSubscriber)),
    ).toEqual([]);
  });

  it('registers the consumers of orders, of the outbox and of the inbox (the walk is not vacuous)', () => {
    expect(processorsOf(workerGraph)).toEqual([
      'OrdersConsumer',
      'OutboxConsumer',
      'InboxConsumer',
      'IdempotencyConsumer',
    ]);
    expect(subscribersOf(workerGraph)).toEqual([
      'InventoryEventsConsumer',
      'PaymentEventsConsumer',
      'SagaTimeoutsConsumer',
    ]);
  });

  it('is connected to the broker', () => {
    expect(workerGraph.map((node) => node.name)).toContain(MessagingModule.name);
  });

  it('runs the relay of the outbox', () => {
    expect(providersOf(workerGraph)).toContain(OutboxRelayRunner.name);
  });
});
