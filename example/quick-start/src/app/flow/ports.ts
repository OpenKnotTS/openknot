import type { RoleEvent } from "../behavior/events.ts";
import type { LogState } from "../behavior/models/log.ts";
import { Role } from "../behavior/models/role.ts";
import { error, reader } from "@openknot-ts/behavior";
import { publisher, writer } from "@openknot-ts/flow";
import type { Upserted } from "@openknot-ts/flow";

export const AccessDenied = error("AccessDenied");
export type AccessDenied = ReturnType<typeof AccessDenied>;

// Persistence
export const saveRoleWriter = writer(Role);
export const saveLogWriter = writer<(log: LogState) => Promise<Upserted<LogState>>>();

// Messaging
export const rolePublisher = publisher<RoleEvent>();

// Access
export const userHasAccessToRole = reader<(userId: string | undefined) => Promise<boolean>>();
