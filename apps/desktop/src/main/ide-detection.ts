import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { type IdePathConfig, SUPPORTED_IDE_KINDS, type SupportedIdeKind } from "@buildwarden/shared";

export interface IdeDetectionHost {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
  exists(path: string): boolean;
  /** Names inside a folder; empty when it cannot be read. */
  list(path: string): string[];
}

const defaultHost = (): IdeDetectionHost => ({
  platform: process.platform,
  env: process.env,
  home: homedir(),
  exists: existsSync,
  list: (path) => {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
});

/** Folder names such as "IntelliJ IDEA 2026.2.1", the newest version first. */
const newestFirst = (names: string[]): string[] =>
  [...names].sort((left, right) => right.localeCompare(left, "en", { numeric: true }));

const isIntelliJ = (name: string): boolean => name.startsWith("IntelliJ IDEA");

type Candidates = Record<SupportedIdeKind, string[]>;

const windowsCandidates = ({ env, home, list }: IdeDetectionHost): Candidates => {
  const { join } = win32;
  const localAppData = env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const userPrograms = join(localAppData, "Programs");
  const programFolders = [...new Set([env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]])].filter((path): path is string => Boolean(path));
  // The installers add "<editor>/bin" (or "<editor>/resources/app/bin") to PATH, which also finds custom locations.
  const onPath = (executable: string): string[] => (env.PATH ?? env.Path ?? "").split(";").map((entry) => entry.trim()).filter((entry) => win32.isAbsolute(entry))
    .flatMap((entry) => [join(entry, executable), join(entry, "..", executable), join(entry, "..", "..", "..", executable)]);
  const toolbox = join(localAppData, "JetBrains", "Toolbox", "apps");
  return {
    vscode: [userPrograms, ...programFolders].map((folder) => join(folder, "Microsoft VS Code", "Code.exe")).concat(onPath("Code.exe")),
    cursor: [userPrograms, ...programFolders].map((folder) => join(folder, "cursor", "Cursor.exe")).concat(onPath("Cursor.exe")),
    intellij: [
      ...[...programFolders.map((folder) => join(folder, "JetBrains")), userPrograms].flatMap((folder) =>
        newestFirst(list(folder).filter(isIntelliJ)).map((name) => join(folder, name, "bin", "idea64.exe"))),
      ...["IDEA-U", "IDEA-C"].flatMap((app) => list(join(toolbox, app)).flatMap((channel) =>
        newestFirst(list(join(toolbox, app, channel))).map((version) => join(toolbox, app, channel, version, "bin", "idea64.exe")))),
      ...onPath("idea64.exe"),
    ],
  };
};

const macCandidates = ({ home, list }: IdeDetectionHost): Candidates => {
  const { join } = posix;
  const folders = ["/Applications", join(home, "Applications")];
  return {
    vscode: folders.map((folder) => join(folder, "Visual Studio Code.app")),
    cursor: folders.map((folder) => join(folder, "Cursor.app")),
    intellij: folders.flatMap((folder) => newestFirst(list(folder).filter((name) => isIntelliJ(name) && name.endsWith(".app"))).map((name) => join(folder, name))),
  };
};

const linuxCandidates = ({ env, home }: IdeDetectionHost): Candidates => {
  const { join } = posix;
  const folders = [
    ...(env.PATH ?? "").split(":").filter((entry) => posix.isAbsolute(entry)),
    "/usr/local/bin", "/usr/bin", "/snap/bin", join(home, ".local", "bin"), join(home, ".local", "share", "JetBrains", "Toolbox", "scripts"),
  ];
  const named = (...names: string[]): string[] => names.flatMap((name) => folders.map((folder) => join(folder, name)));
  return {
    vscode: named("code"),
    cursor: named("cursor"),
    intellij: named("idea", "intellij-idea-ultimate", "intellij-idea-community"),
  };
};

const candidatesFor = (host: IdeDetectionHost): Candidates => {
  if (host.platform === "win32") return windowsCandidates(host);
  return host.platform === "darwin" ? macCandidates(host) : linuxCandidates(host);
};

/** The editors installed in their usual places on this computer. */
export const detectIdePaths = (host: IdeDetectionHost = defaultHost()): IdePathConfig => {
  const candidates = candidatesFor(host);
  const found: IdePathConfig = {};
  for (const kind of SUPPORTED_IDE_KINDS) {
    const path = candidates[kind].find((candidate) => host.exists(candidate));
    if (path) found[kind] = path;
  }
  return found;
};
