import { resolve } from "node:path";

export const defaultProblemCasesRelativeRoot = "data/problem-cases";

export type ProblemCasesEnv = {
  GEOCHAT_PROBLEM_CASES_DIR?: string;
};

export class InvalidProblemCasesSourcePathError extends Error {
  constructor(message = "The sourcePath query parameter is not permitted.") {
    super(message);
    this.name = "InvalidProblemCasesSourcePathError";
  }
}

export function defaultProblemCasesRoot(resourceRoot: string) {
  return resolve(resourceRoot, defaultProblemCasesRelativeRoot);
}

export function problemCasesRootFromUrl(
  url: URL,
  options: {
    defaultRoot: string;
    env?: ProblemCasesEnv;
  },
) {
  if (url.searchParams.has("sourcePath")) {
    throw new InvalidProblemCasesSourcePathError();
  }
  return options.env?.GEOCHAT_PROBLEM_CASES_DIR?.trim() || options.defaultRoot;
}
