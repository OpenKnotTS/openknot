import { integrationOf } from "@openknot-ts/behavior/internal/bindable";

export const integration = integrationOf("@openknot-ts/flow", async () =>
  (await import("./wire/adapter.ts")).createFlowAdapter(),
);
