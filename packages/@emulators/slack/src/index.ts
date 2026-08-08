import type { Context, Hono } from "@emulators/core";
import type { ServicePlugin, Store, WebhookDispatcher, TokenMap, AppEnv, RouteContext } from "@emulators/core";
import { getSlackStore, type SlackStore } from "./store.js";
import { generateSlackId, insertSlackMessage } from "./helpers.js";
import type { SlackJsonObject, SlackOAuthApp, SlackPresence, SlackTokenType, SlackUserProfile } from "./entities.js";
import { authRoutes } from "./routes/auth.js";
import { chatRoutes } from "./routes/chat.js";
import { conversationsRoutes } from "./routes/conversations.js";
import { usersRoutes } from "./routes/users.js";
import { reactionsRoutes } from "./routes/reactions.js";
import { teamRoutes } from "./routes/team.js";
import { oauthRoutes } from "./routes/oauth.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { filesRoutes } from "./routes/files.js";
import { pinsRoutes } from "./routes/pins.js";
import { bookmarksRoutes } from "./routes/bookmarks.js";
import { viewsRoutes } from "./routes/views.js";
import { inspectorRoutes } from "./routes/inspector.js";
import { searchRoutes } from "./routes/search.js";

export { getSlackStore, type SlackStore } from "./store.js";
export * from "./entities.js";

export interface SlackSeedConfig {
  port?: number;
  team?: {
    name?: string;
    domain?: string;
  };
  users?: Array<{
    name: string;
    real_name?: string;
    email?: string;
    is_admin?: boolean;
    profile?: Partial<SlackUserProfile>;
    presence?: SlackPresence;
  }>;
  channels?: Array<{
    name: string;
    topic?: string;
    purpose?: string;
    is_private?: boolean;
  }>;
  bots?: Array<{
    name: string;
  }>;
  oauth_apps?: Array<{
    app_id?: string;
    client_id: string;
    client_secret: string;
    name: string;
    redirect_uris: string[];
    scopes?: string[] | string;
    user_scopes?: string[] | string;
    bot_id?: string;
    bot_user_id?: string;
    bot_name?: string;
  }>;
  tokens?: Array<{
    token: string;
    type?: SlackTokenType;
    user?: string;
    user_id?: string;
    scopes?: string[] | string;
    app_id?: string;
    client_id?: string;
    team_id?: string;
    bot_id?: string;
    bot_user_id?: string;
    authed_user_id?: string;
  }>;
  incoming_webhooks?: Array<{
    channel: string;
    label?: string;
  }>;
  /**
   * Seeded message history. Without this, a workspace can only be seeded with
   * empty channels — every message has to be posted at runtime, which makes a
   * populated workspace impossible to express declaratively.
   *
   * `channel` and `user` accept either a seeded name or a raw Slack id; reaction
   * `users` resolve the same way. Omitted `user` falls back to the first seeded
   * user (the built-in admin placeholder is never a plausible author).
   *
   * Threading is supported via `thread_ts`: parent `reply_count`/`reply_users`
   * are recomputed after seeding, so a seeded thread is indistinguishable from
   * one built through `chat.postMessage`. A reply whose `thread_ts` names a
   * message that is not seeded is an authoring error and throws.
   *
   * `ts` is optional but recommended — omitting it yields a deterministic
   * synthetic timestamp derived from seed order rather than wall-clock time, so
   * a seeded workspace is byte-reproducible across runs. Seeding is idempotent:
   * a message whose (channel, ts) already exists is skipped.
   */
  messages?: Array<{
    channel: string;
    user?: string;
    text?: string;
    ts?: string;
    thread_ts?: string;
    subtype?: string;
    blocks?: SlackJsonObject[];
    attachments?: SlackJsonObject[];
    metadata?: SlackJsonObject;
    reactions?: Array<{ name: string; users?: string[]; count?: number }>;
  }>;
  strict_scopes?: boolean;
  signing_secret?: string;
}

const DEFAULT_SLACK_SCOPES = [
  "chat:write",
  "channels:read",
  "channels:history",
  "channels:join",
  "channels:manage",
  "channels:write",
  "groups:read",
  "groups:history",
  "groups:write",
  "im:read",
  "im:history",
  "im:write",
  "mpim:read",
  "mpim:history",
  "mpim:write",
  "users:read",
  "users:read.email",
  "users.profile:read",
  "users.profile:write",
  "users:write",
  "files:read",
  "files:write",
  "pins:read",
  "pins:write",
  "bookmarks:read",
  "bookmarks:write",
  "reactions:read",
  "reactions:write",
  "team:read",
  "search:read",
];

