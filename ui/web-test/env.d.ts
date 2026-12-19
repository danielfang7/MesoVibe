/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The branch, commit and time CI built the hosted copy from; a local build has none. */
  readonly VITE_WEB_TEST_BUILD?: string;
}
