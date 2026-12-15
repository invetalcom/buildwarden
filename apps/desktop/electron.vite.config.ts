import { readFileSync } from "node:fs";
import { defineConfig } from "electron-vite";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";
import { katexWoff2OnlyPlugin } from "../../packages/renderer/vite/katex-woff2-only";
import { mermaidLayoutSubsetPlugin } from "../../packages/renderer/vite/mermaid-layout-subset";
import { shikiLanguageSubsetPlugin } from "../../packages/renderer/vite/shiki-language-subset";
import { compressedSkillsCatalogPlugin } from "./vite/compressed-skills-catalog";

const desktopPkgPath = resolve(__dirname, "package.json");
const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf-8")) as {
  version: string;
  releaseDate?: string;
};
const appVersionDate =
  typeof desktopPkg.releaseDate === "string" && desktopPkg.releaseDate.trim()
    ? desktopPkg.releaseDate.trim()
    : new Date().toISOString().slice(0, 10);

// Only package.json "dependencies" are externalized and shipped in node_modules. Everything bundled
// here belongs in "devDependencies" so electron-builder does not package its tree a second time.
const internalPackages = [
  "@buildwarden/shared",
  "@buildwarden/db",
  "@buildwarden/git-service",
  "@buildwarden/agent-runtime",
  "@buildwarden/provider-ai-sdk",
  "@buildwarden/provider-claude-code",
  "@buildwarden/provider-codex-cli",
  "@buildwarden/provider-cursor-agent",
  "@buildwarden/provider-azure-legacy",
  "@buildwarden/provider-acp",
  "@buildwarden/remote-server",
  // Bundle simple-git so its transitive deps (@kwsites/file-exists, etc.) are included in the packaged app
  "simple-git",
  "openai",
  "gpt-tokenizer",
  // Bundled so its optional Bare runtime packages (bare-fs, bare-url, ... with native builds for
  // every platform) are not shipped; under Node, tar-stream maps "fs" to Node's own module.
  "tar-stream",
  "undici",
];

/**
 * The OpenRouter provider loads undici for its safe URL downloads with
 * `createRequire(getCurrentModulePath())("undici")`, which the bundler cannot follow, so undici
 * was shipped as a package next to the copy bundled into main. Point that call at the bundled copy.
 */
const bundledUndiciPlugin = (): Plugin => ({
  name: "buildwarden:bundled-undici",
  transform(code, id) {
    if (!id.replace(/\\/g, "/").includes("/@openrouter/ai-sdk-provider/")) return null;
    const dynamicRequire = /createRequire\(getCurrentModulePath\(\)\)\(\s*"undici"\s*\)/g;
    if (!dynamicRequire.test(code)) return null;
    return {
      code: `import __buildwardenBundledUndici from "undici";\n${code.replace(dynamicRequire, "__buildwardenBundledUndici")}`,
      map: null,
    };
  },
});

/**
 * Main, preload and worker code is minified like the renderer, but keeps function and class names
 * so stack traces in the logs and `constructor.name` checks stay readable.
 */
const nodeMinify = {
  compress: { keepNames: { function: true, class: true } },
  mangle: { keepNames: true },
};

