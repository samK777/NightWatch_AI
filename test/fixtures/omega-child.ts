// Child process for the coordinator's crash test. It runs runOmega with stand-ins, and the Fixer for
// `killKey` kills this process with SIGKILL in the middle of the fix step. Everything before that
// (earlier findings, this finding's validation) is already saved to disk.
//
// Usage: node omega-child.ts '<json>' with {stateDir, runsDir, repoDir, runId, killKey, findings: string[]}.
import { loadAuditConfig } from "../../src/audit/config.ts";
import { runOmega } from "../../src/omega.ts";
import { finding, standIns } from "./omega-standins.ts";

const args = JSON.parse(process.argv[2] as string) as {
  stateDir: string;
  runsDir: string;
  repoDir: string;
  runId: string;
  killKey: string;
  findings: string[];
};
const s = standIns({ fix: (key) => (key === args.killKey ? "kill" : "ok") });
await runOmega(args.findings.map(finding), {
  stateDir: args.stateDir,
  runsDir: args.runsDir,
  runId: args.runId,
  env: {},
  remediation: { deps: s.remediation },
  audit: { repoDir: args.repoDir, config: loadAuditConfig({ SONAR_TOKEN: "sqa_child_token_1", SONAR_ORGANIZATION: "o", SONAR_PROJECT_KEY: "p" }), deps: s.audit },
});
