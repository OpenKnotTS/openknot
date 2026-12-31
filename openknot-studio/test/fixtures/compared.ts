import { blueprintDiff } from "../../src/blueprint-diff.ts";
import type { ChangedPath } from "../../src/blueprint-diff.ts";

/** What the comparison of two snapshots tells, with the nodes that a patch changes and those that it leaves wired by nothing. */
export async function compared(
  before: string,
  after: string,
  project: string,
  applicationId: string,
  files: ChangedPath[],
  container?: string,
) {
  const { judged: changes, ...told } = await blueprintDiff(
    before,
    after,
    project,
    applicationId,
    files,
    container,
    ({ nodes }) => nodes.filter(({ status, unwired }) => status !== "unchanged" || unwired),
  );
  return { ...told, changes };
}
