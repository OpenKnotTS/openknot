import { brokerConfig, privateAddress } from "./config.ts";
import { listen, post } from "./endpoint.ts";
import type { Link } from "./link.ts";
import { link } from "./link.ts";
import type { Batch, Delivery, Frame } from "./message.ts";
import { encode } from "./message.ts";
import type { BrokerInstance } from "./store.ts";
import { brokerStore } from "./store.ts";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { logger } from "@openknot-ts/logging/wire";
import { resource } from "@openknot-ts/wire";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { isIPv6 } from "node:net";
import { setImmediate as turn } from "node:timers/promises";

/** How often an instance reads the messages that others can only leave in the database. */
const slowReadMs = 1_000;
/** Stored messages one statement takes. */
const takeSize = 100;

/** Hears when messages of other instances may not have arrived. */
export interface GapWatch {
  lost(): void;
  /** What is published from now on arrives; what was missed does not come again. */
  restored(): void;
}

export interface Broker {
  /** Emits each message under `route(channel)`; its listeners are this instance's subscriptions. */
  readonly events: EventEmitter;
  /** Hands a message to this instance's subscribers now and to the other instances in the background. */
  publish(channel: string, message: unknown): void;
  /** Calls `lost` when messages were missed, since the others had taken this instance for dead. */
  onMissed(lost: () => void): () => void;
  /**
   * Watches for messages that may be missing: also when another instance stopped responding, which may have died before
   * it sent its last ones, and when one could neither reach this instance nor leave its messages in the database.
   */
  onGap(watch: GapWatch): () => void;
  /** Sets this instance's one consumer of a queue; `wake` runs when a lane, or any of them, may have a record for it. */
  consume(queue: string, wake: (lane?: number) => void): () => void;
  /** Says that a queue's lane has a new record: to the consumer of this instance, or else to the other instances. */
  wake(queue: string, lane: number): void;
  /** Whether the others still count this instance as alive. */
  alive(): boolean;
}

/** An event name of its own, since an emitter treats some names, such as `error`, specially. */
export const route = (channel: string): string => `channel:${channel}`;

function endpointUrl(host: string, port: number): string {
  const reachable = host === "0.0.0.0" || host === "::" ? privateAddress() : host;
  return `http://${isIPv6(reachable) ? `[${reachable}]` : reachable}:${port}`;
}

/**
 * This process among the instances that share the store. It registers itself, greets the others, renews its row and
 * drops the ones that stopped renewing theirs; one link to each carries its messages.
 */
