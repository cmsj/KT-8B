import type { Config, RepoConfig } from "./config.ts";
import type { Repository } from "./github/payloads.ts";

/** The repository an event is about: its configuration plus what GitHub says about it. */
export interface Repo {
  /** GitHub's ID for the repository. Stays the same when it's renamed or transferred, so KT's state is keyed by it. */
  id: number;
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
  ownerAvatarUrl: string | undefined;
  /** How the repository is named in Discord, e.g. "widgets" in "widgets#12". */
  display: string;
  updatesChannelId: string;
}

export function findRepoConfig(config: Config, fullName: string | undefined): RepoConfig | undefined {
  if (!fullName) return undefined;
  return config.github.repos.find((repo) => repo.name.toLowerCase() === fullName.toLowerCase());
}

export function toRepo(config: Config, repoConfig: RepoConfig, repository: Repository): Repo {
  return {
    id: repository.id,
    fullName: repository.full_name,
    htmlUrl: repository.html_url,
    defaultBranch: repository.default_branch,
    ownerAvatarUrl: repository.owner?.avatar_url,
    display: repoConfig.display,
    // parseConfig guarantees one of these is set.
    updatesChannelId: repoConfig.updatesChannelId ?? config.discord.updatesChannelId!,
  };
}
