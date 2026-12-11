import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IssueLookup, defaultRepoForChannel, extractReferences, linkReferences, resolveReferences } from "../src/chat/linker.ts";
import { silentLogger } from "../src/log.ts";
import { makeConfig } from "./helpers.ts";

const CHAT_A = "500000000000000001";
const CHAT_B = "500000000000000002";

function reposOf(repos: unknown[]) {
  return makeConfig({ github: { repos } }).github.repos;
}

describe("extractReferences", () => {
  it("finds bare and qualified references in prose", () => {
    assert.deepEqual(extractReferences("see #12 and #345, also (#6)"), [
      { qualifier: undefined, number: 12 },
      { qualifier: undefined, number: 345 },
      { qualifier: undefined, number: 6 },
    ]);
    assert.deepEqual(extractReferences("widgets#1, octo/gears#2 and my.repo-x#3"), [
      { qualifier: "widgets", number: 1 },
      { qualifier: "octo/gears", number: 2 },
      { qualifier: "my.repo-x", number: 3 },
    ]);
  });

  it("ignores code, links, mentions and things that aren't references", () => {
    assert.deepEqual(
      extractReferences("`#1` ```\n#2\n``` https://example.com/#3 <#123456789012345678> &#38; ##5 #0 #9999999999 / #6"),
      [{ qualifier: undefined, number: 6 }],
    );
  });
});

describe("resolveReferences", () => {
  const repos = reposOf(["octo/widgets", { name: "octo/gears", label: "G" }, "alice/tools", "bob/tools"]);
  const [widgets, gears, aliceTools, bobTools] = repos;

  it("uses the default repository for bare references, and names, labels or unique short names otherwise", () => {
    const refs = extractReferences("#1 widgets#2 G#3 gears#4 octo/gears#5 alice/tools#6 tools#7 nope#8 Widgets#2 #1");
    assert.deepEqual(resolveReferences(refs, repos, widgets, 10), [
      { repo: widgets, number: 1 },
      { repo: widgets, number: 2 },
      { repo: gears, number: 3 },
      { repo: gears, number: 4 },
      { repo: gears, number: 5 },
      { repo: aliceTools, number: 6 },
    ]);
  });

  it("drops bare references without a default, and stops at the limit after removing duplicates", () => {
    assert.deepEqual(resolveReferences(extractReferences("#1 bob/tools#1"), repos, undefined, 10), [{ repo: bobTools, number: 1 }]);
    assert.deepEqual(resolveReferences(extractReferences("#1 #1 widgets#1 #2 #3"), repos, widgets, 2), [
      { repo: widgets, number: 1 },
      { repo: widgets, number: 2 },
    ]);
  });
});

describe("defaultRepoForChannel", () => {
  it("prefers the repository that claims the channel (or a thread's parent), then the only repository", () => {
    const repos = reposOf(["octo/widgets", { name: "octo/gears", chatChannelIds: [CHAT_B] }]);
    assert.equal(defaultRepoForChannel(repos, [CHAT_B, null])?.name, "octo/gears");
    assert.equal(defaultRepoForChannel(repos, ["thread", CHAT_B])?.name, "octo/gears");
    assert.equal(defaultRepoForChannel(repos, [CHAT_A, null]), undefined, "ambiguous with several repositories");
    assert.equal(defaultRepoForChannel(reposOf(["octo/widgets"]), [CHAT_A, null])?.name, "octo/widgets");
  });
});

function fakeFetch(responses: Record<string, { status: number; body?: unknown }>): typeof fetch {
  return (async (url: string) => {
    const key = url.replace("https://api.github.com/repos/", "");
    const r = responses[key] ?? { status: 500 };
    return new Response(r.body ? JSON.stringify(r.body) : null, { status: r.status });
  }) as typeof fetch;
}

describe("linkReferences", () => {
  it("describes issues and PRs with their repository, drops missing ones, and falls back to bare links", async () => {
    const [widgets, gears] = reposOf(["octo/widgets", "octo/gears"]);
    const lookup = new IssueLookup(
      undefined,
      silentLogger,
      fakeFetch({
        "octo/widgets/issues/1": {
          status: 200,
          body: { number: 1, title: "Crash *on* launch", html_url: "https://github.com/octo/widgets/issues/1", state: "closed", state_reason: "completed" },
        },
        "octo/gears/issues/1": {
          status: 200,
          body: { number: 1, title: "Fix it", html_url: "https://github.com/octo/gears/pull/1", state: "closed", pull_request: { merged_at: "2026-01-01" } },
        },
        "octo/widgets/issues/3": { status: 404 },
      }),
    );
    const refs = [
      { repo: widgets!, number: 1 },
      { repo: gears!, number: 1 },
      { repo: widgets!, number: 3 },
      { repo: widgets!, number: 4 },
    ];
    assert.deepEqual(await linkReferences(refs, lookup), [
      "[widgets#1](<https://github.com/octo/widgets/issues/1>) Crash \\*on\\* launch *(issue, closed)*",
      "[gears#1](<https://github.com/octo/gears/pull/1>) Fix it *(PR, merged)*",
      "[widgets#4](<https://github.com/octo/widgets/issues/4>)",
    ]);
  });
});
