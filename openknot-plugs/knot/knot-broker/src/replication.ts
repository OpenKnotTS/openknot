import { broker, route } from "./broker.ts";
import type { ReplicationHandlers, ReplicationMessage } from "@openknot-ts/replication";
import { decodeReplicationMessage, encodeReplicationMessage, replicationChannel } from "@openknot-ts/replication";
import { unit } from "@openknot-ts/wire";

const channel = "openknot:replication";

/** Carries what `@openknot-ts/replication` tells the other instances, and reports when some of it may be missing. */
export const brokerReplicationChannel = unit({
  provides: replicationChannel,
  requirements: { broker },
  factory: ({ broker }) => ({
    async publish(message: ReplicationMessage) {
      broker.publish(channel, encodeReplicationMessage(message));
    },
    async subscribe({ message: receive, lost, restored }: ReplicationHandlers) {
      const listener = (text: string) => {
        const message = decodeReplicationMessage(text);
        if (message !== undefined) {
          receive(message);
        }
      };
      broker.events.on(route(channel), listener);
      const stop = broker.onGap({ lost, restored });
      return {
        async close() {
          broker.events.off(route(channel), listener);
          stop();
        },
      };
    },
  }),
});
