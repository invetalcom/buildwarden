// Design schemes: the palettes the app ships, and reading, writing and importing a scheme.
// Kept apart from index.ts so the web client's first script can theme the page without the rest
// of the shared barrel.
import {
  DESIGN_BACKGROUND_IMAGE_MAX_BYTES,
  DESIGN_BACKGROUND_IMAGE_MIME_TYPES,
  DESIGN_SCHEME_FILE_MAX_BYTES,
  normalizeDesignCustomization,
  type DesignBackgroundImageMimeType,
  type DesignCustomization,
} from "./design-theme";

/** Base contrast mode retained for native chrome and third-party widgets. */
export const UI_THEME_VALUES = ["dark", "light"] as const;
export type UiTheme = (typeof UI_THEME_VALUES)[number];

export const isUiTheme = (value: unknown): value is UiTheme =>
  typeof value === "string" && (UI_THEME_VALUES as readonly string[]).includes(value);

export const DESIGN_SCHEME_COLOR_KEYS = [
  "background",
  "surface",
  "surfaceElevated",
  "text",
  "textMuted",
  "primary",
  "secondary",
  "userInput",
  "reasoning",
  "border",
  "success",
  "warning",
  "danger",
] as const;

export type DesignSchemeColorKey = (typeof DESIGN_SCHEME_COLOR_KEYS)[number];
export type DesignSchemeColors = Record<DesignSchemeColorKey, string>;

export interface DesignScheme {
  version: 1;
  /** Stable preset id, or `custom` after a user changes an individual color. */
  id: string;
  name: string;
  description: string;
  mode: UiTheme;
  colors: DesignSchemeColors;
  /** Per-element colors, shape, glass, background image, fonts and custom CSS on top of the palette. */
  customization?: DesignCustomization;
}

/** Background image of the active design, as stored by the host. */
export interface DesignBackgroundImage {
  /** Changes whenever the image changes; schemes reference it as `customization.background.image`. */
  token: string;
  mimeType: DesignBackgroundImageMimeType;
  /** Base64 encoded image bytes. */
  data: string;
}

/** The bytes of a background image, without the token one host knows them by. */
export type DesignBackgroundImageData = Pick<DesignBackgroundImage, "mimeType" | "data">;

export interface DesignSchemeExport {
  format: "buildwarden-design-scheme";
  version: 1;
  exportedAt: string;
  scheme: DesignScheme;
  /**
   * The scheme's background image. A scheme only names its image by a token of the host that
   * stored it, so the file carries the bytes and the importing host stores them again.
   */
  backgroundImage?: DesignBackgroundImageData;
}

/** Largest theme file an import accepts when the file carries a background image. */
export const DESIGN_SCHEME_FILE_WITH_IMAGE_MAX_BYTES = DESIGN_SCHEME_FILE_MAX_BYTES + Math.ceil(DESIGN_BACKGROUND_IMAGE_MAX_BYTES / 3) * 4;

const freezeDesignScheme = (scheme: DesignScheme): DesignScheme =>
  Object.freeze({ ...scheme, colors: Object.freeze({ ...scheme.colors }) });

/** Curated palettes. Every screen derives its semantic CSS tokens from one of these objects. */
export const DESIGN_SCHEME_PRESETS: readonly DesignScheme[] = Object.freeze([
  freezeDesignScheme({
    version: 1,
    id: "midnight-blue",
    name: "Midnight Blue",
    description: "Near-black surfaces with an electric blue primary and violet secondary.",
    mode: "dark",
    colors: {
      background: "#07090c", surface: "#0e1116", surfaceElevated: "#161a21", text: "#f1f4f8", textMuted: "#949daa",
      primary: "#55a8ff", secondary: "#9b8cff", userInput: "#4f8edc", reasoning: "#d7a94f",
      border: "#2a313c", success: "#42d392", warning: "#f5c451", danger: "#ff6b7a",
    },
  }),
  freezeDesignScheme({
    version: 1,
    id: "crimson-grove",
    name: "Crimson Grove",
    description: "Deep red surfaces balanced by a vivid green primary.",
    mode: "dark",
    colors: {
      background: "#16090d", surface: "#291117", surfaceElevated: "#3b1921", text: "#fff5f5", textMuted: "#c8a3a9",
      primary: "#55d878", secondary: "#ff5268", userInput: "#4f9fe8", reasoning: "#d98ce8",
      border: "#62303a", success: "#55d878", warning: "#ffc857", danger: "#ff5268",
    },
  }),
  freezeDesignScheme({
    version: 1,
    id: "violet-ember",
    name: "Violet Ember",
    description: "Smoky violet with warm orange highlights.",
    mode: "dark",
    colors: {
      background: "#100b18", surface: "#21172d", surfaceElevated: "#302040", text: "#fbf7ff", textMuted: "#b3a1c2",
      primary: "#b47cff", secondary: "#ff8c42", userInput: "#4aa3df", reasoning: "#e8a45c",
      border: "#503d62", success: "#4bd6a0", warning: "#ffbf69", danger: "#ff6577",
    },
  }),
  freezeDesignScheme({
    version: 1,
    id: "ocean-mint",
    name: "Ocean Mint",
    description: "Dark ocean blue paired with crisp mint.",
    mode: "dark",
    colors: {
      background: "#061216", surface: "#10272c", surfaceElevated: "#173940", text: "#effffd", textMuted: "#94b8b8",
      primary: "#48d7c2", secondary: "#4ea5ff", userInput: "#3d8bd5", reasoning: "#b68be3",
      border: "#2d555b", success: "#56dc92", warning: "#f1c75b", danger: "#ff7185",
    },
  }),
  freezeDesignScheme({
    version: 1,
    id: "arctic-blue",
    name: "Arctic Blue",
    description: "Cool white surfaces with a precise blue primary.",
    mode: "light",
    colors: {
      background: "#dceaf5", surface: "#f7fbff", surfaceElevated: "#ffffff", text: "#142332", textMuted: "#53687c",
      primary: "#086fd6", secondary: "#7556d8", userInput: "#3b7bbf", reasoning: "#8659b8",
      border: "#a8bdcf", success: "#147a49", warning: "#9a650c", danger: "#bd3044",
    },
  }),
  freezeDesignScheme({
    version: 1,
    id: "paper-coral",
    name: "Paper Coral",
    description: "Warm paper, coral accents, and a teal counterpoint.",
    mode: "light",
    colors: {
      background: "#f3e5dc", surface: "#fffaf6", surfaceElevated: "#ffffff", text: "#33231f", textMuted: "#735e57",
      primary: "#d94f5c", secondary: "#087f78", userInput: "#b24f76", reasoning: "#7353a6",
      border: "#d2b8ae", success: "#237b54", warning: "#a26308", danger: "#c33146",
    },
  }),
]);

