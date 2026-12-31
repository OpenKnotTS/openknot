import { roleChangedListener } from "../../app/flow/listeners.ts";
import { rolePublisher } from "../../app/flow/ports.ts";
import "@openknot-ts/flow/wire";
import { brokerQueues } from "@openknot-ts/knot-broker";
import { providePlugs } from "@openknot-ts/wire";

const { queuePublisher, queueListener } = brokerQueues({ roles: ["roles.log"] });

export const rolePublishing = queuePublisher({ topic: "roles" }, rolePublisher);
export const roleEvents = queueListener({ queue: "roles.log" }, roleChangedListener);

export const channels = providePlugs([rolePublishing, roleEvents]);
