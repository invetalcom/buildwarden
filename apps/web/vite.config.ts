import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { katexWoff2OnlyPlugin } from "../../packages/renderer/vite/katex-woff2-only.ts";
import { mermaidLayoutSubsetPlugin } from "../../packages/renderer/vite/mermaid-layout-subset.ts";
import { shikiLanguageSubsetPlugin } from "../../packages/renderer/vite/shiki-language-subset.ts";

const desktopPackage = JSON.parse(readFileSync(resolve(import.meta.dirname, "../desktop/package.json"), "utf8")) as {
  version: string;
  releaseDate?: string;
};

export default defineConfig(({ mode }) => {
  const webMode = mode === "embedded" ? "embedded" : "hosted";
  return {
    base: "/",
    plugins: [shikiLanguageSubsetPlugin(), mermaidLayoutSubsetPlugin(), katexWoff2OnlyPlugin(), react(), tailwindcss()],
    build: {
      outDir: webMode === "embedded" ? resolve(import.meta.dirname, "../desktop/out/web") : resolve(import.meta.dirname, "dist"),
      emptyOutDir: true,
      reportCompressedSize: false,
    },
    define: {
      "import.meta.env.VITE_APP_VERSION": JSON.stringify(desktopPackage.version),
      "import.meta.env.VITE_APP_VERSION_DATE": JSON.stringify(desktopPackage.releaseDate ?? ""),
      "import.meta.env.VITE_WEB_MODE": JSON.stringify(webMode),
    },
  };
});
