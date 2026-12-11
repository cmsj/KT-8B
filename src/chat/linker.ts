import { escapeMarkdown } from "discord.js";
import type { Logger } from "../log.ts";
import type { RepoConfig } from "../config.ts";
import { link } from "../render.ts";

/** "#123", "widgets#123" or "octo/widgets#123" as written; `qualifier` is the part before "#". */
export interface Reference {
  qualifier: string | undefined;
  number: number;
}

/** A reference pinned to one of KT's repositories. */
export interface ResolvedReference {
  repo: RepoConfig;
  number: number;
}

/**
 * Finds "#123"-style references in a chat message, ignoring code, URLs and
 * Discord mentions (channel mentions look like <#123456789>).
 */
export function extractReferences(text: string): Reference[] {
  const prose = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/<[#@][!&]?\d+>/g, " ")
    .replace(/\bhttps?:\/\/\S+/g, " ");

  const found: Reference[] = [];
  for (const match of prose.matchAll(/(?<![\w#&/.-])([\w.-]+(?:\/[\w.-]+)?)?#(\d{1,7})\b/g)) {
    const number = Number(match[2]);
    if (number > 0) found.push({ qualifier: match[1], number });
  }
  return found;
}

/**
 * Works out which repository each reference means. A qualifier can be a repository's full
 * name, its label, or its short name when no other repository shares it. A bare "#123" means
 * `defaultRepo`. References that don't resolve (e.g. "abc#4", or "#4" with no default) are dropped.
 */
export function resolveReferences(
  references: Reference[],
  repos: readonly RepoConfig[],
  defaultRepo: RepoConfig | undefined,
  max: number,
): ResolvedReference[] {
  const aliases = new Map<string, RepoConfig>();
  for (const repo of repos) aliases.set(repo.name.toLowerCase(), repo);
  for (const repo of repos) if (!aliases.has(repo.display.toLowerCase())) aliases.set(repo.display.toLowerCase(), repo);
  for (const repo of repos) {
    const short = repo.name.split("/")[1]!.toLowerCase();
    const shared = repos.filter((other) => other.name.split("/")[1]!.toLowerCase() === short).length > 1;
    if (!shared && !aliases.has(short)) aliases.set(short, repo);
  }

  const resolved: ResolvedReference[] = [];
  for (const { qualifier, number } of references) {
    const repo = qualifier === undefined ? defaultRepo : aliases.get(qualifier.toLowerCase());
    if (!repo || resolved.some((r) => r.repo === repo && r.number === number)) continue;
    resolved.push({ repo, number });
    if (resolved.length === max) break;
  }
  return resolved;
}

/** The repository a bare "#123" means in a channel: the one that claims the channel, or the only one there is. */
export function defaultRepoForChannel(repos: readonly RepoConfig[], channelIds: (string | null)[]): RepoConfig | undefined {
  const claimed = repos.find((repo) => channelIds.some((id) => id !== null && repo.chatChannelIds.includes(id)));
  return claimed ?? (repos.length === 1 ? repos[0] : undefined);
}

export interface IssueInfo {
  number: number;
  title: string;
  url: string;
  isPullRequest: boolean;
  /** e.g. "open", "draft", "merged", "closed", "not planned" */
  status: string;
}

interface ApiIssue {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  state_reason?: string | null;
  draft?: boolean;
  pull_request?: { merged_at: string | null };
}

export function describeIssue(issue: ApiIssue): IssueInfo {
  const isPullRequest = issue.pull_request !== undefined;
  let status: string;
  if (issue.state === "open") status = issue.draft ? "draft" : "open";
  else if (isPullRequest) status = issue.pull_request?.merged_at ? "merged" : "closed";
  else status = issue.state_reason === "not_planned" ? "not planned" : issue.state_reason === "duplicate" ? "duplicate" : "closed";
  return { number: issue.number, title: issue.title, url: issue.html_url, isPullRequest, status };
}

const CACHE_MS = 5 * 60 * 1000;

/** Looks up issues and PRs via the GitHub REST API, with a short cache so a busy channel doesn't hit rate limits. */
export class IssueLookup {
  private readonly cache = new Map<string, { at: number; info: IssueInfo | "missing" }>();

  private readonly token: string | undefined;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;

  constructor(token: string | undefined, log: Logger, fetchImpl: typeof fetch = fetch) {
    this.token = token;
    this.log = log;
    this.fetchImpl = fetchImpl;
  }

  /** Returns the issue, "missing" if GitHub says it doesn't exist, or null if GitHub couldn't be asked. */
  async get(repo: string, number: number): Promise<IssueInfo | "missing" | null> {
    const key = `${repo.toLowerCase()}#${number}`;
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.info;

    try {
      const response = await this.fetchImpl(`https://api.github.com/repos/${repo}/issues/${number}`, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "KT-8B",
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        signal: AbortSignal.timeout(5000),
      });
      // 410: the issue was deleted.
      const info = response.status === 404 || response.status === 410 ? "missing" : response.ok ? describeIssue((await response.json()) as ApiIssue) : null;
      if (info === null) {
        const rateLimited = response.headers.get("x-ratelimit-remaining") === "0";
        const hint = rateLimited ? (this.token ? " (rate limit reached)" : " (rate limit reached; set GITHUB_TOKEN for a higher limit)") : "";
        this.log.warn(`GitHub API returned ${response.status} for ${repo}#${number}${hint}`);
        return null;
      }
      this.cache.set(key, { at: Date.now(), info });
      return info;
    } catch (error) {
      this.log.warn(`GitHub API lookup for ${repo}#${number} failed`, error);
      return null;
    }
  }
}

/** One line per reference; references GitHub says don't exist are dropped. */
export async function linkReferences(references: ResolvedReference[], lookup: IssueLookup): Promise<string[]> {
  const lines = await Promise.all(
    references.map(async ({ repo, number }) => {
      const info = await lookup.get(repo.name, number);
      if (info === "missing") return null;
      const text = `${repo.display}#${number}`;
      // GitHub redirects /issues/N to /pull/N, so this works even when we couldn't find out which it is.
      if (info === null) return link(text, `https://github.com/${repo.name}/issues/${number}`);
      return `${link(text, info.url)} ${escapeMarkdown(info.title)} *(${info.isPullRequest ? "PR" : "issue"}, ${info.status})*`;
    }),
  );
  return lines.filter((line) => line !== null);
}
