import { readFileSync, statSync } from "node:fs";
import { z } from "zod";

const snowflake = z.string().regex(/^\d{15,22}$/, "must be a Discord ID (snowflake)");

const emojiSchema = z.object({
  ciPending: z.string().default("🟡"),
  ciFailure: z.string().default("🔴"),
  ciSuccess: z.string().default("🟢"),
  reviewApproved: z.string().default("👍"),
  reviewChangesRequested: z.string().default("🛠️"),
  issueCompleted: z.string().default("✅"),
  issueNotPlanned: z.string().default("🚫"),
  prMerged: z.string().default("🔀"),
  prClosed: z.string().default("🗑️"),
  alertResolved: z.string().default("✅"),
  alertDismissed: z.string().default("🚫"),
});

const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'must look like "owner/name"');

const repoSchema = z.object({
  /** The repository, as "owner/name". */
  name: repoName,
  /** What KT calls the repository in Discord, e.g. "KT" in "KT#12". Defaults to the repository's name without the owner. */
  label: z.string().regex(/^[\w.-]+$/, "may only contain letters, digits, '_', '.' and '-'").optional(),
  /** Where this repository's updates are posted. Defaults to `discord.updatesChannelId`. */
  updatesChannelId: snowflake.optional(),
  /** Chat channels (and their threads) where a bare "#123" means this repository. KT also responds in these. */
  chatChannelIds: z.array(snowflake).default([]),
});

export interface RepoConfig {
  name: string;
  label: string | undefined;
  updatesChannelId: string | undefined;
  chatChannelIds: string[];
  /** How the repository is named in Discord: its label, its short name, or its full name if the short name is ambiguous. */
  display: string;
}

const githubSchema = z
  .object({
    /** The repository KT reports on, as "owner/name". Shorthand for a `repos` list with one entry. */
    repo: repoName.optional(),
    /** The repositories KT reports on, as "owner/name" or objects. Events for any other repository are ignored. */
    repos: z.array(z.union([repoName, repoSchema])).optional(),
  })
  .transform((github, ctx) => {
    if ((github.repo === undefined) === (github.repos === undefined)) {
      ctx.addIssue({ code: "custom", message: 'set either "repo" or "repos", not both' });
      return z.NEVER;
    }
    const entries = (github.repos ?? [github.repo!]).map((entry) =>
      typeof entry === "string" ? { name: entry, label: undefined, updatesChannelId: undefined, chatChannelIds: [] } : entry,
    );
    if (entries.length === 0) {
      ctx.addIssue({ code: "custom", path: ["repos"], message: "must list at least one repository" });
      return z.NEVER;
    }

    const shortName = (name: string) => name.split("/")[1]!.toLowerCase();
    const repos: RepoConfig[] = entries.map((entry) => {
      const shortIsUnique = entries.filter((other) => shortName(other.name) === shortName(entry.name)).length === 1;
      return {
        name: entry.name,
        label: entry.label,
        updatesChannelId: entry.updatesChannelId,
        chatChannelIds: entry.chatChannelIds,
        display: entry.label ?? (shortIsUnique ? entry.name.split("/")[1]! : entry.name),
      };
    });

    const seen = (values: string[], what: string) => {
      const lower = values.map((v) => v.toLowerCase());
      for (const [i, value] of lower.entries()) {
        if (lower.indexOf(value) !== i) ctx.addIssue({ code: "custom", path: ["repos"], message: `${what} "${values[i]}" is used twice` });
      }
    };
    seen(repos.map((r) => r.name), "repository");
    seen(repos.map((r) => r.display), "label");
    seen(repos.flatMap((r) => r.chatChannelIds), "chat channel");
    return { repos };
  });

