import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyReportToDesktop, desktopCandidates } from "../src/desktop.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "nw-desktop-"));
  dirs.push(d);
  return d;
}

test("Windows: the registry value wins, so a Desktop moved to OneDrive is found", () => {
  const home = "C:\\Users\\a";
  const env = { USERPROFILE: home, OneDrive: "C:\\Users\\a\\OneDrive" };
  const readRegistry = () => "\r\nHKEY_CURRENT_USER\\Software\r\n    Desktop    REG_EXPAND_SZ    %UserProfile%\\OneDrive - My Org\\Desktop\r\n\r\n";
  assert.deepEqual(desktopCandidates({ platform: "win32", home, env, readRegistry }), [
    "C:\\Users\\a\\OneDrive - My Org\\Desktop",
    "C:\\Users\\a\\OneDrive\\Desktop",
    "C:\\Users\\a\\Desktop",
  ]);
  const broken = () => {
    throw new Error("no reg.exe");
  };
  assert.deepEqual(desktopCandidates({ platform: "win32", home, env: {}, readRegistry: broken }), ["C:\\Users\\a\\Desktop"]);
});

test("macOS and Linux: ~/Desktop, or the folder Linux is configured to use", () => {
  const home = tmp();
  const fallback = join(home, "Desktop");
  assert.deepEqual(desktopCandidates({ platform: "darwin", home, env: {} }), [fallback]);
  assert.deepEqual(desktopCandidates({ platform: "linux", home, env: {} }), [fallback]);
  mkdirSync(join(home, ".config"));
  const config = join(home, ".config", "user-dirs.dirs");
  writeFileSync(config, '# comment\nXDG_DESKTOP_DIR="$HOME/Schreibtisch"\n');
  assert.deepEqual(desktopCandidates({ platform: "linux", home, env: {} }), [`${home}/Schreibtisch`, fallback]);
  writeFileSync(config, 'XDG_DESKTOP_DIR="$HOME/"\n');
  assert.deepEqual(desktopCandidates({ platform: "linux", home, env: {} }), [fallback]);
});

test("the copy replaces this run's earlier one, and a missing Desktop never throws", () => {
  const home = tmp();
  const report = join(home, "r.md");
  const o = { platform: "darwin" as const, home, env: {} };
  writeFileSync(report, "one");
  assert.deepEqual(copyReportToDesktop(report, "r1", o), { skipped: "no Desktop folder on this machine" });
  const desktop = join(home, "Desktop");
  mkdirSync(desktop);
  copyReportToDesktop(report, "r1", o);
  writeFileSync(report, "two");
  const path = join(desktop, "NightWatch Report r1.md");
  assert.deepEqual(copyReportToDesktop(report, "r1", o), { path });
  assert.equal(readFileSync(path, "utf8"), "two");
  copyReportToDesktop(report, "../../x", o);
  assert.deepEqual(readdirSync(desktop).sort(), ["NightWatch Report ..-..-x.md", "NightWatch Report r1.md"]);
  assert.ok("skipped" in copyReportToDesktop(join(home, "missing.md"), "r1", o));
  assert.deepEqual(copyReportToDesktop(report, "r1", { ...o, env: { NIGHTWATCH_DESKTOP_DIR: "OFF" } }), { skipped: "turned off" });
  const other = tmp();
  assert.deepEqual(copyReportToDesktop(report, "r1", { ...o, env: { NIGHTWATCH_DESKTOP_DIR: other } }), { path: join(other, "NightWatch Report r1.md") });
});
