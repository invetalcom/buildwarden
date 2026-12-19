/// <reference types="vite/client" />

import type { ElectronPreloadApi } from "@buildwarden/shared";

declare global {
  interface Window {
    buildwarden: ElectronPreloadApi;
  }
}

export {};
