import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config.ts";
import { routeEvent } from "../src/router.ts";
import { Store } from "../src/store.ts";
import {
  REPO,
  REPO_ID,
  UPDATES_CHANNEL,
  issueEvent,
  makeConfig,
  makeContext,
  otherRepository,
  prEvent,
  repository,
  reviewEvent,
  runEvent,
} from "./helpers.ts";

const GEARS = otherRepository("octo/gears", 4002);
const GEARS_CHANNEL = "100000000000000002";
const inRepo = <T extends object>(event: T, repo: typeof repository) => ({ ...event, repository: repo });

describe("several repositories", () => {
  const config = () => makeConfig({ github: { repos: [REPO, "octo/gears"] } });

  it("names the repository in titles, threads and footers", async () => {
    const ctx = makeContext(config());
    await routeEvent(ctx, "issues", issueEvent("opened", 7));
    await routeEvent(ctx, "pull_request", inRepo(prEvent("opened", 7), GEARS));

    const [issue, pr] = ctx.discord.posts();
    assert.equal(issue?.message.embeds?.[0]?.title, "widgets#7 Issue 7");
    assert.equal(pr?.message.embeds?.[0]?.title, "gears#7 PR 7");
    assert.equal(pr?.message.embeds?.[0]?.footer?.text, "New pull request · octo/gears");
    assert.equal(ctx.store.getPost(GEARS.id, "pr", 7)?.state.title, "gears#7 PR 7", "the follow-up thread is named after this");
  });

  it("keeps the same number in different repositories apart", async () => {
    const ctx = makeContext(config());
    await routeEvent(ctx, "issues", issueEvent("opened", 7));
    await routeEvent(ctx, "issues", inRepo(issueEvent("opened", 7), GEARS));
    assert.equal(ctx.discord.posts().length, 2, "the second #7 is not mistaken for a redelivery");
    const [widgets, gears] = ctx.discord.posts().map((p) => p.messageId);

    await routeEvent(ctx, "issues", inRepo(issueEvent("closed", 7), GEARS));
    assert.deepEqual(ctx.discord.reactionsOn(widgets!), []);
    assert.deepEqual(ctx.discord.reactionsOn(gears!), ["✅"]);
  });

  it("keeps reviews and CI runs apart, even for a commit both repositories share", async () => {
    const ctx = makeContext(config());
    await routeEvent(ctx, "pull_request", prEvent("opened", 1, { sha: "shared" }));
    await routeEvent(ctx, "pull_request", inRepo(prEvent("opened", 1, { sha: "shared" }), GEARS));
    const [widgets, gears] = ctx.discord.posts().map((p) => p.messageId);

    await routeEvent(ctx, "pull_request_review", inRepo(reviewEvent("submitted", 1, "carol", "approved"), GEARS));
    await routeEvent(ctx, "workflow_run", runEvent({ id: 10, sha: "shared", status: "completed", conclusion: "failure" }));
    assert.deepEqual(ctx.discord.reactionsOn(widgets!), ["🔴"]);
    assert.deepEqual(ctx.discord.reactionsOn(gears!), ["👍"]);
  });

  it("posts in a repository's own updates channel", async () => {
    const ctx = makeContext(makeConfig({ github: { repos: [REPO, { name: "octo/gears", updatesChannelId: GEARS_CHANNEL }] } }));
    await routeEvent(ctx, "issues", inRepo(issueEvent("opened", 1), GEARS));
    assert.equal(ctx.discord.sent[0]?.channelId, GEARS_CHANNEL);
  });

  it("uses labels, and full names when short names clash", async () => {
    const ctx = makeContext(makeConfig({ github: { repos: [{ name: REPO, label: "W" }, "octo/gears", "other/gears"] } }));
    await routeEvent(ctx, "issues", issueEvent("opened", 1));
    await routeEvent(ctx, "issues", inRepo(issueEvent("opened", 2), GEARS));
    assert.deepEqual(
      ctx.discord.posts().map((p) => p.message.embeds?.[0]?.title),
      ["W#1 Issue 1", "octo/gears#2 Issue 2"],
    );
  });

  it("follows a renamed repository once its config entry is updated", async () => {
    const store = new Store(":memory:");
    const before = makeContext(makeConfig(), store);
    await routeEvent(before, "issues", issueEvent("opened", 7));

    const renamed = otherRepository("octo/sprockets", REPO_ID);
    const after = makeContext(makeConfig({ github: { repo: "octo/sprockets" } }), store);
    await routeEvent(after, "issues", inRepo(issueEvent("closed", 7), renamed));
    assert.deepEqual(after.discord.reactions.get(before.discord.posts()[0]!.messageId), ["✅"]);
  });
});

