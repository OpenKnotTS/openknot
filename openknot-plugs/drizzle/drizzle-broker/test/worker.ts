// A worker instance in a process of its own: it reports the topic messages it receives and the queue records it runs.
// As "stuck" it never finishes a record, for a test that kills it.
import { application } from "./cluster.ts";
import { storageOf } from "./databases.ts";

const [, , url, mode] = process.argv;
const report = (event: object) => void process.send!(event);

const { changes, start } = application(storageOf(url!), (audited, messageId) => {
  report({ audited, messageId, at: performance.timeOrigin + performance.now() });
  return mode === "stuck" ? new Promise(() => undefined) : undefined;
});
const app = await start();
const messages = await app.resolve(changes).subscribe({ input: "all" });
process.once("message", () => void app.stop().then(() => process.disconnect()));
report({ ready: true });
for await (const { name } of messages) {
  report({ received: name });
}
