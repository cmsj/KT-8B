import { Client, Events, GatewayIntentBits, type Message, MessageType } from "discord.js";
import { IssueLookup, defaultRepoForChannel, extractReferences, linkReferences, resolveReferences } from "./chat/linker.ts";
import { type Config, loadConfig } from "./config.ts";
import { RestGateway } from "./discord/gateway.ts";
import { Updates } from "./discord/updates.ts";
import type { Context } from "./handlers/context.ts";
import { consoleLogger as log } from "./log.ts";
import { routeEvent } from "./router.ts";
import { Store } from "./store.ts";
import { type WebhookDelivery, createWebhookServer } from "./webhook-server.ts";

let config: Config;
try {
  config = loadConfig(process.env.KT_CONFIG ?? "config.json");
} catch (error) {
  // Configuration mistakes are the user's to fix, so explain them without a stack trace.
  log.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
// An existing database from before KT handled several repositories belongs to the first one listed.
const store = new Store(config.databasePath, config.github.repos[0]!.name);
const legacyRepo = store.pendingLegacyRepo();
if (legacyRepo) log.info(`posts recorded before the upgrade will be matched to ${legacyRepo} when its next event arrives`);

const intents = new Set([GatewayIntentBits.Guilds]);
if (config.threads.enabled) {
  // Seeing the "KT started a thread" messages, so they can be deleted. Not privileged.
  intents.add(GatewayIntentBits.GuildMessages);
}
const chatChannelIds = new Set([...config.discord.chatChannelIds, ...config.github.repos.flatMap((repo) => repo.chatChannelIds)]);
if (chatChannelIds.size > 0) {
  // Reading "#123" in chat needs the privileged Message Content intent (enable it in the Developer Portal).
  intents.add(GatewayIntentBits.GuildMessages).add(GatewayIntentBits.MessageContent);
}
const client = new Client({ intents: [...intents] });

const ctx: Context = { config, store, updates: new Updates(config, store, new RestGateway(client), log), log };

// Events are handled one at a time: they're infrequent, and it means two events
// about the same PR can't race each other's reaction updates.
let queue: Promise<void> = Promise.resolve();
function enqueue({ id, event, payload }: WebhookDelivery): void {
  queue = queue.then(async () => {
    if (store.hasDelivery(id)) {
      log.debug(`skipping delivery ${id} (${event}): already handled`);
      return;
    }
    try {
      if (await routeEvent(ctx, event, payload)) store.recordDelivery(id);
    } catch (error) {
      log.error(`failed to handle ${event} delivery ${id}`, error);
    }
  });
}

function listenForChat(config: Config, channels: Set<string>): void {
  const lookup = new IssueLookup(config.secrets.githubToken, log);
  const { repos } = config.github;

  client.on(Events.MessageCreate, async (message: Message) => {
    if (message.author.bot) return;
    const channel = message.channel;
    const inChatChannel = channels.has(channel.id) || (channel.isThread() && channel.parentId !== null && channels.has(channel.parentId));
    if (!inChatChannel) return;

    const defaultRepo = defaultRepoForChannel(repos, [channel.id, channel.isThread() ? channel.parentId : null]);
    const references = resolveReferences(extractReferences(message.content), repos, defaultRepo, config.linker.maxLinksPerMessage);
    if (references.length === 0) return;

    try {
      const lines = await linkReferences(references, lookup);
      if (lines.length === 0) return;
      // Silent: no notification for anyone, and no link previews.
      await message.reply({
        content: lines.join("\n"),
        allowedMentions: { parse: [], repliedUser: false },
        flags: ["SuppressEmbeds", "SuppressNotifications"],
      });
    } catch (error) {
      log.warn("failed to reply with issue links", error);
    }
  });
}

/**
 * Discord announces every thread KT starts with a "KT-8B started a thread" message in the
 * channel, which is exactly the clutter the follow-up threads exist to avoid. KT is the
 * author of those messages, so it can delete them without the Manage Messages permission.
 */
function deleteThreadAnnouncements(): void {
  client.on(Events.MessageCreate, async (message: Message) => {
    if (message.type !== MessageType.ThreadCreated || message.author.id !== client.user?.id) return;
    try {
      await message.delete();
      log.debug(`deleted the announcement of thread ${message.reference?.channelId} in channel ${message.channelId}`);
    } catch (error) {
      log.warn("could not delete a thread announcement", error);
    }
  });
}

if (chatChannelIds.size > 0) listenForChat(config, chatChannelIds);
if (config.threads.enabled) deleteThreadAnnouncements();

client.once(Events.ClientReady, (ready) => {
  log.info(`logged in to Discord as ${ready.user.tag}`);
  for (const repo of config.github.repos) {
    log.info(`reporting on ${repo.name} as "${repo.display}" in channel ${repo.updatesChannelId ?? config.discord.updatesChannelId}`);
  }
  log.debug("debug logging is on");
  const server = createWebhookServer({ path: config.server.path, secret: config.secrets.webhookSecret, log, onDelivery: enqueue });
  server.listen(config.server.port, () => log.info(`listening for GitHub webhooks on :${config.server.port}${config.server.path}`));

  const pruneTimer = setInterval(() => store.prune(), 24 * 60 * 60 * 1000);
  pruneTimer.unref();

  const shutdown = (signal: string) => {
    log.info(`${signal} received, shutting down`);
    server.close();
    void queue.finally(async () => {
      await client.destroy();
      store.close();
      process.exit(0);
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
});

await client.login(config.secrets.discordToken);