export const broker = resource({
  requirements: { store: brokerStore, settings: brokerConfig, logger, failures: unattendedFailures },
  async initialize({ store, settings, logger, failures }, { signal }) {
    const heartbeatMs = settings.BROKER_HEARTBEAT_MS;
    const expiryMs = heartbeatMs * 3.5;
    const detached = AsyncLocalStorage.snapshot();
    const closing = new AbortController();
    const events = new EventEmitter().setMaxListeners(0);
    const links = new Map<string, Link>();
    const consumers = new Map<string, (lane?: number) => void>();
    const missed = new Set<() => void>();
    const gaps = new Set<GapWatch>();
    /** The last batch taken from each instance. */
    const taken = new Map<string, number>();
    /** Instances whose messages arrive through the database. */
    const slow = new Set<string>();
    let batches = 0;
    let stopping = false;
    let outage = false;
    let renewedAt = performance.now();
    /** Since when the store has answered every round; the others could not renew their rows while it did not. */
    let steadySince: number | undefined;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    let slowRead: ReturnType<typeof setTimeout> | undefined;
    let round: Promise<void> = Promise.resolve();
    let collecting: Promise<void> = Promise.resolve();
    let emitting: Promise<void> = Promise.resolve();

    /** Reports the first failure of an outage of the store; the next round that succeeds ends it. */
    function storeFailed(error: unknown): void {
      if (!outage) {
        outage = true;
        failures({ error, source: "openknot.broker" });
      }
    }

    function lose(): void {
      for (const watch of gaps) {
        watch.lost();
      }
    }

    function restore(): void {
      for (const watch of gaps) {
        watch.restored();
      }
    }

    function gap(): void {
      lose();
      restore();
    }

    /** Hands out a batch after the ones before it, unless it arrived already. */
    function accept({ from, number, lost, deliveries }: Batch): Promise<void> {
      if (number > (taken.get(from) ?? 0)) {
        taken.set(from, number);
        if (lost) {
          gap();
        }
        const emitted = emitting.then(() => emit(deliveries));
        emitting = emitted.catch(() => undefined);
        return emitted;
      }
      return emitting;
    }

    async function emit(deliveries: readonly Delivery[]): Promise<void> {
      for (const delivery of deliveries) {
        if ("queue" in delivery) {
          consumers.get(delivery.queue)?.(delivery.lane);
        } else {
          events.emit(route(delivery.channel), JSON.parse(delivery.text));
          // The subscribers take each message before the next: a batch may be longer than their queues.
          await turn();
        }
      }
    }

    async function takeStored(): Promise<void> {
      for (;;) {
        const messages = await store.take(self.id, takeSize);
        for (const message of messages) {
          const batch = JSON.parse(message) as Batch;
          const sender = links.get(batch.from);
          if (sender !== undefined && !slow.has(batch.from)) {
            slow.add(batch.from);
            logger.warn("An instance cannot reach this one: receiving its messages slowly through the database", {
              "openknot.broker.instance": sender.to.url,
            });
          }
          await accept(batch);
        }
        if (messages.length < takeSize) {
          return;
        }
      }
    }

    /** Reads what the database holds for this instance, after any reading that already runs. */
    function collect(): Promise<void> {
      const reading = collecting.then(takeStored).finally(() => {
        clearTimeout(slowRead);
        if (slow.size > 0 && !stopping) {
          slowRead = setTimeout(() => void collect().catch(storeFailed), slowReadMs);
        }
      });
      collecting = reading.catch(() => undefined);
      return reading;
    }

    function meet(to: BrokerInstance, late = false): Link {
      const known = links.get(to.id);
      if (known !== undefined) {
        return known;
      }
      const attributes = { "openknot.broker.instance": to.url };
      const added = link({
        to,
        self,
        late,
        next: () => ++batches,
        post: (frame) => post(to, frame, closing.signal),
        put: (batch) =>
          store.put(to.id, JSON.stringify(batch)).then(
            () => true,
            (error: unknown) => {
              storeFailed(error);
              return false;
            },
          ),
        detached,
        onIsolated: (isolated) =>
          isolated
            ? logger.warn("Instance unreachable: sending to it slowly through the database", attributes)
            : logger.info("Instance reachable again", attributes),
      });
      links.set(to.id, added);
      added.greet();
      return added;
    }

    function part(id: string): void {
      const left = links.get(id);
      if (left === undefined) {
        return;
      }
      left.close();
      links.delete(id);
      taken.delete(id);
      slow.delete(id);
      // It may have left records of a queue behind.
      for (const wake of consumers.values()) {
        wake();
      }
    }

    async function receive(frame: Frame): Promise<void> {
      switch (frame.kind) {
        case "batch":
          return accept(frame);
        case "bye":
          return part(frame.from);
        case "hello": {
          meet(frame.from, frame.again);
          if (frame.stored) {
            await collect();
          }
          if (frame.lost) {
            gap();
          }
          if (slow.delete(frame.from.id)) {
            logger.info("Instance reaches this one again", { "openknot.broker.instance": frame.from.url });
          }
        }
      }
    }

    async function renew(): Promise<void> {
      const known = [...links.keys()];
      const counted = await store.renew(self.id);
      if (!counted) {
        await store.join(self);
      }
      const members = (await store.members()).filter(({ id }) => id !== self.id);
      const now = performance.now();
      renewedAt = now;
      steadySince ??= now;
      if (outage) {
        outage = false;
        logger.info("Broker store restored");
      }

      const present = new Set(members.map(({ id }) => id));
      // They left without a farewell.
      let unheard = false;
      for (const id of known) {
        if (!present.has(id) && links.has(id)) {
          part(id);
          unheard = true;
        }
      }
      for (const { silentMs, ...member } of members) {
        if (silentMs < expiryMs) {
          meet(member, true).alive(silentMs);
        }
      }
      if (!counted) {
        logger.warn("The other instances had taken this one for dead: it joined again");
        for (const lost of missed) {
          lost();
        }
        lose();
        for (const each of links.values()) {
          each.greet();
        }
        // The others send to this instance again once they answered its greeting.
        void Promise.all([...links.values()].map((each) => each.settled())).then(restore);
      }

      const dead = members.filter(({ silentMs }) => silentMs >= expiryMs);
      if (dead.length > 0 && now - steadySince >= expiryMs) {
        await store.leave(dead.map(({ id }) => id));
        for (const { id, url } of dead) {
          logger.warn("Instance stopped responding and was removed", { "openknot.broker.instance": url });
          part(id);
        }
        unheard = true;
      }
      if (unheard && counted) {
        gap();
      }
      await collect();
    }

    function beat(): void {
      heartbeat = setTimeout(() => {
        round = renew()
          .catch((error: unknown) => {
            steadySince = undefined;
            storeFailed(error);
          })
          .then(() => {
            if (!stopping) {
              beat();
            }
          });
      }, heartbeatMs);
    }

    const token = randomUUID();
    const endpoint = await listen({
      host: settings.BROKER_HOST,
      port: settings.BROKER_PORT,
      token,
      signal,
      receive,
      onError: storeFailed,
    });
    const self: BrokerInstance = Object.freeze({
      id: randomUUID(),
      url: settings.BROKER_URL ?? endpointUrl(settings.BROKER_HOST, endpoint.port),
      token,
    });

    try {
      // Of two instances that start together, at least the one that reads later sees the other and greets it.
      await store.join(self);
      signal.throwIfAborted();
      renewedAt = steadySince = performance.now();
      for (const { silentMs, ...member } of await store.members()) {
        if (member.id !== self.id && silentMs < expiryMs) {
          meet(member);
        }
      }
      // Once they answered, what they publish reaches this instance.
      await Promise.all([...links.values()].map((each) => each.settled()));
      signal.throwIfAborted();
    } catch (error) {
      stopping = true;
      closing.abort();
      for (const each of links.values()) {
        each.close();
      }
      await Promise.allSettled([store.leave([self.id]), endpoint.close(AbortSignal.abort())]);
      throw error;
    }
    beat();
    logger.info(`Broker instance listening on ${self.url}`, { "openknot.broker.instances": links.size + 1 });

    const value: Broker = Object.freeze({
      events,
      publish(channel: string, message: unknown) {
        const text = encode(message);
        for (const each of links.values()) {
          each.send({ channel, text });
        }
        events.emit(route(channel), JSON.parse(text));
      },
      onMissed(lost: () => void) {
        missed.add(lost);
        return () => void missed.delete(lost);
      },
      onGap(watch: GapWatch) {
        gaps.add(watch);
        return () => void gaps.delete(watch);
      },
      consume(queue: string, wake: (lane?: number) => void) {
        consumers.set(queue, wake);
        return () => void consumers.delete(queue);
      },
      wake(queue: string, lane: number) {
        const local = consumers.get(queue);
        if (local !== undefined) {
          local(lane);
          return;
        }
        for (const each of links.values()) {
          each.send({ queue, lane });
        }
      },
      alive: () => performance.now() - renewedAt < expiryMs,
    });

    return {
      value,
      async release({ signal }) {
        stopping = true;
        clearTimeout(heartbeat);
        clearTimeout(slowRead);
        const force = () => closing.abort();
        signal.addEventListener("abort", force, { once: true });
        if (signal.aborted) {
          force();
        }
        await round;
        await collecting;
        await Promise.all([...links.values()].map((each) => each.settled()));
        // An instance that misses the farewell finds the row gone in its next round.
        await Promise.allSettled(
          [...links.values()].map(({ to }) => post(to, { kind: "bye", from: self.id }, closing.signal)),
        );
        for (const each of links.values()) {
          each.close();
        }
        try {
          await store.leave([self.id]);
        } finally {
          await endpoint.close(signal);
          signal.removeEventListener("abort", force);
        }
      },
    };
  },
});
