import { isFolderStamp, isScriptSource } from "./analysis-inputs.ts";
import type { Stamp } from "./analysis-inputs.ts";
import { statSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/**
 * Which packages of a workspace a read of one of them depends on, so that a change is read again only where it can be seen. The
 * package is the unit: a file that changes, appears or is gone is a change of its package, whatever the file is, and a package is
 * changed by the packages that it leads to. One package leads to another when its manifest depends on the other, when a file of it
 * that can lead to a target names a path in the other, or the other itself, whether or not a file is there yet, and when the
 * configuration of the compiler that its files have lists files of the other or is the configuration of files of the other too, as
 * its files are then read in a program that has them. A script that can lead to no target (a test, a declaration, what is built) is
 * not read, as the analysis reads none: it is taken to reach another package only as a dependency of its manifest. No file is read
 * here.
 */
export function packageReach({
  root,
  packageOf,
  leads,
  configured,
  dependencies,
  closure,
  packages,
}: {
  /** The folder of the workspace, by its real path. */
  root: string;
  /** The package that a path of the workspace is of. */
  packageOf(path: string): string;
  /** Where the specifiers of each file of the index lead (see `targetIndex`). */
  leads: ReadonlyMap<string, ReadonlySet<string>>;
  /** The configuration of each file of the index: its file, and the files that it lists. */
  configured: ReadonlyMap<string, { path: string; listed: ReadonlySet<string> }>;
  /** The packages of the workspace that the manifest of each one depends on. */
  dependencies: ReadonlyMap<string, ReadonlySet<string>>;
  /** A package and the packages of the workspace that its manifest depends on, to any depth. */
  closure(directory: string): ReadonlySet<string>;
  /** The packages of the workspace that have a manifest or a file. */
  packages: ReadonlySet<string>;
}) {
  /** Whether a path is of the workspace itself: in its folder, and of no package that is installed there. */
  const inside = (path: string) =>
    (path === root || path.startsWith(root + sep)) && !path.split(sep).includes("node_modules");
  const isFolder = (path: string) => !!statSync(path, { throwIfNoEntry: false })?.isDirectory();
  /** The package of what is at a path: a folder is of the package that its files are of, which is itself when it has a manifest. */
  const packageAt = (path: string) => packageOf(isFolder(path) ? join(path, "index") : path);
  /** The packages that each one leads to, and those that lead to each. */
  const down = new Map<string, Set<string>>();
  const up = new Map<string, Set<string>>();
  const link = (from: string, to: string) => {
    if (from !== to) {
      (down.get(from) ?? down.set(from, new Set()).get(from)!).add(to);
      (up.get(to) ?? up.set(to, new Set()).get(to)!).add(from);
    }
  };
  for (const [from, needed] of dependencies) {
    for (const to of needed) {
      link(from, to);
    }
  }
  for (const [script, paths] of leads) {
    const from = packageOf(script);
    for (const path of paths) {
      if (inside(path)) {
        link(from, packageAt(path));
      }
    }
  }
  /** The packages that each configuration is the configuration of files of, and those that it lists files of. */
  const programs = new Map<string, { users: Set<string>; listed: Set<string> }>();
  for (const [file, { path, listed }] of configured) {
    let program = programs.get(path);
    if (!program) {
      program = { users: new Set(), listed: new Set([...listed].filter(inside).map(packageOf)) };
      programs.set(path, program);
    }
    program.users.add(packageOf(file));
  }
  for (const { users, listed } of programs.values()) {
    for (const from of users) {
      for (const to of [...users, ...listed]) {
        link(from, to);
      }
    }
  }
  const follow = (start: Iterable<string>, edges: ReadonlyMap<string, ReadonlySet<string>>) => {
    const found = new Set(start);
    for (const next of found) {
      for (const linked of edges.get(next) ?? []) {
        found.add(linked);
      }
    }
    return found;
  };
  const described = new Map<string, Set<string>>();
  return {
    /** These packages and every package that they can be changed by. */
    held: (start: Iterable<string>) => follow(start, down),
    /** These packages and every package that a change of them can change. */
    holders: (start: Iterable<string>) => follow(start, up),
    /**
     * The packages that a target is described from, by the package that declares it: the packages that depend on its own by their
     * manifests with everything that those depend on, as its graph declares what they declare, and what all of them can be changed by.
     */
    of(directory: string): ReadonlySet<string> {
      let found = described.get(directory);
      if (!found) {
        const consumers = [...packages].filter((consumer) => closure(consumer).has(directory));
        found = follow(
          [directory, ...consumers].flatMap((consumer) => [...closure(consumer)]),
          down,
        );
        described.set(directory, found);
      }
      return found;
    },
    /**
     * The packages that paths which are not what they were are of, or nothing when what they change cannot be told: a path outside
     * the workspace or installed in it, and a file that is no script (a manifest, a configuration, what a package manager wrote).
     * A folder is where something appeared or is gone, which is a change of its package and of every package that has files with a
     * configuration above it, as a configuration lists what is below it.
     */
    touched(changed: Iterable<Readonly<Stamp>>): Set<string> | undefined {
      const found = new Set<string>();
      for (const [path, stamp] of changed) {
        if (!inside(path)) {
          return undefined;
        }
        if (isFolderStamp(stamp) || isFolder(path)) {
          found.add(packageOf(join(path, "index")));
          for (const [config, { users }] of programs) {
            const above = dirname(config);
            if (path === above || path.startsWith(above + sep)) {
              for (const user of users) {
                found.add(user);
              }
            }
          }
        } else if (isScriptSource(path)) {
          found.add(packageOf(path));
        } else {
          return undefined;
        }
      }
      return found;
    },
  };
}

/** What `packageReach` tells of a workspace. */
export type PackageReach = ReturnType<typeof packageReach>;
