import { application } from "./container/application.ts";
import { accessConfig } from "./plugs/io/index.ts";
import { runApplication } from "@openknot-ts/wire";

const app = await runApplication(application);

console.log(`Example token: ${app.resolve(accessConfig).ACCESS_TOKEN}`);

await app.stopped;