export const DEFAULT_DESIGN_SCHEME_ID_BY_MODE: Readonly<Record<UiTheme, string>> = Object.freeze({
  dark: "midnight-blue",
  light: "arctic-blue",
});

export const getDesignSchemePreset = (id: string | undefined | null): DesignScheme | undefined =>
  DESIGN_SCHEME_PRESETS.find((scheme) => scheme.id === id);

export const getDefaultDesignScheme = (mode: UiTheme = "dark"): DesignScheme =>
  getDesignSchemePreset(DEFAULT_DESIGN_SCHEME_ID_BY_MODE[mode]) ?? DESIGN_SCHEME_PRESETS[0]!;

export const isDesignSchemeHexColor = (value: unknown): value is string =>
  typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim());

/**
 * Earlier palettes of presets whose colors were revised. A saved scheme stores its colors, so a
 * scheme that still carries one of these untouched palettes is moved to the preset's current one.
 */
const SUPERSEDED_PRESET_COLORS: Readonly<Record<string, readonly DesignSchemeColors[]>> = {
  "midnight-blue": [{
    background: "#090c11", surface: "#171d26", surfaceElevated: "#222b38", text: "#f4f7fb", textMuted: "#9aa8b8",
    primary: "#55a8ff", secondary: "#9b8cff", userInput: "#4f8edc", reasoning: "#d7a94f",
    border: "#3a4656", success: "#42d392", warning: "#f5c451", danger: "#ff6b7a",
  }],
};

const currentPresetColors = (id: string, colors: DesignSchemeColors): DesignSchemeColors => {
  const superseded = SUPERSEDED_PRESET_COLORS[id]?.some((previous) => DESIGN_SCHEME_COLOR_KEYS.every((key) => previous[key] === colors[key]));
  return superseded ? { ...(getDesignSchemePreset(id)?.colors ?? colors) } : colors;
};

const normalizeDesignScheme = (value: unknown): DesignScheme | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Partial<DesignScheme>;
  if (candidate.version !== 1 || !isUiTheme(candidate.mode) || !candidate.colors || typeof candidate.colors !== "object") return null;
  const colors = {} as DesignSchemeColors;
  const candidateColors = candidate.colors as Partial<DesignSchemeColors>;
  for (const key of DESIGN_SCHEME_COLOR_KEYS) {
    const color = candidateColors[key]
      ?? (key === "userInput" ? candidateColors.primary : undefined)
      ?? (key === "reasoning" ? candidateColors.warning : undefined);
    if (!isDesignSchemeHexColor(color)) return null;
    colors[key] = color.trim().toLowerCase();
  }
  const rawName = typeof candidate.name === "string" ? candidate.name.trim() : "";
  const rawId = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (!rawName || !rawId) return null;
  const customization = normalizeDesignCustomization(candidate.customization);
  const presetColors = currentPresetColors(rawId, colors);
  return {
    version: 1,
    id: rawId.slice(0, 80),
    name: rawName.slice(0, 80),
    description: (presetColors !== colors
      ? getDesignSchemePreset(rawId)?.description ?? ""
      : typeof candidate.description === "string" ? candidate.description.trim() : "Custom BuildWarden design").slice(0, 240),
    mode: candidate.mode,
    colors: presetColors,
    ...(customization ? { customization } : {}),
  };
};