function seedDefaults(store: Store, _baseUrl: string): void {
  const ss = getSlackStore(store);

  const teamId = "T000000001";

  ss.teams.insert({
    team_id: teamId,
    name: "Emulate",
    domain: "emulate",
  });

  const userId = "U000000001";
  ss.users.insert({
    user_id: userId,
    team_id: teamId,
    name: "admin",
    real_name: "Admin User",
    email: "admin@emulate.dev",
    is_admin: true,
    is_bot: false,
    deleted: false,
    profile: {
      display_name: "admin",
      real_name: "Admin User",
      email: "admin@emulate.dev",
      image_48: "",
      image_192: "",
      real_name_normalized: "Admin User",
      display_name_normalized: "admin",
      status_text: "",
      status_emoji: "",
      status_emoji_display_info: [],
      status_expiration: 0,
    },
    presence: "active",
    manual_presence: "auto",
    connection_count: 1,
    last_activity: Math.floor(Date.now() / 1000),
  });

  ss.channels.insert({
    channel_id: "C000000001",
    team_id: teamId,
    name: "general",
    is_channel: true,
    is_private: false,
    is_archived: false,
    topic: { value: "General discussion", creator: userId, last_set: Math.floor(Date.now() / 1000) },
    purpose: { value: "A place for general discussion", creator: userId, last_set: Math.floor(Date.now() / 1000) },
    members: [userId],
    creator: userId,
    num_members: 1,
  });

  ss.channels.insert({
    channel_id: "C000000002",
    team_id: teamId,
    name: "random",
    is_channel: true,
    is_private: false,
    is_archived: false,
    topic: { value: "Random stuff", creator: userId, last_set: Math.floor(Date.now() / 1000) },
    purpose: {
      value: "A place for non-work-related chatter",
      creator: userId,
      last_set: Math.floor(Date.now() / 1000),
    },
    members: [userId],
    creator: userId,
    num_members: 1,
  });

  // Default incoming webhook for #general
  ss.incomingWebhooks.insert({
    token: "X000000001",
    team_id: teamId,
    bot_id: "B000000001",
    default_channel: "general",
    label: "Default Webhook",
    url: `/services/${teamId}/B000000001/X000000001`,
  });
}

/**
 * Base epoch for synthetic seeded timestamps. Fixed and safely in the past, so
 * seeded history is deterministic and always sorts before anything
 * `generateTs()` produces at runtime (which uses the current clock).
 */
const SEED_TS_BASE = 1_700_000_000;

type SlackSeedMessage = NonNullable<SlackSeedConfig["messages"]>[number];

/**
 * Seed message history into already-seeded channels.
 *
 * Resolves `channel`/`user` by seeded name or raw id, then recomputes thread
 * parents' `reply_count`/`reply_users` so seeded threads match runtime-created
 * ones. Unresolvable references throw rather than being skipped: at world scale
 * a silently-dropped message is far more expensive to debug than a failed seed.
 */
