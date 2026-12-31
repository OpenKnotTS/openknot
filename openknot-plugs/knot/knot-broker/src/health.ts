import { broker } from "./broker.ts";
import { healthCheck } from "@openknot-ts/health";

/**
 * Down while this instance has not renewed its row for so long that the others take it for dead. A queue whose listener
 * keeps failing is a matter of `outboxHealth()` from `@openknot-ts/outbox/health`.
 */
export function brokerHealth({ name = "broker" }: { readonly name?: string } = {}) {
  return healthCheck({
    name,
    requirements: { broker },
    check: async ({ broker }) => (broker.alive() ? "up" : "down"),
  });
}