export default defineConfig({
  main: {
    plugins: [bundledUndiciPlugin(), compressedSkillsCatalogPlugin()],
    build: {
      reportCompressedSize: false,
      minify: true,
      externalizeDeps: {
        exclude: internalPackages,
      },
      rolldownOptions: {
        external: ["node-pty"],
        output: { minify: nodeMinify },
        input: {
          "session-usage-worker": resolve(__dirname, "src/main/session-usage-worker.ts"),
          bootstrap: resolve(__dirname, "src/main/bootstrap.ts"),
          // Keep runtime entries at out/main: they resolve workers, preload and
          // renderer assets relative to import.meta.url, not a hashed chunk path.
          index: resolve(__dirname, "src/main/index.ts"),
          worker: resolve(__dirname, "src/main/run-worker-bootstrap.ts"),
          "run-worker-runtime": resolve(__dirname, "src/main/run-worker.ts"),
          "chat-worker": resolve(__dirname, "src/main/chat-worker-bootstrap.ts"),
          "chat-worker-runtime": resolve(__dirname, "src/main/chat-worker.ts"),
          "project-graph-worker": resolve(__dirname, "src/main/project-graph-worker.ts"),
          "git-diff-worker": resolve(__dirname, "src/main/git-diff-worker-bootstrap.ts"),
          "git-diff-worker-runtime": resolve(__dirname, "src/main/git-diff-worker.ts"),
          "context-tokenizer-worker": resolve(__dirname, "src/main/context-tokenizer-worker-bootstrap.ts"),
          "context-tokenizer-worker-runtime": resolve(__dirname, "src/main/context-tokenizer-worker.ts"),
          // Started by ACP agents as a stdio MCP server; it imports only Node built-ins.
          "mcp-stdio-relay": resolve(__dirname, "../../packages/agent-runtime/src/mcp-stdio-relay-main.ts"),
        },
      },
    },
    resolve: {
      alias: {
        "@buildwarden/shared": resolve(__dirname, "../../packages/shared/src"),
        "@buildwarden/db": resolve(__dirname, "../../packages/db/src"),
        "@buildwarden/git-service": resolve(__dirname, "../../packages/git-service/src"),
        "@buildwarden/agent-runtime": resolve(__dirname, "../../packages/agent-runtime/src"),
        "@buildwarden/provider-ai-sdk": resolve(__dirname, "../../packages/provider-ai-sdk/src"),
        "@buildwarden/provider-claude-code": resolve(__dirname, "../../packages/provider-claude-code/src"),
        "@buildwarden/provider-codex-cli": resolve(__dirname, "../../packages/provider-codex-cli/src"),
        "@buildwarden/provider-cursor-agent": resolve(__dirname, "../../packages/provider-cursor-agent/src"),
        "@buildwarden/provider-azure-legacy": resolve(__dirname, "../../packages/provider-azure-legacy/src"),
        "@buildwarden/provider-acp": resolve(__dirname, "../../packages/provider-acp/src"),
        "@buildwarden/remote-server": resolve(__dirname, "../../packages/remote-server/src"),
      },
    },
  },
  preload: {
    build: {
      outDir: "out/preload",
      minify: true,
      externalizeDeps: {
        exclude: internalPackages,
      },
      rolldownOptions: {
        // The window runs its preload sandboxed, and a sandboxed preload must be one CommonJS script
        // that requires nothing but "electron".
        output: { minify: nodeMinify, format: "cjs", entryFileNames: "[name].cjs", codeSplitting: false },
        input: {
          index: resolve(__dirname, "src/preload/index.ts"),
        },
      },
    },
    resolve: {
      alias: {
        "@buildwarden/shared": resolve(__dirname, "../../packages/shared/src"),
      },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    plugins: [shikiLanguageSubsetPlugin(), mermaidLayoutSubsetPlugin(), katexWoff2OnlyPlugin(), react(), tailwindcss()],
    build: {
      reportCompressedSize: false,
      // electron-vite leaves the renderer unminified by default; minified, the startup bundle is
      // less than half the size to read and parse.
      minify: true,
    },
    server: {
      // Pre-transform the renderer module graph while the main process builds,
      // so the first window load does not pay the on-demand transform cost.
      warmup: {
        clientFiles: [resolve(__dirname, "src/renderer/src/main.tsx")],
      },
    },
    define: {
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(desktopPkg.version),
      "import.meta.env.VITE_APP_VERSION_DATE": JSON.stringify(appVersionDate),
    },
    resolve: {
      alias: {
        "@": resolve(__dirname, "src/renderer/src"),
        "@buildwarden/renderer": resolve(__dirname, "../../packages/renderer/src"),
        "@buildwarden/shared": resolve(__dirname, "../../packages/shared/src"),
      },
    },
  },
});
