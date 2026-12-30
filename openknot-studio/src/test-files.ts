const testFolders = ["test", "tests", "__tests__"];
const testName = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** Whether a file is of the tests, by the parts of its path in the workspace: in a folder of tests, or named as a test. */
export const isTestFile = (parts: readonly string[]) =>
  parts.some((part) => testFolders.includes(part)) || testName.test(parts.at(-1) ?? "");
