import { createLogFromRoleCommand } from "./commands.ts";
import { inbox } from "@openknot-ts/inbox";

export const roleChangedListener = inbox({ name: "role-log", handler: createLogFromRoleCommand });
