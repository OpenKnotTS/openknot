import { createRoleExposure, getStateExposure } from "../../../app/flow/exposures.ts";
import { trpcAuthentication } from "@openknot-ts/trpc-context/wire";
import { trpcRouter as declareTrpcRouter } from "@openknot-ts/trpc-router";
import { VersionConflict } from "@openknot-ts/versioning";
import type { Resolved } from "@openknot-ts/wire";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

const roleInput = z.object({
  id: z.string(),
  name: z.string(),
  active: z.boolean(),
});

export const trpcRouter = declareTrpcRouter({
  requirements: { authentication: trpcAuthentication, createRoleExposure, getStateExposure },
  routes: ({ trpc, authentication, createRoleExposure, getStateExposure }) => {
    // A write that lost to another one is the client's conflict, not a server failure.
    const conflicts = trpc.middleware(async ({ next }) => {
      const result = await next();
      if (!result.ok && VersionConflict.is(result.error.cause)) {
        throw new TRPCError({ code: "CONFLICT", message: result.error.cause.message, cause: result.error.cause });
      }
      return result;
    });
    const protectedProcedure = trpc.procedure.use(authentication).use(conflicts);

    return {
      createRole: protectedProcedure.input(roleInput).mutation(createRoleExposure),
      getState: protectedProcedure.query(getStateExposure),
    };
  },
});

export type AppRouter = Resolved<typeof trpcRouter>;
