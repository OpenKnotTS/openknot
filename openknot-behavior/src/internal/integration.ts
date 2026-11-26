import { integrationOf } from "./bindable.ts";

export const integration = integrationOf("@openknot-ts/behavior", async () =>
  (await import("./wire/adapter.ts")).behaviorAdapter(),
);
