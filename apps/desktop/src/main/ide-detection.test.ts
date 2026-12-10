import { describe, expect, it } from "vitest";
import { detectIdePaths, type IdeDetectionHost } from "./ide-detection";

const host = (platform: NodeJS.Platform, files: string[], env: Record<string, string> = {}): IdeDetectionHost => {
  const separator = platform === "win32" ? "\\" : "/";
  return {
    platform,
    env,
    home: platform === "win32" ? "C:\\Users\\me" : "/home/me",
    exists: (path) => files.includes(path),
    list: (path) => [...new Set(files.filter((file) => file.startsWith(path + separator)).map((file) => file.slice(path.length + 1).split(separator)[0]!))],
  };
};

const windowsEnv = { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", ProgramFiles: "C:\\Program Files" };

describe("detectIdePaths", () => {
  it("finds editors in their usual Windows folders and prefers the newest IntelliJ", () => {
    const code = "C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe";
    const newest = "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.10\\bin\\idea64.exe";
    expect(detectIdePaths(host("win32", [
      code, newest,
      "C:\\Program Files\\JetBrains\\IntelliJ IDEA 2026.2.1\\bin\\idea64.exe",
      "C:\\Program Files\\JetBrains\\PyCharm 2026.2\\bin\\pycharm64.exe",
    ], windowsEnv))).toEqual({ vscode: code, intellij: newest });
  });

  it("finds editors installed elsewhere through PATH", () => {
    expect(detectIdePaths(host("win32", ["D:\\Tools\\Cursor\\Cursor.exe", "D:\\VS\\Code.exe"], {
      ...windowsEnv, Path: "relative;D:\\Tools\\Cursor\\resources\\app\\bin;D:\\VS\\bin",
    }))).toEqual({ cursor: "D:\\Tools\\Cursor\\Cursor.exe", vscode: "D:\\VS\\Code.exe" });
  });

  it("finds app bundles on macOS and commands on Linux", () => {
    expect(detectIdePaths(host("darwin", ["/Applications/Cursor.app", "/home/me/Applications/IntelliJ IDEA CE.app"])))
      .toEqual({ cursor: "/Applications/Cursor.app", intellij: "/home/me/Applications/IntelliJ IDEA CE.app" });
    expect(detectIdePaths(host("linux", ["/usr/bin/code", "/opt/bin/idea"], { PATH: "/opt/bin" })))
      .toEqual({ vscode: "/usr/bin/code", intellij: "/opt/bin/idea" });
  });

  it("finds nothing on a computer without editors", () => {
    expect(detectIdePaths(host("win32", [], windowsEnv))).toEqual({});
  });
});
