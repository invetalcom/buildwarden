import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSystemdUnit,
  findInstalledUnits,
  serviceDataDir,
  systemdUnitName,
  unitConflict,
  unitDataDir,
  type ReadUnit,
} from "./systemd-unit";

const HOME = resolve("/home/me");
const DEFAULT_DIR = resolve(HOME, ".config/BuildWarden");
const CTX = { home: HOME, defaultDataDir: DEFAULT_DIR };
const unitFor = (dataDir: string | null): string =>
  buildSystemdUnit({ command: ["/opt/bw", ...(dataDir === null ? [] : [`--user-data-dir=${dataDir}`]), "serve"], environment: {} });
const units = (entries: Record<string, string>): ReadUnit => (name) => entries[name] ?? null;

describe("systemd units per data directory", () => {
  const work = resolve("/srv/Work Data");
  const other = resolve("/srv/other");

  it("keeps the plain name for the default data directory and a stable own name for others", () => {
    expect(systemdUnitName(null)).toBe("buildwarden.service");
    expect(systemdUnitName(work)).toMatch(/^buildwarden-work-data-[0-9a-f]{8}\.service$/);
    expect(systemdUnitName(work)).toBe(systemdUnitName(work));
    expect(systemdUnitName(work)).not.toBe(systemdUnitName(other));
  });

  it("reads the data directory back from a unit, including escaped and relative ones", () => {
    expect(unitDataDir(unitFor(null), CTX)).toBeNull();
    expect(unitDataDir(unitFor(resolve("/srv/50%/$x")), CTX)).toBe(resolve("/srv/50%/$x"));
    // Older units kept the switch as typed; systemd starts the service in the home directory.
    expect(unitDataDir(unitFor("data/b"), CTX)).toBe(resolve(HOME, "data/b"));
  });

  it("finds a directory's own unit, or the shared unit an older install used for it", () => {
    expect(findInstalledUnits(work, units({ [systemdUnitName(work)]: unitFor(work) }), CTX)).toEqual([systemdUnitName(work)]);
    expect(findInstalledUnits(work, units({ "buildwarden.service": unitFor(work) }), CTX)).toEqual(["buildwarden.service"]);
    expect(findInstalledUnits(work, units({ "buildwarden.service": unitFor(other) }), CTX)).toEqual([]);
    expect(findInstalledUnits(null, units({ "buildwarden.service": unitFor(work) }), CTX)).toEqual([]);
    expect(findInstalledUnits(null, units({ "buildwarden.service": unitFor(null) }), CTX)).toEqual(["buildwarden.service"]);
    // A move that stopped after writing the own unit leaves both; install and uninstall must see the shared one too.
    expect(findInstalledUnits(work, units({ [systemdUnitName(work)]: unitFor(work), "buildwarden.service": unitFor(work) }), CTX))
      .toEqual([systemdUnitName(work), "buildwarden.service"]);
  });

  it("treats a switch that names the default data directory like no switch", () => {
    expect(serviceDataDir(DEFAULT_DIR, CTX)).toBeNull();
    expect(serviceDataDir(work, CTX)).toBe(work);
    expect(findInstalledUnits(serviceDataDir(DEFAULT_DIR, CTX), units({ "buildwarden.service": unitFor(null) }), CTX))
      .toEqual(["buildwarden.service"]);
    expect(unitDataDir(unitFor(DEFAULT_DIR), CTX)).toBeNull();
    // Electron ignores an empty switch; the last one counts, also over an earlier directory.
    expect(unitDataDir(unitFor(""), CTX)).toBeNull();
    expect(unitDataDir(buildSystemdUnit({ command: ["/opt/bw", `--user-data-dir=${work}`, "--user-data-dir=", "serve"], environment: {} }), CTX))
      .toBeNull();
    expect(unitConflict(null, units({ "buildwarden.service": unitFor(DEFAULT_DIR) }), CTX)).toBeNull();
  });

  it("refuses to take over the default unit while it runs another data directory", () => {
    expect(unitConflict(null, units({}), CTX)).toBeNull();
    expect(unitConflict(null, units({ "buildwarden.service": unitFor(null) }), CTX)).toBeNull();
    expect(unitConflict(null, units({ "buildwarden.service": unitFor(work) }), CTX))
      .toBe(`buildwarden.service runs the host of ${work}. Give that one a service of its own first: buildwarden '--user-data-dir=${work}' service install`);
    // The suggested command stays one argument for the shell, also with quotes in the path.
    const quoted = resolve("/srv/it's");
    expect(unitConflict(null, units({ "buildwarden.service": unitFor(quoted) }), CTX))
      .toContain(`buildwarden '--user-data-dir=${quoted.replace("'", "'\\''")}' service install`);
    // Its own unit never belongs to another directory, so installing it just replaces the old shared one.
    expect(unitConflict(work, units({ "buildwarden.service": unitFor(other) }), CTX)).toBeNull();
  });
});

describe("buildSystemdUnit", () => {
  it("quotes the command and escapes what systemd would expand", () => {
    const unit = buildSystemdUnit({
      command: ["/opt/Build Warden/buildwarden", "--user-data-dir=/srv/50%/$HOME", "serve"],
      environment: { PATH: "/usr/bin:/home/user/.local/bin", BUILDWARDEN_SECRET_KEY_FILE: "/srv/50% key" },
    });
    expect(unit).toContain('ExecStart="/opt/Build Warden/buildwarden" "--user-data-dir=/srv/50%%/$$HOME" "serve"\n');
    expect(unit).toContain('Environment="PATH=/usr/bin:/home/user/.local/bin"\n');
    expect(unit).toContain('Environment="BUILDWARDEN_SECRET_KEY_FILE=/srv/50%% key"\n');
    expect(unit).toContain("Environment=BUILDWARDEN_SUPERVISED=1\n");
    expect(unit).toContain("RestartForceExitStatus=75\n");
  });

  it("rejects line breaks, which would start another directive", () => {
    expect(() => buildSystemdUnit({ command: ["/opt/x"], environment: { PATH: "/bin\nExecStartPre=/bin/false" } })).toThrow("line breaks");
  });
});
