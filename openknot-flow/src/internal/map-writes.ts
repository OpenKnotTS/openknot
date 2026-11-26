import { modelWriterMethods } from "../writer.ts";
import { isRecorded, markRecorded } from "./recorded-write.ts";

type Call = (...args: never[]) => unknown;
/** Map either a function writer or every method of a model writer. */
export function mapWrites(value: unknown, map: (call: Call, name?: string) => Call): unknown {
  if (typeof value === "function") {
    return map(value as Call);
  }
  if (typeof value !== "object" || value === null) {
    throw new TypeError("A model writer must be an object.");
  }
  return Object.freeze(
    Object.fromEntries(
      modelWriterMethods.map((name) => {
        const call: unknown = Reflect.get(value, name);
        if (typeof call !== "function") {
          throw new TypeError(`A model writer requires ${name}.`);
        }
        const bound = (...args: never[]) => Reflect.apply(call, value, args);
        return [name, map(isRecorded(call) ? markRecorded(bound) : bound, name)];
      }),
    ),
  );
}
