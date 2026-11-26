import { restRoutes } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import { ActorAuthenticationError, command, expose, guard, query } from "@openknot-ts/flow";
import { z } from "zod";

const RoleNameTaken = error("RoleNameTaken", (role: string) => ({ message: `Role ${role} exists`, role }));
const AccessDenied = error("AccessDenied");
const access = guard<string>()({ run: (token) => (token === "allow" ? success() : failure(AccessDenied())) });
const createRole = expose({
  handler: command<{ readonly name: string }, { readonly id: string }>()({
    run: (input) => (input.name === "" ? failure(RoleNameTaken(input.name)) : success({ id: "r1" })),
  }),
  guards: { access },
});
const getState = expose({ handler: query({ run: () => success(1) }) });
const port = expose.compose({ createRole, getState });
const input = z.object({ name: z.string() });
const guards = () => ({ access: "allow" });

restRoutes({
  port,
  errors: { AccessDenied: 403 },
  routes: {
    createRole: {
      post: "/roles",
      input,
      guards,
      errors: {
        RoleNameTaken: (taken) => {
          const role: string = taken.role;
          // @ts-expect-error The handler is narrowed to its own error type.
          void taken.issues;
          return { status: 409, body: { role } };
        },
      },
    },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  routes: {
    // @ts-expect-error Every authored error needs a status in the route or the router.
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409 } },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403 },
  routes: {
    // @ts-expect-error Unknown error types are rejected.
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409, Missing: 404 } },
    getState: { get: "/state" },
  },
});

// The router also maps the failures plugs throw, which no exposure declares, such as a capability's own.
restRoutes({
  port,
  errors: {
    AccessDenied: 403,
    WriteConflict: 409,
    Unavailable: (failed) => {
      const type: "Unavailable" = failed.type;
      // @ts-expect-error A plug's failure is known by its type only.
      void failed.issues;
      return { status: 503, body: { type } };
    },
  },
  routes: {
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409 } },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: {
    AccessDenied: 403,
    // @ts-expect-error A type maps to a status or a function.
    WriteConflict: "conflict",
  },
  routes: {
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409 } },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    // @ts-expect-error An exposure with input needs an input schema.
    createRole: { post: "/roles", guards },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    // @ts-expect-error The schema's output must be the exposure's input.
    createRole: { post: "/roles", input: z.object({ title: z.string() }), guards },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    // @ts-expect-error Guards with data inputs need their mapping.
    createRole: { post: "/roles", input },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    // @ts-expect-error The mapping supplies each guard's own input type.
    createRole: { post: "/roles", input, guards: () => ({ access: 1 }) },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    createRole: { post: "/roles", input, guards },
    // @ts-expect-error A route has exactly one method.
    getState: { get: "/state", post: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    createRole: { post: "/roles", input, guards },
    // @ts-expect-error An exposure without input takes no input schema.
    getState: { get: "/state", input },
  },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  // @ts-expect-error Every member of the composition needs a route.
  routes: { createRole: { post: "/roles", input, guards } },
});

restRoutes({
  port,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  routes: {
    createRole: { post: "/roles", input, guards },
    getState: { get: "/state" },
    // @ts-expect-error Routes name only members of the composition.
    other: { get: "/other" },
  },
});

restRoutes({
  port: createRole,
  errors: { AccessDenied: 403 },
  routes: {
    post: "/roles",
    input,
    guards,
    errors: { RoleNameTaken: (taken) => ({ status: 409, body: { role: taken.role } }) },
  },
});

restRoutes({
  port: createRole,
  errors: { AccessDenied: 403, RoleNameTaken: 409 },
  // @ts-expect-error One exposure's route is checked like a member's: its input schema is required.
  routes: { post: "/roles", guards },
});

restRoutes({
  port: getState,
  // @ts-expect-error One exposure takes its route directly, not keyed by name.
  routes: { getState: { get: "/state" } },
});

// The router's keys are literal types: a map of arbitrary keys would hide a declared error with no status.
const anyType: Record<string, number> = { AccessDenied: 403 };
restRoutes({
  port,
  // @ts-expect-error A map of arbitrary types covers no declared error.
  errors: anyType,
  routes: {
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409 } },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: { AccesDenied: 403 },
  routes: {
    // @ts-expect-error A misspelt declared error leaves it without a status.
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409 } },
    getState: { get: "/state" },
  },
});

restRoutes({
  port,
  errors: {
    // The router also handles a declared error, narrowed to it.
    RoleNameTaken: (taken) => {
      const role: string = taken.role;
      // @ts-expect-error The handler is narrowed to its own error type.
      void taken.issues;
      return { status: 409, body: { role } };
    },
    // @ts-expect-error A declared error's handler takes that error, not another's.
    AccessDenied: (denied: { readonly role: string }) => ({ status: 403, body: denied.role }),
  },
  routes: {
    createRole: { post: "/roles", input, guards },
    getState: { get: "/state" },
  },
});

// The framework answers its own errors, so a router cannot map them to another status or leak their causes.
restRoutes({
  port,
  errors: {
    AccessDenied: 403,
    // @ts-expect-error Flow's failures are the framework's.
    InternalFlowError: 409,
    // @ts-expect-error Flow's failures are the framework's.
    UnitOfWorkError: (failed) => ({ status: 409, body: failed.cause }),
    // @ts-expect-error The router answers its own input failures.
    InvalidInput: 409,
    // @ts-expect-error The adapters' body failure is the framework's.
    RestBodyError: 409,
    // @ts-expect-error The actor resolution failure is the framework's.
    ActorAuthenticationError: 409,
    // @ts-expect-error A cancelled input is the framework's.
    InputCancelledError: 409,
  },
  routes: {
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409, AccessDenied: 403 } },
    getState: { get: "/state" },
  },
});

// A template of keys could stand for any error, so a route could not see a declared one still lacks its status.
const templated: Record<`Role${string}`, number> = { RoleNameTaken: 409 };
restRoutes({
  port,
  // @ts-expect-error Router keys are finite literal types.
  errors: templated,
  routes: {
    createRole: { post: "/roles", input, guards, errors: { RoleNameTaken: 409, AccessDenied: 403 } },
    getState: { get: "/state" },
  },
});

// A guard's ActorAuthenticationError is declared like any other error, and needs its status in the route or the router.
const credentials = guard({ requirements: {}, run: () => failure(ActorAuthenticationError()) });
const secured = expose({ handler: command({ run: () => success() }), guards: { credentials } });
// @ts-expect-error A declared error has a status in the route or the router.
restRoutes({ port: secured, routes: { post: "/secured" } });
restRoutes({ port: secured, routes: { post: "/secured", errors: { ActorAuthenticationError: 401 } } });
restRoutes({ port: secured, errors: { ActorAuthenticationError: 401 }, routes: { post: "/secured" } });

// An exposure's own error named like the router's input failure is declared like any other, and needs its status.
const InvalidInput = error("InvalidInput");
const declaring = expose({ handler: command({ run: () => failure(InvalidInput()) }) });
// @ts-expect-error A declared error has a status in the route or the router.
restRoutes({ port: declaring, routes: { post: "/declaring" } });
restRoutes({ port: declaring, routes: { post: "/declaring", errors: { InvalidInput: 409 } } });
restRoutes({ port: declaring, errors: { InvalidInput: 409 }, routes: { post: "/declaring" } });
