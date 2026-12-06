/**
 * Mermaid registers the ELK layouts (elkjs, about 1.5 MB) next to dagre. BuildWarden renders with
 * `layout: "dagre"`, and a diagram that asks for ELK in its front matter falls back to dagre once ELK
 * is not registered: Mermaid's own tiny build ships that way. This leaves the registration out, so
 * the ELK chunk is never emitted.
 */
const MERMAID_CORE_CHUNK = /[\\/]mermaid[\\/]dist[\\/]chunks[\\/]mermaid\.core[\\/][^\\/]+\.mjs$/;
const ELK_REGISTRATION = /\.\.\.elkLayoutLoaders\(\)/g;

/** Removes the ELK layout loaders from Mermaid's layout registry; returns null when `code` has none. */
export const removeMermaidElkLayouts = (code: string): string | null => {
  let found = 0;
  const restricted = code.replace(ELK_REGISTRATION, () => {
    found += 1;
    return "";
  });
  return found === 0 ? null : restricted;
};

export const mermaidLayoutSubsetPlugin = () => {
  let loadedMermaid = false;
  let removed = false;
  return {
    name: "buildwarden:mermaid-layout-subset",
    apply: "build" as const,
    enforce: "pre" as const,
    buildStart() {
      loadedMermaid = false;
      removed = false;
    },
    transform(code: string, id: string) {
      if (!MERMAID_CORE_CHUNK.test(id)) return null;
      loadedMermaid = true;
      const restricted = removeMermaidElkLayouts(code);
      if (restricted === null) return null;
      removed = true;
      return { code: restricted, map: null };
    },
    buildEnd(error?: Error) {
      // A Mermaid upgrade changed the layout registry: fail instead of silently shipping ELK again.
      if (!error && loadedMermaid && !removed) throw new Error("Could not remove Mermaid's ELK layouts: the layout registry changed.");
    },
  };
};