function seedMessages(ss: SlackStore, messages: SlackSeedMessage[]): void {
  const channelByName = new Map(ss.channels.all().map((ch) => [ch.name, ch.channel_id]));
  const channelIds = new Set(ss.channels.all().map((ch) => ch.channel_id));
  const userByName = new Map(ss.users.all().map((u) => [u.name, u.user_id]));
  const userIds = new Set(ss.users.all().map((u) => u.user_id));
  // First user seeded through config; the built-in admin placeholder
  // (U000000001, inserted by seedDefaults) is never a plausible author.
  const fallbackUser = ss.users.all().find((u) => u.user_id !== "U000000001")?.user_id;

  const resolveUser = (ref: string, context: string): string => {
    const resolved = userIds.has(ref) ? ref : userByName.get(ref);
    if (!resolved) {
      throw new Error(
        `slack seed: ${context} references unknown user "${ref}". ` + `Seed the user first, or use its user_id.`,
      );
    }
    return resolved;
  };

  const insertedKeys = new Set<string>();

  messages.forEach((m, index) => {
    const context = `message[${index}]`;
    const channelId = channelIds.has(m.channel) ? m.channel : channelByName.get(m.channel);
    if (!channelId) {
      throw new Error(
        `slack seed: ${context} references unknown channel "${m.channel}". ` +
          `Seed the channel first, or use its channel_id.`,
      );
    }

    const ts = m.ts ?? `${SEED_TS_BASE + index}.000000`;
    if (!/^\d+\.\d{6}$/.test(ts) || (m.thread_ts && !/^\d+\.\d{6}$/.test(m.thread_ts))) {
      throw new Error(
        `slack seed: ${context} has a malformed ts "${m.thread_ts ?? ts}" — expected <epoch>.<6 digits>, e.g. "1710000000.000001".`,
      );
    }

    const user = m.user ? resolveUser(m.user, context) : fallbackUser;
    if (!user) {
      throw new Error(
        `slack seed: ${context} has no \`user\` and no users are seeded; ` +
          `seed a user first or set \`user\` explicitly.`,
      );
    }

    if (m.text !== undefined && typeof m.text !== "string") {
      throw new Error(
        `slack seed: ${context} has a non-string text — runtime configs are untyped, so this is checked.`,
      );
    }
    if (
      (m.blocks !== undefined && !Array.isArray(m.blocks)) ||
      (m.attachments !== undefined && !Array.isArray(m.attachments))
    ) {
      throw new Error(
        `slack seed: ${context} has blocks/attachments that are not arrays — chat.postMessage would reject them.`,
      );
    }
    if (!m.text && !m.blocks?.length && !m.attachments?.length) {
      throw new Error(
        `slack seed: ${context} has no text, blocks, or attachments — ` +
          `chat.postMessage would reject it with no_text.`,
      );
    }

    const reactions = (m.reactions ?? []).map((r, ri) => {
      if (!r.name) {
        throw new Error(
          `slack seed: ${context} reaction[${ri}] has no name — reactions.add would reject it with invalid_name.`,
        );
      }
      if ((m.reactions ?? []).slice(0, ri).some((prev) => prev.name === r.name)) {
        throw new Error(
          `slack seed: ${context} declares reaction "${r.name}" twice — runtime keeps one entry per name.`,
        );
      }
      if (r.count !== undefined && (typeof r.count !== "number" || !Number.isFinite(r.count))) {
        throw new Error(`slack seed: ${context} reaction "${r.name}" has a non-numeric count "${String(r.count)}".`);
      }
      const users = [...new Set((r.users ?? []).map((u) => resolveUser(u, `${context} reaction[${ri}]`)))];
      const count = r.count ?? users.length;
      if (count < users.length) {
        throw new Error(
          `slack seed: ${context} reaction "${r.name}" has count ${count} but ${users.length} users — ` +
            `count cannot be smaller than the user list.`,
        );
      }
      if (count < 1) {
        throw new Error(
          `slack seed: ${context} reaction "${r.name}" has no users and no count — ` +
            `set \`users\` or a positive \`count\`.`,
        );
      }
      return { name: r.name, users, count };
    });

    // Re-seeding the same config is idempotent: a (channel, ts) already holding
    // the same message is skipped. A ts occupied by a *different* message is an
    // authoring error (runtime ts are unique) and throws rather than silently
    // dropping either message.
    const existing = ss.messages.findBy("ts", ts).find((x) => x.channel_id === channelId);
    if (existing) {
      const sameMessage =
        existing.text === (m.text ?? "") &&
        existing.user === user &&
        existing.thread_ts === m.thread_ts &&
        existing.subtype === m.subtype &&
        JSON.stringify(existing.blocks ?? null) === JSON.stringify(m.blocks ?? null) &&
        JSON.stringify(existing.attachments ?? null) === JSON.stringify(m.attachments ?? null) &&
        JSON.stringify(existing.metadata ?? null) === JSON.stringify(m.metadata ?? null) &&
        JSON.stringify(existing.reactions) === JSON.stringify(reactions);
      if (sameMessage) return;
      throw new Error(
        `slack seed: ${context} collides on ts "${ts}" in channel "${m.channel}" with an existing ` +
          `different message — give it a distinct \`ts\`.`,
      );
    }

    insertSlackMessage(ss, {
      ts,
      channel_id: channelId,
      user,
      text: m.text ?? "",
      ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}),
      ...(m.subtype ? { subtype: m.subtype } : {}),
      ...(m.blocks ? { blocks: m.blocks } : {}),
      ...(m.attachments ? { attachments: m.attachments } : {}),
      ...(m.metadata ? { metadata: m.metadata } : {}),
      reactions,
    });
    insertedKeys.add(`${channelId}|${ts}`);
  });

  // Recompute thread parents from the replies actually seeded. Done as a second
  // pass so a reply may appear before its parent in the config. Replies are
  // keyed by their (channel, thread_ts) so the parent lookup never depends on
  // concatenating ids. The orphan check is scoped to replies *this call*
  // inserted: runtime-created dangling thread_ts (an orphaned reply, or a
  // thread whose parent was deleted) is legitimate and must not blame the
  // config.
  const all = ss.messages.all();
  const repliesByParent = new Map<string, Map<string, string[]>>();
  for (const msg of all) {
    if (!msg.thread_ts || msg.thread_ts === msg.ts) continue;
    const parent = all.find((candidate) => candidate.channel_id === msg.channel_id && candidate.ts === msg.thread_ts);
    if (!parent && insertedKeys.has(`${msg.channel_id}|${msg.ts}`)) {
      throw new Error(
        `slack seed: a reply references thread_ts "${msg.thread_ts}" in channel "${msg.channel_id}" ` +
          `but no message in the store carries that ts — the thread parent must be seeded too.`,
      );
    }
    let byParent = repliesByParent.get(msg.channel_id);
    if (!byParent) repliesByParent.set(msg.channel_id, (byParent = new Map()));
    const users = byParent.get(msg.thread_ts) ?? [];
    if (!users.includes(msg.user)) users.push(msg.user);
    byParent.set(msg.thread_ts, users);
  }
  for (const [channelId, byParent] of repliesByParent) {
    for (const [threadTs, replyUsers] of byParent) {
      const parent = all.find((msg) => msg.channel_id === channelId && msg.ts === threadTs);
      // Runtime-created dangling thread_ts (orphaned replies) has no parent to
      // update; only replies seeded by this call are checked for orphans above.
      if (!parent) continue;
      const replyCount = all.filter(
        (msg) => msg.channel_id === channelId && msg.thread_ts === threadTs && msg.ts !== threadTs,
      ).length;
      ss.messages.update(parent.id, { reply_count: replyCount, reply_users: replyUsers });
    }
  }
}

