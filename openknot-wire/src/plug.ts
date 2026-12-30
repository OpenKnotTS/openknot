import { hasMarker } from "./internal/marker.ts";
import type { NoRequirements, RequirementsOptions } from "./internal/requirements.ts";
import { snapshotRequirements } from "./internal/requirements.ts";
import type { CancellationOptions, Requirements } from "./providers.ts";

export const PlugMarker = Symbol.for("@openknot-ts/wire/plug");

export interface PlugHandle {
  /** Releases what bind() acquired; once the signal aborts, the shutdown's limit has passed and it closes by force. */
  release(options: CancellationOptions): void | Promise<void>;
}

export interface PlugDefinition {
  readonly [PlugMarker]: true;
  readonly kind: "plug";
  readonly port: object;
  readonly requirements: Requirements;
  readonly bind: (ctx: never) => unknown;
  /** Port integrations own and interpret the immutable extension options. */
  readonly options: Readonly<Record<string, unknown>>;
}

/** `Implementation` is what its bind() returns, for a consumer that accepts only some implementations of the port. */
export interface Plug<
  P extends object = object,
  R extends Requirements = NoRequirements,
  Implementation = unknown,
> extends PlugDefinition {
  readonly port: P;
  readonly requirements: R;
  readonly bind: (ctx: never) => Implementation;
}

/** Optional port integrations contribute their typed declaration signatures. */
export interface PlugOptions<_P extends object, _R extends Requirements> {}

type Contributed<P extends object, R extends Requirements> = PlugOptions<P, R>[keyof PlugOptions<P, R>];

/** The bind() that the integration of a port contributed; never for a value that is no port. */
type Bind<P extends object, R extends Requirements> = [Contributed<P, R>] extends [never]
  ? never
  : Contributed<P, R> extends { readonly bind: infer B extends (ctx: never) => unknown }
    ? B
    : never;

export interface PlugFactory {
  <
    const P extends object,
    Implementation extends ReturnType<Bind<NoInfer<P>, NoInfer<R>>>,
    const R extends Requirements = NoRequirements,
  >(
    options: RequirementsOptions<R> & {
      readonly port: P;
      readonly bind: (ctx: Parameters<Bind<NoInfer<P>, NoInfer<R>>>[0]) => Implementation;
    },
  ): Plug<P, NoInfer<R>, Implementation>;
}

function declarePlug(
  options: RequirementsOptions<Requirements> & {
    readonly port: object;
    readonly bind: (ctx: never) => unknown;
  },
): PlugDefinition {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("A plug requires { port, bind, requirements? }");
  }

  const bind = options.bind;
  const declaredPort = options.port;

  if (typeof bind !== "function") {
    throw new TypeError("A plug requires { port, bind, requirements? }");
  }

  if (typeof declaredPort !== "object" || declaredPort === null || Array.isArray(declaredPort)) {
    throw new TypeError("A plug requires one port or an explicit port composition");
  }

  const requirements = snapshotRequirements(options.requirements);

  if ("port" in requirements) {
    throw new TypeError("Reserved requirement name: port");
  }

  const extension = Object.freeze(
    Object.fromEntries(
      Object.keys(options)
        .filter((key) => !["port", "requirements", "bind"].includes(key))
        .map((key) => [key, Reflect.get(options, key)]),
    ),
  );

  return Object.freeze({
    options: extension,
    [PlugMarker]: true as const,
    kind: "plug" as const,
    port: declaredPort,
    requirements,
    bind,
  });
}

export const plug = declarePlug as PlugFactory;

export function isPlug(value: unknown): value is PlugDefinition {
  return hasMarker(value, PlugMarker);
}
