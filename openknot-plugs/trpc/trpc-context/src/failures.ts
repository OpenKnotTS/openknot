/** The errors Flow inputs rejected with: Flow has logged and reported them, wherever a procedure passes them on. */
const executions = new WeakSet<object>();

export function rejectedByFlow(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    executions.add(error);
  }
}

export function isRejectedByFlow(error: unknown): boolean {
  return typeof error === "object" && error !== null && executions.has(error);
}
