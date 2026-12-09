import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ProblemCase, ProblemCaseBundle } from "./types";

export const DEFAULT_PROBLEM_CASE_MAX_DEPTH = 8;
export const DEFAULT_PROBLEM_CASE_MAX_FILES = 2_000;
export const DEFAULT_PROBLEM_CASE_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_PROBLEM_CASE_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

export type ProblemCaseLoadLimits = {
  maxDepth?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
};

export class ProblemCaseSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProblemCaseSourceError";
  }
}

export function loadLocalProblemCaseBundle(sourcePath: string, limits: ProblemCaseLoadLimits = {}): ProblemCaseBundle {
  const maxDepth = limits.maxDepth ?? DEFAULT_PROBLEM_CASE_MAX_DEPTH;
  const maxFiles = limits.maxFiles ?? DEFAULT_PROBLEM_CASE_MAX_FILES;
  const maxFileBytes = limits.maxFileBytes ?? DEFAULT_PROBLEM_CASE_MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_PROBLEM_CASE_MAX_TOTAL_BYTES;

  const rootStat = lstatSync(sourcePath);
  if (rootStat.isSymbolicLink()) {
    throw new ProblemCaseSourceError("Symbolic links are not permitted as the problem cases root.");
  }
  if (!rootStat.isDirectory()) {
    throw new ProblemCaseSourceError("Problem cases source path must be a directory.");
  }

  const rootReal = realpathSync(sourcePath);
  const rootWithSep = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`;
  const files = listCaseJsonFiles(rootReal, rootWithSep, {
    maxDepth,
    maxFiles,
    maxFileBytes,
    maxTotalBytes,
  });
  const rawCases = files.map((file) => {
    const candidate = join(rootReal, file);
    const resolvedFile = realpathSync(candidate);
    if (!(resolvedFile === rootReal || resolvedFile.startsWith(rootWithSep))) {
      throw new ProblemCaseSourceError(`Problem case file escaped source root: ${file}`);
    }
    return readFileSync(resolvedFile, "utf8");
  });

  return {
    files,
    sourceHash: createHash("sha256")
      .update(files.map((file, index) => `${file}\n${rawCases[index]}`).join("\n"))
      .digest("hex"),
    cases: rawCases.flatMap((raw) => {
      const parsed = JSON.parse(raw) as ProblemCase | ProblemCase[];
      return Array.isArray(parsed) ? parsed : [parsed];
    }),
  };
}

function listCaseJsonFiles(rootReal: string, rootWithSep: string, limits: Required<ProblemCaseLoadLimits>) {
  const files: string[] = [];
  let totalBytes = 0;

  const visit = (dir: string, depth: number) => {
    for (const name of readdirSync(dir).sort()) {
      const fullPath = join(dir, name);
      const entryStat = lstatSync(fullPath);
      const rel = relative(rootReal, fullPath);

      if (entryStat.isSymbolicLink()) {
        throw new ProblemCaseSourceError(`Symbolic links are not permitted in problem cases directory: ${rel}`);
      }

      if (entryStat.isDirectory()) {
        if (depth >= limits.maxDepth) {
          throw new ProblemCaseSourceError(
            `Problem cases directory exceeds maximum recursion depth (${limits.maxDepth}).`,
          );
        }
        visit(fullPath, depth + 1);
      } else if (entryStat.isFile() && name.endsWith(".json")) {
        if (files.length >= limits.maxFiles) {
          throw new ProblemCaseSourceError(`Problem cases directory exceeds maximum file count (${limits.maxFiles}).`);
        }
        if (entryStat.size > limits.maxFileBytes) {
          throw new ProblemCaseSourceError(
            `Problem case file exceeds maximum size (${limits.maxFileBytes} bytes): ${rel}`,
          );
        }
        totalBytes += entryStat.size;
        if (totalBytes > limits.maxTotalBytes) {
          throw new ProblemCaseSourceError(
            `Problem cases directory exceeds maximum total size (${limits.maxTotalBytes} bytes).`,
          );
        }
        const resolved = realpathSync(fullPath);
        if (!(resolved === rootReal || resolved.startsWith(rootWithSep))) {
          throw new ProblemCaseSourceError(`Problem case file escaped source root: ${rel}`);
        }
        files.push(rel);
      }
    }
  };

  visit(rootReal, 0);
  return files.sort();
}