export function seedFromConfig(store: Store, _baseUrl: string, config: SlackSeedConfig): void {
  const ss = getSlackStore(store);

  if (config.team) {
    const existing = ss.teams.all()[0];
    if (existing) {
      ss.teams.update(existing.id, {
        name: config.team.name ?? existing.name,
        domain: config.team.domain ?? existing.domain,
      });
    }
  }

  const team = ss.teams.all()[0];
  const teamId = team?.team_id ?? "T000000001";

  if (config.users) {
    for (const u of config.users) {
      const existing = ss.users.all().find((eu) => eu.name === u.name);
      if (existing) continue;

      const userId = generateSlackId("U");
      const email = u.profile?.email ?? u.email ?? `${u.name}@emulate.dev`;
      const realName = u.real_name ?? u.name;
      const profile = normalizeSeedProfile({
        display_name: u.name,
        real_name: realName,
        email,
        image_48: "",
        image_192: "",
        ...u.profile,
      });
      ss.users.insert({
        user_id: userId,
        team_id: teamId,
        name: u.name,
        real_name: profile.real_name,
        email: profile.email,
        is_admin: u.is_admin ?? false,
        is_bot: false,
        deleted: false,
        profile,
        presence: u.presence ?? "active",
        manual_presence: u.presence === "away" ? "away" : "auto",
        connection_count: u.presence === "away" ? 0 : 1,
        last_activity: u.presence === "away" ? undefined : Math.floor(Date.now() / 1000),
      });
    }
  }

  if (config.channels) {
    for (const ch of config.channels) {
      const existing = ss.channels.findOneBy("name", ch.name);
      if (existing) continue;

      const creator = ss.users.all()[0]?.user_id ?? "U000000001";
      const now = Math.floor(Date.now() / 1000);
      const isPrivate = ch.is_private ?? false;

      ss.channels.insert({
        channel_id: generateSlackId("C"),
        team_id: teamId,
        name: ch.name,
        is_channel: !isPrivate,
        is_private: isPrivate,
        is_archived: false,
        topic: { value: ch.topic ?? "", creator, last_set: now },
        purpose: { value: ch.purpose ?? "", creator, last_set: now },
        members: ss.users.all().map((u) => u.user_id),
        creator,
        num_members: ss.users.all().length,
      });
    }
  }

  if (config.bots) {
    for (const b of config.bots) {
      const existing = ss.bots.all().find((eb) => eb.name === b.name);
      if (existing) continue;

      ss.bots.insert({
        bot_id: generateSlackId("B"),
        name: b.name,
        deleted: false,
        icons: { image_48: "" },
      });
    }
  }

  if (config.oauth_apps) {
    for (const oa of config.oauth_apps) {
      const existing = ss.oauthApps.findOneBy("client_id", oa.client_id);
      if (existing) {
        if (!existing.app_id) {
          ss.oauthApps.update(existing.id, { app_id: oa.app_id ?? generateSlackId("A") });
        }
        continue;
      }

      ss.oauthApps.insert({
        app_id: oa.app_id ?? generateSlackId("A"),
        client_id: oa.client_id,
        client_secret: oa.client_secret,
        name: oa.name,
        redirect_uris: oa.redirect_uris,
        scopes: normalizeScopes(oa.scopes),
        user_scopes: normalizeScopes(oa.user_scopes),
        bot_id: oa.bot_id,
        bot_user_id: oa.bot_user_id,
        bot_name: oa.bot_name,
      });
    }

    const installer = ss.users.all().find((user) => !user.deleted && !user.is_bot) ?? ss.users.all()[0];
    for (const appRecord of ss.oauthApps.all()) {
      seedOAuthInstallation(ss, teamId, installer?.user_id ?? "U000000001", appRecord);
    }
  }

  if (config.tokens) {
    config.tokens.forEach((token, index) => {
      const value = token.token.trim();
      if (!value || ss.tokens.findOneBy("token", value)) return;

      const userId = resolveSeedTokenUserId(ss, token.user_id ?? token.user, `tokens[${index}]`);
      ss.tokens.insert({
        token: value,
        token_type: token.type ?? "test",
        team_id: token.team_id ?? teamId,
        user_id: userId,
        scopes: normalizeScopes(token.scopes, DEFAULT_SLACK_SCOPES),
        app_id: token.app_id,
        client_id: token.client_id,
        bot_id: token.bot_id,
        bot_user_id: token.bot_user_id,
        authed_user_id: token.authed_user_id,
      });
    });
  }

  if (config.incoming_webhooks) {
    const firstBot = ss.bots.all()[0];
    const botId = firstBot?.bot_id ?? "B000000001";

    for (const wh of config.incoming_webhooks) {
      const token = generateSlackId("X");
      ss.incomingWebhooks.insert({
        token,
        team_id: teamId,
        bot_id: botId,
        default_channel: wh.channel,
        label: wh.label ?? wh.channel,
        url: `/services/${teamId}/${botId}/${token}`,
      });
    }
  }

  if (config.messages) {
    seedMessages(ss, config.messages);
  }

  if (config.signing_secret) {
    store.setData("slack.signing_secret", config.signing_secret);
  }

  if (config.strict_scopes !== undefined) {
    store.setData("slack.strict_scopes", config.strict_scopes);
  }
}

