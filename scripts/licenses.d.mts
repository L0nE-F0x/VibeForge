// The notices scripts/licenses.mjs writes, for vite.config.mts and tests/unit/licenses.test.ts.
export interface Notice {
  name: string;
  version: string;
  license: string;
  text: string;
}
export declare function collectNotices(root: string): Notice[];
export declare function thirdPartyNotices(root: string): string;
