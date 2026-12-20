/**
 * Start-up check of the SonarCloud token, before any finding is worked on. A token that is valid but belongs to
 * an account outside SONAR_ORGANIZATION passes every local check, yet each re-analysis is then refused ("Not
 * authorized or organization not found"), the audit is `blocked` and every finding of the night goes to
 * needs_human (terminal). Two read-only calls catch that up front:
 *   GET api/authentication/validate                 -> { valid }
 *   GET api/organizations/search?member=true&ps=500 -> the organizations the token's account belongs to
 * Network or server errors do not stop the run (they are returned as a note); only a definite answer does.
 * The token goes in the Authorization header only and is scrubbed from every message.
 */
import type { AuditConfig } from "./config.ts";
import { isSonarCloud } from "./config.ts";
import type { FetchLike } from "./http.ts";
import { requestJson } from "./http.ts";

export interface SonarAccessCheck {
  /** Set when the token definitely cannot analyse in the configured organization. */
  problem: string | null;
  /** Set when the check itself could not finish (network, server); the run may go on. */
  note: string | null;
}

const PREFLIGHT_TIMEOUT_MS = 15_000;

export async function checkSonarAccess(sonar: AuditConfig["sonar"], fetchFn: FetchLike = fetch): Promise<SonarAccessCheck> {
  const { token, organization, hostUrl } = sonar;
  if (!token || !organization || !isSonarCloud(hostUrl)) return { problem: null, note: null };
  const scrub = (s: string): string => s.split(token).join("[REDACTED]");
  try {
    const v = (await requestJson<{ valid?: unknown }>(fetchFn, hostUrl, "api/authentication/validate", { token, timeoutMs: PREFLIGHT_TIMEOUT_MS })) ?? {};
    if (v.valid !== true) return { problem: `SONAR_TOKEN is not valid on ${hostUrl}`, note: null };
    const r =
      (await requestJson<{ organizations?: Array<{ key?: unknown }> }>(fetchFn, hostUrl, "api/organizations/search", {
        token,
        query: { member: true, ps: 500 },
        timeoutMs: PREFLIGHT_TIMEOUT_MS,
      })) ?? {};
    const keys = (r.organizations ?? []).map((o) => o.key).filter((k): k is string => typeof k === "string");
    if (keys.includes(organization)) return { problem: null, note: null };
    return {
      problem: `SONAR_TOKEN's account is not a member of SonarCloud organization "${organization}" (member of: ${keys.join(", ") || "none"}); every re-analysis would be refused`,
      note: null,
    };
  } catch (e) {
    return { problem: null, note: scrub(`SonarCloud token check could not finish: ${e instanceof Error ? e.message : String(e)}`) };
  }
}
