import { collect, unit } from "@openknot-ts/wire";
import type { IncomingMessage, RequestListener, Server } from "node:http";
import type { Duplex } from "node:stream";

/** Protocol integrations implement this reference; the Node host knows only the native handler. */
export const httpHandler = unit.contract<RequestListener>();

/**
 * Native request middleware either answers the request or forwards it to the next handler; `next(error)` fails the
 * request instead, as Connect and Express middleware do.
 */
export type HttpMiddleware = (
  this: Server,
  request: Parameters<RequestListener>[0],
  response: Parameters<RequestListener>[1],
  next: (error?: unknown) => void,
) => void;

/** Only middleware units listed by selected modules join the host's request pipeline. */
export const httpMiddleware = collect.contract<HttpMiddleware>();

/** A protocol that takes over connections, such as a WebSocket server in its `noServer` mode. */
export interface HttpUpgrade {
  /** The pathname whose upgrades it takes; an upgrade to any other path is an ordinary request. */
  readonly path: string;
  /** Answers the handshake and owns the connection from then on. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void | Promise<void>;
  /** Says goodbye to its open connections as the host stops, and resolves once they are closed. */
  close(): void | Promise<void>;
}

/** Only upgrades listed by selected modules join the host. */
export const httpUpgrade = collect.contract<HttpUpgrade>();
