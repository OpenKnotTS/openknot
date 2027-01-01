import { contentTests } from "../../knot-rest/test/content-tests.ts";
import { restBunHttp } from "../src/index.ts";
import { http, httpServer } from "@openknot-ts/knot-http-bun";
import { test } from "bun:test";

contentTests(test, { modules: [http, restBunHttp], server: httpServer, open: (path) => Bun.file(path) });
