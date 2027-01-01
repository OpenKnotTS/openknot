import { contentTests } from "../../knot-rest/test/content-tests.ts";
import { restNodeHttp } from "../src/index.ts";
import { http, httpServer } from "@openknot-ts/knot-http-node";
import { openAsBlob } from "node:fs";
import { test } from "node:test";

contentTests(test, { modules: [http, restNodeHttp], server: httpServer, open: openAsBlob });