/** Solid color of the title bar strip, shared by the renderer and the native window controls so they never differ. */
export const designTitlebarColor = (scheme: DesignScheme): string =>
  scheme.customization?.elements?.titlebar?.background?.slice(0, 7)
  ?? scheme.customization?.elements?.window?.background?.slice(0, 7)
  ?? scheme.colors.background;

/** Validate an arbitrary value as a scheme, for imports and agent tools. */
export const normalizeDesignSchemeValue = (value: unknown): DesignScheme | null => normalizeDesignScheme(value);

export const parseDesignSchemeJson = (raw: string | undefined | null): DesignScheme | null => {
  if (!raw?.trim()) return null;
  try {
    return normalizeDesignScheme(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
};

export const serializeDesignScheme = (scheme: DesignScheme): string => {
  const normalized = normalizeDesignScheme(scheme);
  if (!normalized) throw new Error("The design scheme contains invalid or incomplete colors.");
  return JSON.stringify(normalized);
};

export const createCustomDesignScheme = (
  base: DesignScheme,
  colors: Partial<DesignSchemeColors>,
  options: { name?: string; mode?: UiTheme } = {},
): DesignScheme => {
  const next = normalizeDesignScheme({
    ...base,
    version: 1,
    id: "custom",
    name: options.name?.trim() || (base.id === "custom" ? base.name : `${base.name} Custom`),
    description: "Custom BuildWarden design scheme.",
    mode: options.mode ?? base.mode,
    colors: { ...base.colors, ...colors },
  });
  if (!next) throw new Error("Use six-digit hexadecimal colors such as #55a8ff.");
  return next;
};

export const exportDesignScheme = (scheme: DesignScheme, exportedAt = new Date().toISOString(), backgroundImage?: DesignBackgroundImageData | null): string => {
  const normalized = normalizeDesignScheme(scheme);
  if (!normalized) throw new Error("The design scheme contains invalid or incomplete colors.");
  const file: DesignSchemeExport = { format: "buildwarden-design-scheme", version: 1, exportedAt, scheme: normalized };
  // Only a scheme that has a background image carries one, and it goes last so the settings stay readable at the top.
  if (backgroundImage && normalized.customization?.background?.image) file.backgroundImage = { mimeType: backgroundImage.mimeType, data: backgroundImage.data };
  return JSON.stringify(file, null, 2);
};

/** The scheme with its background image named by `token`, or without a background image when `token` is null. */
export const withDesignBackgroundImage = (scheme: DesignScheme, token: string | null): DesignScheme => {
  const background = { ...scheme.customization?.background };
  if (token) background.image = token;
  else delete background.image;
  return normalizeDesignScheme({ ...scheme, customization: { ...scheme.customization, background } }) ?? scheme;
};

/** Read a theme file: its scheme, and the background image when the file carries one. */
export const importDesignSchemeExport = (raw: string): { scheme: DesignScheme; backgroundImage: DesignBackgroundImageData | null } => {
  const { scheme, backgroundImage: image } = readDesignSchemeFile(raw);
  if (image === undefined || image === null) return { scheme, backgroundImage: null };
  const candidate = image as { mimeType?: unknown; data?: unknown };
  const mimeType = DESIGN_BACKGROUND_IMAGE_MIME_TYPES.find((entry) => entry === candidate.mimeType);
  const data = candidate.data;
  if (!mimeType || typeof data !== "string" || !data || data.length > Math.ceil(DESIGN_BACKGROUND_IMAGE_MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new Error("The background image in this file is not a valid PNG, JPEG, WebP or GIF of up to 8 MB.");
  }
  return { scheme, backgroundImage: { mimeType, data } };
};

/** The scheme of a theme file. A background image the file may carry is left out; see `importDesignSchemeExport`. */
export const importDesignScheme = (raw: string): DesignScheme => readDesignSchemeFile(raw).scheme;

function readDesignSchemeFile(raw: string): { scheme: DesignScheme; backgroundImage: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("This file is not valid JSON.");
  }
  const candidate = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "scheme" in parsed
    ? (parsed as { format?: unknown; scheme?: unknown; backgroundImage?: unknown })
    : null;
  if (!candidate || candidate.format !== "buildwarden-design-scheme") {
    throw new Error("This is not a BuildWarden design-scheme export.");
  }
  const scheme = normalizeDesignScheme(candidate.scheme);
  if (!scheme) throw new Error("The design scheme is incomplete or contains invalid colors.");
  return { scheme: { ...scheme, id: "custom", description: "Imported BuildWarden design scheme." }, backgroundImage: candidate.backgroundImage };
}

/** Legacy key used by native chrome: only bright mode is “not dark”. */
export const uiThemeToLegacyDarkMode = (theme: UiTheme): "true" | "false" => (theme === "light" ? "false" : "true");

export const cycleUiTheme = (current: UiTheme): UiTheme => (current === "dark" ? "light" : "dark");
