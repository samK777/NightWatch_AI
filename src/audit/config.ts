/**
 * Settings for the Auditing & Deliverables stage: the Auditor, SonarQube re-analysis, PR proposals and the
 * Morning Report. Values come from the environment; `loadDotEnv` fills gaps from a local `.env` (template:
 * `.env.example`) without overriding variables that are already set. Empty values count as unset.
 *
 * Missing tokens are not errors: without SONAR_TOKEN live re-analysis is unavailable (`missingForLiveSonar`),
 * and without GITHUB_TOKEN PRs are written locally as proposals (`prMode`). Malformed values are errors.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { resolveAllowedDir, resolveInside } from "../paths.ts";

export class ConfigError extends Error {
  readonly key: string;
  constructor(key: string, message: string) {
    super(`${key}: ${message}`);
    this.name = "ConfigError";
    this.key = key;
  }
}

/** Every variable this stage reads; `.env.example` lists exactly these. */
export const ENV_KEYS = [
  "SONAR_HOST_URL",
  "SONAR_TOKEN",
  "SONAR_ORGANIZATION",
  "SONAR_PROJECT_KEY",
  "SONAR_VERIFY_PROJECT_KEY",
  "SONAR_SCANNER",
  "SONAR_TASK_TIMEOUT_MS",
  "GITHUB_TOKEN",
  "GITHUB_REPO",
  "GITHUB_BASE_BRANCH",
  "GITHUB_API_URL",
  "NIGHTWATCH_REPORTS_DIR",
  "NIGHTWATCH_PROPOSALS_DIR",
] as const;
export type EnvKey = (typeof ENV_KEYS)[number];

export const DEFAULTS = {
  SONAR_HOST_URL: "https://sonarcloud.io",
  SONAR_SCANNER: "sonar-scanner-npm",
  SONAR_TASK_TIMEOUT_MS: 300_000,
  GITHUB_BASE_BRANCH: "main",
  GITHUB_API_URL: "https://api.github.com",
  NIGHTWATCH_REPORTS_DIR: "reports",
  NIGHTWATCH_PROPOSALS_DIR: "proposals",
} as const;

export interface SonarConfig {
  hostUrl: string;
  token: string | null;
  organization: string | null;
  projectKey: string | null;
  /**
   * Scratch project whose main branch receives each fix's re-analysis, for plans that only report main-branch
   * results (SonarQube Cloud Free). Null: fixes are analysed as branches of projectKey.
   */
  verifyProjectKey?: string | null;
  scanner: string;
  taskTimeoutMs: number;
}

export interface GitHubRepo {
  owner: string;
  name: string;
}

export interface GitHubConfig {
  apiUrl: string;
  token: string | null;
  /** The repository being scanned; PRs go here, never to NightWatch_AI itself. */
  repo: GitHubRepo | null;
  baseBranch: string;
}

export interface AuditConfig {
  sonar: SonarConfig;
  github: GitHubConfig;
  reportsDir: string;
  proposalsDir: string;
}

/**
 * Copies variables from a `.env` file into `env` when they are unset or empty there. Returns the keys it set.
 * A missing file is not an error.
 */
export function loadDotEnv(path = ".env", env: NodeJS.ProcessEnv = process.env): string[] {
  // A command-line path: its folder must sit under the working directory or the temp folder.
  const file = resolveInside(resolveAllowedDir(dirname(resolve(path))), basename(path));
  if (!existsSync(file)) return [];
  const parsed = parseEnv(readFileSync(file, "utf8"));
  const applied: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (value === undefined) continue;
    const current = env[key];
    if (current !== undefined && current.trim() !== "") continue;
    env[key] = value;
    applied.push(key);
  }
  return applied;
}

function opt(env: NodeJS.ProcessEnv, key: EnvKey): string | null {
  const v = env[key]?.trim();
  return v ? v : null;
}

function httpUrl(env: NodeJS.ProcessEnv, key: EnvKey, fallback: string): string {
  const v = opt(env, key) ?? fallback;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(key, "must be an http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ConfigError(key, "must be an http(s) URL");
  return v.replace(/\/+$/, "");
}

function positiveInt(env: NodeJS.ProcessEnv, key: EnvKey, fallback: number): number {
  const v = opt(env, key);
  if (v === null) return fallback;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n <= 0) throw new ConfigError(key, "must be a positive integer");
  return n;
}

