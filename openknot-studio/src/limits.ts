/** The limits of the process that reads the workspace. */

/** How much memory the process of an analysis may use, in MB. */
export const ANALYSIS_MEMORY_MB = 4096;
/**
 * How long the process of an analysis is kept with nothing to do, in ms: it and its compiler hold the whole workspace in memory, which
 * is given back then. The next request starts a process that reads the workspace again.
 */
export const analysisIdleMs = 150_000;
/** How long what was read of a workspace is kept on disk after it was written, in ms. */
export const keptReadsMs = 30 * 24 * 60 * 60 * 1000;