const fileSchema = z.object({
  github: githubSchema,
  server: z
    .object({
      port: z.number().int().positive().default(8080),
      path: z.string().startsWith("/").default("/webhook"),
    })
    .prefault({}),
  databasePath: z.string().default("data/kt.db"),
  discord: z.object({
    /** Where repository updates are posted, unless a repository sets its own `updatesChannelId`. */
    updatesChannelId: snowflake.optional(),
    /**
     * Channels (and their threads) where KT responds to humans, e.g. expanding "#123". A bare "#123" here
     * means the only repository, or nothing if there are several; "name#123" always works.
     */
    chatChannelIds: z.array(snowflake).default([]),
  }),
  issues: z
    .object({
      /** An issue opened with (or later given) any of these labels pings `pingRoleId`. */
      pingLabels: z.array(z.string()).default([]),
      pingRoleId: snowflake.optional(),
      ignoreAuthors: z.array(z.string()).default([]),
    })
    .prefault({}),
  pullRequests: z
    .object({
      ignoreAuthors: z.array(z.string()).default([]),
    })
    .prefault({}),
  releases: z
    .object({
      /** Where releases are posted. Defaults to `discord.updatesChannelId`. */
      channelId: snowflake.optional(),
      pingRoleId: snowflake.optional(),
      pingOnPrerelease: z.boolean().default(false),
    })
    .prefault({}),
  security: z
    .object({
      pingRoleId: snowflake.optional(),
      /** Alerts below this severity aren't posted. */
      minimumSeverity: z.enum(["low", "medium", "high", "critical"]).default("low"),
      dependabotAlerts: z.boolean().default(true),
      repositoryAdvisories: z.boolean().default(true),
      codeScanningAlerts: z.boolean().default(true),
      secretScanningAlerts: z.boolean().default(true),
    })
    .prefault({}),
  ci: z
    .object({
      /** Workflow names that never affect reactions or default-branch failure posts. */
      ignoreWorkflows: z.array(z.string()).default([]),
      /** Post a message when a workflow fails on the default branch. */
      reportDefaultBranchFailures: z.boolean().default(true),
    })
    .prefault({}),
  threads: z
    .object({
      /** Record follow-ups (closed, merged, reviews, CI failures) in a thread on the original message. */
      enabled: z.boolean().default(true),
      autoArchiveMinutes: z.union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)]).default(1440),
    })
    .prefault({}),
  linker: z
    .object({
      maxLinksPerMessage: z.number().int().positive().default(5),
    })
    .prefault({}),
  emoji: emojiSchema.prefault({}),
});

export type Emoji = z.infer<typeof emojiSchema>;

export type Config = z.infer<typeof fileSchema> & {
  secrets: {
    discordToken: string;
    webhookSecret: string;
    /** Optional; used to look up issue titles for the "#123" linker. */
    githubToken: string | undefined;
  };
};

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv): Config {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }

  const withoutChannel = parsed.data.github.repos.filter((repo) => !repo.updatesChannelId && !parsed.data.discord.updatesChannelId);
  if (withoutChannel.length > 0) {
    throw new Error(
      `Invalid configuration:\n✖ no updates channel for ${withoutChannel.map((r) => r.name).join(", ")}: ` +
        `set discord.updatesChannelId, or updatesChannelId on each repository`,
    );
  }

  const missing = ["DISCORD_TOKEN", "GITHUB_WEBHOOK_SECRET"].filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  return {
    ...parsed.data,
    secrets: {
      discordToken: env.DISCORD_TOKEN!,
      webhookSecret: env.GITHUB_WEBHOOK_SECRET!,
      githubToken: env.GITHUB_TOKEN || undefined,
    },
  };
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Config {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new Error(`No config file at ${path}. Copy config.example.json there, or point KT_CONFIG at your config file.`);
  }
  if (stats.isDirectory()) {
    throw new Error(
      `${path} is a directory, not a config file. Docker creates an empty directory when a bind-mounted file ` +
        `doesn't exist on the host. Remove that directory on the host, create the config file there, and restart.`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseConfig(raw, env);
}