describe("repository config", () => {
  const env = { DISCORD_TOKEN: "t", GITHUB_WEBHOOK_SECRET: "s" };
  const parse = (github: unknown, discord: unknown = { updatesChannelId: UPDATES_CHANNEL }) => parseConfig({ github, discord }, env);

  it("accepts a single repo as shorthand for a list", () => {
    assert.deepEqual(parse({ repo: "a/b" }).github.repos, [
      { name: "a/b", label: undefined, updatesChannelId: undefined, chatChannelIds: [], display: "b" },
    ]);
  });

  it("rejects ambiguous or incomplete repository lists", () => {
    assert.throws(() => parse({ repo: "a/b", repos: ["a/c"] }), /either "repo" or "repos"/);
    assert.throws(() => parse({}), /either "repo" or "repos"/);
    assert.throws(() => parse({ repos: [] }), /at least one repository/);
    assert.throws(() => parse({ repos: ["a/b", "A/B"] }), /repository "A\/B" is used twice/);
    assert.throws(() => parse({ repos: [{ name: "a/b", label: "x" }, "a/x"] }), /label "x" is used twice/);
    assert.throws(
      () => parse({ repos: [{ name: "a/b", chatChannelIds: [GEARS_CHANNEL] }, { name: "a/c", chatChannelIds: [GEARS_CHANNEL] }] }),
      /chat channel .* is used twice/,
    );
    assert.throws(() => parse({ repos: ["a/b", { name: "a/c", updatesChannelId: GEARS_CHANNEL }] }, {}), /no updates channel for a\/b:/);
    assert.equal(parse({ repos: [{ name: "a/c", updatesChannelId: GEARS_CHANNEL }] }, {}).github.repos.length, 1);
  });
});

describe("upgrading a single-repository database", () => {
  function legacyDatabase(): string {
    const path = join(mkdtempSync(join(tmpdir(), "kt-db-")), "kt.db");
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE posts (kind TEXT NOT NULL, key TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT,
        head_sha TEXT, reactions TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, PRIMARY KEY (kind, key));
      CREATE INDEX posts_head_sha ON posts (head_sha) WHERE head_sha IS NOT NULL;
      CREATE TABLE runs (id INTEGER PRIMARY KEY, workflow_id INTEGER NOT NULL, workflow_name TEXT NOT NULL, run_number INTEGER NOT NULL,
        run_attempt INTEGER NOT NULL, head_sha TEXT NOT NULL, head_branch TEXT, event TEXT NOT NULL, status TEXT NOT NULL, conclusion TEXT,
        html_url TEXT NOT NULL, on_repo_branch INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX runs_head_sha ON runs (head_sha);
      CREATE TABLE reviews (pr_number INTEGER NOT NULL, reviewer TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (pr_number, reviewer));
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
      INSERT INTO posts (kind, key, channel_id, message_id, head_sha, state, created_at)
        VALUES ('pr', '7', '${UPDATES_CHANNEL}', 'old-message', 'sha7', '{"title":"#7 PR 7"}', 1);
      INSERT INTO reviews VALUES (7, 'carol', 'changes_requested');
      INSERT INTO runs VALUES (10, 1, 'Build', 10, 1, 'sha7', 'feature', 'pull_request', 'in_progress', NULL, 'https://x', 0, ${Date.now()});
    `);
    db.close();
    return path;
  }

  it("lets the original repository claim its posts, reviews and runs on its first event", async () => {
    const path = legacyDatabase();
    const ctx = makeContext(makeConfig({ github: { repos: ["octo/gears", REPO] } }), new Store(path, REPO));
    assert.equal(ctx.store.pendingLegacyRepo(), REPO);

    // An event from another repository must not take them.
    await routeEvent(ctx, "pull_request_review", inRepo(reviewEvent("submitted", 7, "dave", "approved"), GEARS));
    assert.deepEqual(ctx.discord.reactions.get("old-message"), undefined);
    assert.equal(ctx.store.pendingLegacyRepo(), REPO);

    await routeEvent(ctx, "pull_request_review", reviewEvent("submitted", 7, "dave", "approved"));
    assert.equal(ctx.store.pendingLegacyRepo(), null);
    assert.deepEqual(ctx.discord.reactions.get("old-message"), ["🛠️"], "carol's earlier review still counts");

    await routeEvent(ctx, "workflow_run", runEvent({ id: 11, sha: "sha7", status: "completed", conclusion: "success", workflowId: 2 }));
    assert.deepEqual(ctx.discord.reactions.get("old-message"), ["🛠️", "🟡"], "the old in-progress run still counts");
    ctx.store.close();

    // Reopening the upgraded database doesn't migrate again.
    const reopened = new Store(path, "someone/else");
    assert.equal(reopened.pendingLegacyRepo(), null);
    assert.equal(reopened.getPost(REPO_ID, "pr", 7)?.messageId, "old-message");
    reopened.close();
  });
});
