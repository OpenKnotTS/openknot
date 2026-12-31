import { config } from "@openknot-ts/wire";
import { networkInterfaces } from "node:os";

/** The first IPv4 address other machines may reach; loopback on a machine without a network. */
export function privateAddress(): string {
  return (
    Object.values(networkInterfaces())
      .flatMap((addresses) => addresses ?? [])
      .find(({ family, internal }) => family === "IPv4" && !internal)?.address ?? "127.0.0.1"
  );
}

function integer(value: string, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < minimum || parsed > maximum) {
    throw new TypeError(`must be an integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function httpUrl(value: string): string {
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new TypeError("must be an http or https URL");
  }
  return value;
}

export const brokerConfig = config({
  /** The address the broker's own endpoint binds. */
  BROKER_HOST: (value) => value?.trim() || privateAddress(),
  /** Its port; `0` picks a free one. */
  BROKER_PORT: (value = "0") => integer(value, 0, 65_535),
  /** Where the other instances reach the endpoint, when that is not the address it binds. */
  BROKER_URL: (value) => (value === undefined ? undefined : httpUrl(value)),
  /** How often an instance renews its row. The others take it for dead after three and a half times as long. */
  BROKER_HEARTBEAT_MS: (value = "10000") => integer(value, 100, 600_000),
});
