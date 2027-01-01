import { contentTests } from "../../knot-rest/test/content-tests.ts";
import { restFastify } from "../src/index.ts";
import { fastifyHttp, fastifyServer } from "@openknot-ts/fastify-server";
import { openAsBlob } from "node:fs";
import { test } from "node:test";

contentTests(test, { modules: [fastifyHttp, restFastify], server: fastifyServer, open: openAsBlob });
