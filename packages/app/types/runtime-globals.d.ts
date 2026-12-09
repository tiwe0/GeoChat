/**
 * Minimal cross-runtime (WinterCG) global declarations shared by browsers, Bun,
 * and Node.js. Keeping `"DOM"` out of `packages/app/tsconfig.json` ensures
 * browser-only globals (`window`, `document`, `HTMLElement`, `localStorage`)
 * fail typechecking if accidentally introduced into `@geochat-ai/app`.
 */
export {};

declare global {
  interface URLSearchParams {
    set(name: string, value: string): void;
  }

  interface URL {
    readonly host: string;
    readonly protocol: string;
    pathname: string;
    readonly searchParams: URLSearchParams;
    toString(): string;
  }

  var URL: {
    new (url: string | URL, base?: string | URL): URL;
  };

  interface TextEncoder {
    encode(input?: string): Uint8Array;
  }

  var TextEncoder: {
    new (): TextEncoder;
  };

  function structuredClone<T>(value: T): T;

  const crypto: {
    randomUUID(): string;
  };

  const console: {
    debug(...data: unknown[]): void;
    error(...data: unknown[]): void;
    info(...data: unknown[]): void;
    warn(...data: unknown[]): void;
  };
}
