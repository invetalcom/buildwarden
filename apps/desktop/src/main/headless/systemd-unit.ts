import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DATA_DIR_SWITCH } from "./launch";

/** The host exits with this status when it wants the service manager to start it again. */
export const RESTART_EXIT_CODE = 75;
/** Set by the generated unit, so the host leaves restarts to systemd instead of relaunching itself. */
export const SUPERVISED_ENV = "BUILDWARDEN_SUPERVISED";
/** The unit of the default data directory. Before units had names of their own, every data directory used it. */
export const DEFAULT_SYSTEMD_UNIT_NAME = "buildwarden.service";

/**
 * Each data directory runs its own host, so each one gets its own unit. `dataDir` is null for the
 * default data directory, which keeps the plain name.
 */
export const systemdUnitName = (dataDir: string | null): string => {
  if (dataDir === null) return DEFAULT_SYSTEMD_UNIT_NAME;
  const slug = basename(dataDir).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  const hash = createHash("sha256").update(dataDir).digest("hex").slice(0, 8);
  return `buildwarden-${slug ? `${slug}-` : ""}${hash}.service`;
};

export const systemdUserUnitPath = (unitName: string, env: NodeJS.ProcessEnv = process.env): string =>
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", unitName);

const unquoteUnitValue = (value: string): string => value.replace(/\$\$/g, "$").replace(/%%/g, "%").replace(/\\(.)/g, "$1");

export interface UnitContext {
  /** Older units kept the switch as it was typed; systemd starts user services here, so relative paths point into it. */
  home?: string;
  /** A switch that names the default data directory means the same host as no switch. */
  defaultDataDir?: string;
}

/** The data directory a launch or unit names, null for the default one, so both spellings of it are one identity. */
export const serviceDataDir = (dataDir: string | null, context: UnitContext = {}): string | null =>
  dataDir === null || dataDir === context.defaultDataDir ? null : dataDir;

/** The data directory of a unit's host, null for the default one. */
export const unitDataDir = (unit: string, context: UnitContext = {}): string | null => {
  const execStart = unit.split(/\r?\n/).find((line) => line.startsWith("ExecStart="));
  let dataDir: string | null = null;
  // Chromium takes the last switch.
  for (const match of execStart?.matchAll(/"((?:[^"\\]|\\.)*)"/g) ?? []) {
    const argument = unquoteUnitValue(match[1]);
    if (!argument.startsWith(DATA_DIR_SWITCH)) continue;
    const value = argument.slice(DATA_DIR_SWITCH.length);
    // Electron ignores an empty switch, which older units could store as typed.
    dataDir = value ? resolve(context.home ?? homedir(), value) : null;
  }
  return serviceDataDir(dataDir, context);
};

/** Reads a unit file by name, null when it does not exist. */
export type ReadUnit = (unitName: string) => string | null;

/**
 * The installed units that run the host of a data directory (null for the default one): its own, and the shared
 * one of older installs. Both exist when a move to the own unit stopped halfway.
 */
export const findInstalledUnits = (dataDir: string | null, readUnit: ReadUnit, context: UnitContext = {}): string[] => {
  const candidates = [systemdUnitName(dataDir), ...(dataDir === null ? [] : [DEFAULT_SYSTEMD_UNIT_NAME])];
  return candidates.filter((name) => {
    const unit = readUnit(name);
    return unit !== null && unitDataDir(unit, context) === dataDir;
  });
};

/** One argument for a POSIX shell, so a suggested command can be pasted as it is. */
const shellQuote = (value: string): string => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;

/** Why installing the unit of a data directory would take over another directory's service, or null. */
export const unitConflict = (dataDir: string | null, readUnit: ReadUnit, context: UnitContext = {}): string | null => {
  const name = systemdUnitName(dataDir);
  const unit = readUnit(name);
  if (unit === null) return null;
  const owner = unitDataDir(unit, context);
  if (owner === dataDir) return null;
  return owner === null
    ? `${name} already runs the host of the default data directory.`
    : `${name} runs the host of ${owner}. Give that one a service of its own first: buildwarden ${shellQuote(`${DATA_DIR_SWITCH}${owner}`)} service install`;
};

const assertSingleLine = (value: string): string => {
  if (/[\r\n]/.test(value)) throw new Error("Paths in a systemd unit cannot contain line breaks.");
  return value;
};

const quoteUnitValue = (value: string): string =>
  `"${assertSingleLine(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

/** ExecStart additionally expands `$`. */
const quoteExecArgument = (value: string): string => quoteUnitValue(value).replace(/\$/g, () => "$$");

export const buildSystemdUnit = (options: { command: readonly string[]; environment: Readonly<Record<string, string>> }): string => `[Unit]
Description=BuildWarden headless host
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart=${options.command.map(quoteExecArgument).join(" ")}
${Object.entries(options.environment).map(([name, value]) => `Environment=${quoteUnitValue(`${name}=${value}`)}`).join("\n")}
Environment=${SUPERVISED_ENV}=1
Restart=on-failure
SuccessExitStatus=${String(RESTART_EXIT_CODE)}
RestartForceExitStatus=${String(RESTART_EXIT_CODE)}
RestartSec=10
KillMode=mixed
TimeoutStopSec=45

[Install]
WantedBy=default.target
`;
