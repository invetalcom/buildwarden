import React from "react";
import ReactDOM from "react-dom/client";
import {
  App,
  applyDesignSchemeToDocument,
  BuildWardenClientProvider,
  createElectronBuildWardenClient,
  LazyPanelErrorBoundary,
  readCachedBrowserDesignScheme,
  setActiveBuildWardenClient,
} from "@buildwarden/renderer";
import "@buildwarden/renderer/styles.css";

applyDesignSchemeToDocument(readCachedBrowserDesignScheme(), false);

const buildwardenClient = createElectronBuildWardenClient(window.buildwarden);
setActiveBuildWardenClient(buildwardenClient);

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <LazyPanelErrorBoundary label="application">
      <BuildWardenClientProvider client={buildwardenClient}>
        <App />
      </BuildWardenClientProvider>
    </LazyPanelErrorBoundary>
  </React.StrictMode>,
);
