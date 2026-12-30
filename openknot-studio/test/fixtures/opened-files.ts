/**
 * Loaded with `--import` into a process of the analysis: each file that the compiler is asked to open is written, one per line, to the
 * file that `OPENKNOT_OPENED_FILES` names, so that a test sees what a process of its own reads.
 */
import { appendFileSync } from "node:fs";
import { API } from "typescript/unstable/sync";

const log = process.env.OPENKNOT_OPENED_FILES!;
const updateSnapshot = API.prototype.updateSnapshot;
API.prototype.updateSnapshot = function (this: API, ...args: Parameters<API["updateSnapshot"]>) {
  for (const file of args[0]?.openFiles ?? []) {
    if (typeof file === "string") {
      appendFileSync(log, `${file}\n`);
    }
  }
  return updateSnapshot.apply(this, args);
};