/** "owner/repo" -> { owner, name }. */
export function parseRepo(value: string): GitHubRepo {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/.exec(value.trim());
  if (!m || m[2] === "." || m[2] === "..") throw new ConfigError("GITHUB_REPO", "must look like owner/repo");
  return { owner: m[1] as string, name: m[2] as string };
}

export function sameSonarProject(projectKey?: string | null, verifyKey?: string | null): boolean {
  return !!verifyKey && verifyKey.trim() === projectKey?.trim();
}

export function loadAuditConfig(env: NodeJS.ProcessEnv = process.env): AuditConfig {
  const repo = opt(env, "GITHUB_REPO");
  const projectKey = opt(env, "SONAR_PROJECT_KEY");
  const verifyProjectKey = opt(env, "SONAR_VERIFY_PROJECT_KEY");
  if (sameSonarProject(projectKey, verifyProjectKey)) {
    throw new ConfigError("SONAR_VERIFY_PROJECT_KEY", "must differ from SONAR_PROJECT_KEY");
  }
  return {
    sonar: {
      hostUrl: httpUrl(env, "SONAR_HOST_URL", DEFAULTS.SONAR_HOST_URL),
      token: opt(env, "SONAR_TOKEN"),
      organization: opt(env, "SONAR_ORGANIZATION"),
      projectKey,
      verifyProjectKey,
      scanner: opt(env, "SONAR_SCANNER") ?? DEFAULTS.SONAR_SCANNER,
      taskTimeoutMs: positiveInt(env, "SONAR_TASK_TIMEOUT_MS", DEFAULTS.SONAR_TASK_TIMEOUT_MS),
    },
    github: {
      apiUrl: httpUrl(env, "GITHUB_API_URL", DEFAULTS.GITHUB_API_URL),
      token: opt(env, "GITHUB_TOKEN"),
      repo: repo === null ? null : parseRepo(repo),
      baseBranch: opt(env, "GITHUB_BASE_BRANCH") ?? DEFAULTS.GITHUB_BASE_BRANCH,
    },
    reportsDir: opt(env, "NIGHTWATCH_REPORTS_DIR") ?? DEFAULTS.NIGHTWATCH_REPORTS_DIR,
    proposalsDir: opt(env, "NIGHTWATCH_PROPOSALS_DIR") ?? DEFAULTS.NIGHTWATCH_PROPOSALS_DIR,
  };
}

export function isSonarCloud(hostUrl: string): boolean {
  const host = new URL(hostUrl).hostname.toLowerCase();
  return host === "sonarcloud.io" || host.endsWith(".sonarcloud.io");
}

/** Variables still needed before live SonarQube re-analysis can run; empty when ready. */
export function missingForLiveSonar(cfg: AuditConfig): EnvKey[] {
  const missing: EnvKey[] = [];
  if (!cfg.sonar.token) missing.push("SONAR_TOKEN");
  if (!cfg.sonar.projectKey) missing.push("SONAR_PROJECT_KEY");
  if (!cfg.sonar.organization && isSonarCloud(cfg.sonar.hostUrl)) missing.push("SONAR_ORGANIZATION");
  return missing;
}

/** draft_pr: open draft PRs on the scanned repo. local_proposal: write each PR to disk for a human to submit. */
export type PrMode = "draft_pr" | "local_proposal";

export function prMode(cfg: AuditConfig): PrMode {
  return cfg.github.token && cfg.github.repo ? "draft_pr" : "local_proposal";
}

/** One line for logs and the report header; never contains a token. */
export function describeConfig(cfg: AuditConfig): string {
  const missing = missingForLiveSonar(cfg);
  const sonar =
    missing.length === 0
      ? `sonar: live (${cfg.sonar.projectKey}${cfg.sonar.verifyProjectKey ? `, fixes verified in ${cfg.sonar.verifyProjectKey}` : ""} on ${cfg.sonar.hostUrl})`
      : `sonar: not configured (missing ${missing.join(", ")})`;
  const repo = cfg.github.repo ? `${cfg.github.repo.owner}/${cfg.github.repo.name}` : null;
  const prs =
    prMode(cfg) === "draft_pr"
      ? `PRs: draft PRs on ${repo} against ${cfg.github.baseBranch}`
      : `PRs: local proposals in ${cfg.proposalsDir} (${cfg.github.token ? "no GITHUB_REPO" : "no GITHUB_TOKEN"})`;
  return `${sonar}; ${prs}`;
}