export const slackPlugin: ServicePlugin = {
  name: "slack",
  register(app: Hono<AppEnv>, store: Store, webhooks: WebhookDispatcher, baseUrl: string, tokenMap?: TokenMap): void {
    app.use("*", async (c, next) => {
      applySlackTokenAuth(c, store);
      await next();
    });

    const ctx: RouteContext = { app, store, webhooks, baseUrl, tokenMap };
    authRoutes(ctx);
    chatRoutes(ctx);
    conversationsRoutes(ctx);
    usersRoutes(ctx);
    reactionsRoutes(ctx);
    teamRoutes(ctx);
    searchRoutes(ctx);
    oauthRoutes(ctx);
    webhookRoutes(ctx);
    filesRoutes(ctx);
    pinsRoutes(ctx);
    bookmarksRoutes(ctx);
    viewsRoutes(ctx);
    inspectorRoutes(ctx);
  },
  seed(store: Store, baseUrl: string): void {
    seedDefaults(store, baseUrl);
  },
};

export default slackPlugin;

export function normalizeScopes(value: string[] | string | undefined, fallback: string[] = []): string[] {
  if (Array.isArray(value)) return value.map((scope) => scope.trim()).filter(Boolean);
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((scope) => scope.trim())
      .filter(Boolean);
  }
  return [...fallback];
}

function applySlackTokenAuth(c: Context, store: Store): void {
  const token = slackRequestToken(c);
  if (!token) return;

  const record = getSlackStore(store).tokens.findOneBy("token", token);
  if (!record) return;

  c.set("authToken", record.token);
  c.set("authScopes", record.scopes);
  c.set("authUser", {
    login: record.user_id,
    id: record.id,
    scopes: record.scopes,
  });
}

