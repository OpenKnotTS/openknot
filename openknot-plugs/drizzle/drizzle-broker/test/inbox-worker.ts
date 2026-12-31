// A worker instance that dies as `kill -9` would have it, while it handles an event: just before its commit or just
// after it, when the broker does not know yet that the event was handled.
import { storageOf } from "./databases.ts";
import { inboxApplication } from "./inbox-application.ts";

const [, , url, moment] = process.argv;
const die = () => void process.kill(process.pid, "SIGKILL");

await inboxApplication(storageOf(url!), {
  audit: moment === "before the commit" ? { working: die } : { working() {}, committed: die },
}).start();
process.send!("ready");
