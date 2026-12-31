import type { RoleEvent } from "../behavior/events.ts";
import type { LogState } from "../behavior/models/log.ts";
import type { RoleState } from "../behavior/models/role.ts";
import { createRoleOp, createLogFromRoleOp } from "../behavior/operations.ts";
import { saveRoleWriter, saveLogWriter, rolePublisher } from "./ports.ts";
import { success } from "@openknot-ts/behavior";
import { command } from "@openknot-ts/flow";

export const createRoleCommand = command<RoleState, RoleState>()({
  requirements: { createRoleOp, saveRoleWriter, rolePublisher },
  run: async (input, ctx) => {
    const result = await ctx.createRoleOp(input);

    if (result.isError) {
      return result;
    }

    const { output, events } = result.value;
    const saved = await ctx.saveRoleWriter.upsert(output.next);

    for (const event of events) {
      await ctx.rolePublisher.publish(event);
    }

    const { id, name, active } = saved.next;
    return success({ id, name, active });
  },
});

export const createLogFromRoleCommand = command<RoleEvent, LogState>()({
  requirements: { createLogFromRoleOp, saveLogWriter },
  run: async (input, ctx) => {
    const result = await ctx.createLogFromRoleOp(input);

    if (result.isError) {
      return result;
    }

    const saved = await ctx.saveLogWriter(result.value.output.next);
    return success(saved.next);
  },
});