function slackRequestToken(c: Context): string | undefined {
  const authHeader = c.req.header("Authorization");
  if (!authHeader) return undefined;
  const token = authHeader.replace(/^(Bearer|token)\s+/i, "").trim();
  return token || undefined;
}

function seedOAuthInstallation(
  ss: ReturnType<typeof getSlackStore>,
  teamId: string,
  installerUserId: string,
  app: SlackOAuthApp,
): void {
  const appId = app.app_id ?? generateSlackId("A");
  if (!app.app_id) ss.oauthApps.update(app.id, { app_id: appId });

  const botName = app.bot_name ?? slugifySlackBotName(app.name);
  const existingBot =
    (app.bot_id ? ss.bots.findOneBy("bot_id", app.bot_id) : undefined) ??
    ss.bots.all().find((bot) => bot.name === botName);
  const botId = app.bot_id ?? existingBot?.bot_id ?? generateSlackId("B");
  const botUserId = app.bot_user_id ?? existingBot?.user_id ?? generateSlackId("U");
  const bot =
    existingBot ??
    ss.bots.insert({
      bot_id: botId,
      app_id: appId,
      user_id: botUserId,
      name: botName,
      deleted: false,
      icons: { image_48: "" },
    });

  if (bot.app_id !== appId || bot.user_id !== botUserId) {
    ss.bots.update(bot.id, { app_id: appId, user_id: botUserId });
  }
  if (!app.bot_id || !app.bot_user_id || !app.bot_name) {
    ss.oauthApps.update(app.id, {
      bot_id: botId,
      bot_user_id: botUserId,
      bot_name: botName,
    });
  }

  if (!ss.users.findOneBy("user_id", botUserId)) {
    ss.users.insert({
      user_id: botUserId,
      team_id: teamId,
      name: botName,
      real_name: app.name,
      email: `${botName}@bots.emulate.dev`,
      is_admin: false,
      is_bot: true,
      deleted: false,
      profile: {
        display_name: botName,
        real_name: app.name,
        email: `${botName}@bots.emulate.dev`,
        image_48: "",
        image_192: "",
        real_name_normalized: app.name,
        display_name_normalized: botName,
        status_text: "",
        status_emoji: "",
        status_emoji_display_info: [],
        status_expiration: 0,
      },
      presence: "active",
      manual_presence: "auto",
      connection_count: 1,
      last_activity: Math.floor(Date.now() / 1000),
    });
  }

  const existingInstallation = ss.installations
    .all()
    .find((installation) => installation.app_id === appId && installation.team_id === teamId);
  const data = {
    app_id: appId,
    client_id: app.client_id,
    team_id: teamId,
    app_name: app.name,
    installer_user_id: installerUserId,
    bot_id: botId,
    bot_user_id: botUserId,
    scopes: app.scopes ?? [],
    user_scopes: app.user_scopes ?? [],
  };

  if (existingInstallation) {
    ss.installations.update(existingInstallation.id, data);
  } else {
    ss.installations.insert({
      installation_id: generateSlackId("I"),
      ...data,
    });
  }
}

/**
 * Resolve a token's user by raw id or seeded name, mirroring the messages path:
 * a dangling reference is an authoring error and throws. An omitted reference
 * falls back to the first real seeded user, or — in a token-only workspace —
 * to the built-in admin account, since a token needs some authenticatable
 * identity and admin is a real seeded row.
 */
function resolveSeedTokenUserId(ss: SlackStore, userRef: string | undefined, context: string): string {
  if (userRef) {
    const resolved = ss.users.findOneBy("user_id", userRef)?.user_id ?? ss.users.findOneBy("name", userRef)?.user_id;
    if (!resolved) {
      throw new Error(
        `slack seed: ${context} references unknown user "${userRef}". ` + `Seed the user first, or use its user_id.`,
      );
    }
    return resolved;
  }
  return ss.users.all().find((u) => u.user_id !== "U000000001")?.user_id ?? "U000000001";
}

function slugifySlackBotName(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "slack-app";
}

function normalizeSeedProfile(profile: SlackUserProfile): SlackUserProfile {
  return {
    ...profile,
    real_name_normalized: profile.real_name_normalized ?? profile.real_name,
    display_name_normalized: profile.display_name_normalized ?? profile.display_name,
    status_text: profile.status_text ?? "",
    status_emoji: profile.status_emoji ?? "",
    status_emoji_display_info: profile.status_emoji_display_info ?? [],
    status_expiration: profile.status_expiration ?? 0,
  };
}
