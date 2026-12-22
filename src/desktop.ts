/**
 * Copies the Morning Report to the user's Desktop on Windows, macOS and Linux.
 *
 * NIGHTWATCH_DESKTOP_DIR overrides the folder; "off" disables the copy. A machine without a Desktop folder
 * (a server, a container) just gets no copy: the original in the reports folder is the record.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, win32 } from "node:path";

export interface DesktopLookup {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  /** Reads the Desktop value of the Windows "User Shell Folders" registry key. */
  readRegistry?: () => string;
}

const SHELL_FOLDERS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";

function queryRegistry(): string {
  const reg = win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  return execFileSync(reg, ["query", SHELL_FOLDERS, "/v", "Desktop"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function attempt(read: () => string): string {
  try {
    return read();
  } catch {
    return "";
  }
}

/** Where the Desktop may be, most specific first. OneDrive and Linux settings can move or rename it. */
export function desktopCandidates(o: DesktopLookup = {}): string[] {
  const env = o.env ?? process.env;
  const home = o.home ?? homedir();
  const platform = o.platform ?? process.platform;
  if (platform === "win32") {
    const value = /\sREG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(attempt(o.readRegistry ?? queryRegistry))?.[1];
    const vars = new Map(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v]));
    const moved = value?.replace(/%([^%]+)%/g, (all, name: string) => vars.get(name.toUpperCase()) ?? all);
    const oneDrive = vars.get("ONEDRIVE");
    return [...(moved ? [moved] : []), ...(oneDrive ? [win32.join(oneDrive, "Desktop")] : []), win32.join(home, "Desktop")];
  }
  if (platform === "darwin") return [join(home, "Desktop")];
  const config = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const dirs = attempt(() => readFileSync(join(config, "user-dirs.dirs"), "utf8"));
  const named = /^\s*XDG_DESKTOP_DIR="([^"]+)"/m.exec(dirs)?.[1]?.replace(/^\$HOME(?=\/|$)/, () => home);
  // xdg-user-dirs points a disabled folder at the home folder itself.
  const usable = named && named.replace(/\/+$/, "") !== home ? [named] : [];
  return [...usable, join(home, "Desktop")];
}

export type DesktopCopy = { path: string } | { skipped: string };

/** Copies the report as "NightWatch Report <run id>.md" or ".pdf", replacing this run's earlier copy. Never throws. */
export function copyReportToDesktop(reportPath: string, runId: string, o: DesktopLookup = {}): DesktopCopy {
  try {
    const override = (o.env ?? process.env).NIGHTWATCH_DESKTOP_DIR?.trim();
    if (override?.toLowerCase() === "off") return { skipped: "turned off" };
    const dir = (override ? [override] : desktopCandidates(o)).find(isDirectory);
    if (!dir) return { skipped: override ? `${override} is not a folder` : "no Desktop folder on this machine" };
    const path = join(dir, `NightWatch Report ${runId.replace(/[^A-Za-z0-9._-]+/g, "-")}.${reportPath.endsWith(".pdf") ? "pdf" : "md"}`);
    copyFileSync(reportPath, path);
    return { path };
  } catch (err) {
    return { skipped: err instanceof Error ? err.message : String(err) };
  }
}
