/**
 * Check authentication only. Public project reads and organization membership cannot establish scan rights.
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
    return { problem: null, note: "Credentials validated; project analysis permission is not verified until the scan succeeds." };
  } catch (e) {
    return { problem: null, note: scrub(`SonarCloud token check could not finish: ${e instanceof Error ? e.message : String(e)}`) };
  }
}
