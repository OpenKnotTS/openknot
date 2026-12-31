import type { RoleState } from "./models/role.ts";

export type RoleEvent = {
  readonly type: "RoleChanged";
  readonly role: RoleState;
};
