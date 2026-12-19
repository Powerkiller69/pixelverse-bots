#!/usr/bin/env node
// Pixel Security: the guard behind Pixel Mod. Give it Administrator and put
// its role just under the owner role.
//
// What it does:
//   1. Watches the audit log. Any ban, kick, unban, timeout, role change,
//      channel or role delete, new bot or new webhook done by a person
//      (not the owner, not a trusted bot) gets posted to the mod-log channel,
//      so you see actions that skipped Pixel Mod.
//   2. Stops rogue staff. If one person does more than burstLimit dangerous
//      actions (ban, kick, channel delete, role delete, bot add, webhook create,
//      handing out a staff role) within burstWindowMinutes, and autoStrip is on,
//      it removes every role from them that it can and pings the owner in the mod-log.
//      A bot can't lose its own role, so a rogue bot is kicked instead.
//   3. Blocks takeovers:
//        - a bot added by anyone but the owner is kicked at once (kickUnapprovedBots),
//          unless its id is in allowedBotIds or trustedBotIds
//        - a staff role (any of the DANGEROUS permissions) given to someone, a role
//          edited to gain staff permissions, or a new role made with them, by anyone
//          but the owner or a trusted bot, is undone (revertEscalation)
//        - a webhook that pings @everyone or @here 3 times in a minute is deleted
//   4. Owner-only text commands (no prefix):
//        lockdown <reason>   stop @everyone sending messages in every text channel
//        unlockdown          put every channel back the way it was
//        modlist             list staff and who is on the ban list
//        securitystatus      show settings and whether Pixel Security has the rights it needs
// Settings live in config.json, the token in .env (PIXEL_SECURITY_TOKEN).

import { Client, GatewayIntentBits, AuditLogEvent, ChannelType, PermissionFlagsBits, EmbedBuilder, MessageFlags } from "discord.js";
import { loadEnv, loadConfig, store, singleInstance, ranks, logger, dangerousIn } from "./common.mjs";

const getEnv = loadEnv();
const TOKEN = getEnv("PIXEL_SECURITY_TOKEN");
const cfg = loadConfig();
const sec = cfg.security;
const { isOwner } = ranks(cfg);
const PERM_NAMES = Object.fromEntries(Object.entries(PermissionFlagsBits).map(([k, v]) => [String(v), k]));
const permList = (bits) => dangerousIn(bits).map(p => PERM_NAMES[String(p)]).join(", ");
const log = logger(cfg, "Pixel Security");

const WATCH = {
  [AuditLogEvent.MemberBanAdd]: { label: "ban", danger: true },
  [AuditLogEvent.MemberKick]: { label: "kick", danger: true },
  [AuditLogEvent.MemberBanRemove]: { label: "unban" },
  [AuditLogEvent.MemberUpdate]: { label: "timeout given or removed" },
  [AuditLogEvent.MemberRoleUpdate]: { label: "role given or removed" },
  [AuditLogEvent.RoleCreate]: { label: "role created" },
  [AuditLogEvent.ChannelDelete]: { label: "channel deleted", danger: true },
  [AuditLogEvent.RoleDelete]: { label: "role deleted", danger: true },
  [AuditLogEvent.RoleUpdate]: { label: "role edited" },
  [AuditLogEvent.BotAdd]: { label: "bot added", danger: true },
  [AuditLogEvent.WebhookCreate]: { label: "webhook created", danger: true },
  [AuditLogEvent.MemberPrune]: { label: "member prune", danger: true },
};

const bursts = new Map(); // user id -> timestamps of dangerous actions
const stripped = new Set();

const change = (entry, key) => entry.changes?.find(c => c.key === key);

// Undo a takeover step right away. Returns a line for the log, or "" if nothing was done.
async function block(entry, guild, actor) {
  const me = guild.members.me;
  const reason = `Pixel Security: blocked, done by ${actor?.user.tag ?? entry.executorId}`;
  try {
    if (entry.action === AuditLogEvent.BotAdd && sec.kickUnapprovedBots) {
      if (sec.allowedBotIds.includes(entry.targetId) || sec.trustedBotIds.includes(entry.targetId)) return "";
      const bot = await guild.members.fetch(entry.targetId).catch(() => null);
      if (!bot) return "";
      await bot.kick(reason);
      return `**Kicked the new bot**, only the owner can add bots. To allow it, put its id (${entry.targetId}) in security.allowedBotIds.`;
    }
    if (!sec.revertEscalation) return "";
    if (entry.action === AuditLogEvent.MemberRoleUpdate) {
      const added = (change(entry, "$add")?.new || []).map(r => guild.roles.cache.get(r.id)).filter(Boolean);
      const bad = added.filter(r => dangerousIn(r.permissions.bitfield).length && r.position < me.roles.highest.position && !r.managed);
      if (!bad.length) return "";
      const target = await guild.members.fetch(entry.targetId).catch(() => null);
      if (!target) return "";
      await target.roles.remove(bad, reason);
      return `**Took back staff role(s):** ${bad.map(r => r.name).join(", ")}. Only the owner can hand those out.`;
    }
    if (entry.action === AuditLogEvent.RoleUpdate) {
      const p = change(entry, "permissions");
      if (!p) return "";
      const gained = BigInt(p.new ?? 0) & ~BigInt(p.old ?? 0);
      if (!dangerousIn(gained).length) return "";
      const role = guild.roles.cache.get(entry.targetId);
      if (!role || role.managed || role.position >= me.roles.highest.position) return "";
      await role.setPermissions(BigInt(p.old ?? 0), reason);
      return `**Put the role's permissions back.** It had gained: ${permList(gained)}.`;
    }
    if (entry.action === AuditLogEvent.RoleCreate) {
      const role = guild.roles.cache.get(entry.targetId);
      if (!role || !dangerousIn(role.permissions.bitfield).length || role.position >= me.roles.highest.position) return "";
      const had = permList(role.permissions.bitfield);
      await role.setPermissions(role.permissions.bitfield & ~dangerousIn(role.permissions.bitfield).reduce((a, b) => a | b, 0n), reason);
      return `**Removed staff permissions from the new role:** ${had}.`;
    }
  } catch (e) {
    return `Tried to undo this but couldn't: ${e.message}`;
  }
  return "";
}

// is this entry a takeover step (counts toward the rogue limit even if the label isn't "danger")?
function escalates(entry, guild) {
  if (entry.action === AuditLogEvent.MemberRoleUpdate)
    return (change(entry, "$add")?.new || []).some(r => dangerousIn(guild.roles.cache.get(r.id)?.permissions.bitfield).length);
  if (entry.action === AuditLogEvent.RoleUpdate) {
    const p = change(entry, "permissions");
    return !!p && dangerousIn(BigInt(p.new ?? 0) & ~BigInt(p.old ?? 0)).length > 0;
  }
  if (entry.action === AuditLogEvent.RoleCreate) return dangerousIn(guild.roles.cache.get(entry.targetId)?.permissions.bitfield).length > 0;
  return false;
}

async function onAudit(entry, guild) {
  const info = WATCH[entry.action];
  if (!info || !entry.executorId) return;
  const me = guild.members.me;
  if (entry.executorId === me.id) return;                     // our own actions
  if (sec.trustedBotIds.includes(entry.executorId)) return;   // Pixel Mod and other trusted bots log themselves
  const actor = await guild.members.fetch(entry.executorId).catch(() => null);
  if (actor && isOwner(actor)) return;                        // the owner and the owner role can do anything

  // cut the noise: nickname changes, and normal (non-staff) roles handed out by bots like reaction roles
  if (entry.action === AuditLogEvent.MemberUpdate && !change(entry, "communication_disabled_until")) return;
  const danger = info.danger || escalates(entry, guild);
  if (entry.action === AuditLogEvent.MemberRoleUpdate && !danger && actor?.user.bot) return;
  if (entry.action === AuditLogEvent.RoleCreate && !danger) return;

  const id = entry.targetId;
  const target = !id ? ""
    : entry.targetType === "Channel" ? `#${entry.target?.name ?? id}`
    : entry.targetType === "Role" ? `role ${entry.target?.name ?? id}`
    : `<@${id}>`;
  const isBot = actor?.user.bot;
  const blocked = await block(entry, guild, actor);
  await log(guild, actor, `${blocked ? "⛔" : "👁️"} ${danger && !info.danger ? "staff permissions given" : info.label} outside Pixel Mod`,
    `${isBot ? "A bot" : "Someone"} did this directly, not through Pixel Mod.\n**target:** ${target || "n/a"}${entry.reason ? `\n**reason:** ${entry.reason}` : ""}${blocked ? `\n${blocked}` : ""}`,
    blocked ? 0xe74c3c : danger ? 0xe67e22 : 0x95a5a6);

  if (!danger || !actor || stripped.has(actor.id)) return;
  const now = Date.now();
  const list = (bursts.get(actor.id) || []).filter(t => now - t < sec.burstWindowMinutes * 6e4);
  list.push(now);
  bursts.set(actor.id, list);
  if (list.length <= sec.burstLimit) return;

  // too many dangerous actions too fast
  stripped.add(actor.id);
  if (isBot) {
    // a bot's own role is managed by Discord and can't be removed, so kick the bot instead
    let kicked = false;
    if (sec.autoStrip) { try { await actor.kick("Pixel Security: rogue bot, too many dangerous actions"); kicked = true; } catch {} }
    await log(guild, actor, "🚨 rogue bot stopped",
      `<@${guild.ownerId}> the bot ${actor} did ${list.length} dangerous actions in ${sec.burstWindowMinutes} min.\n` +
      (kicked ? "I kicked it." : sec.autoStrip ? "I couldn't kick it (its role is above mine). Remove it by hand now." : "autoStrip is off, so I only alerted."),
      0xff0000);
    return;
  }
  let removed = [];
  if (sec.autoStrip) {
    const roles = actor.roles.cache.filter(r => r.id !== guild.id && !r.managed && r.position < me.roles.highest.position);
    try { await actor.roles.remove(roles, "Pixel Security: too many dangerous actions"); removed = roles.map(r => r.name); }
    catch (e) { removed = []; }
  }
  await log(guild, actor, "🚨 rogue staff stopped",
    `<@${guild.ownerId}> ${actor} did ${list.length} dangerous actions in ${sec.burstWindowMinutes} min.\n` +
    (removed.length ? `Removed roles: ${removed.join(", ")}` : sec.autoStrip ? "I couldn't remove their roles (their role is above mine or a bot role)." : "autoStrip is off, so I only alerted."),
    0xff0000);
}

// ---------- lockdown ----------
const lockStore = store("lockdown.json", null);

async function lockdown(guild, actor, reason) {
  if (lockStore.get()) return "the server is already in lockdown. use `unlockdown` first";
  const everyone = guild.roles.everyone;
  const saved = {};
  let n = 0;
  for (const ch of guild.channels.cache.values()) {
    if (![ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum].includes(ch.type)) continue;
    if (sec.lockdownSkipChannelIds.includes(ch.id) || ch.id === cfg.logChannelId) continue;
    const ow = ch.permissionOverwrites.cache.get(everyone.id);
    const allow = ow?.allow.has(PermissionFlagsBits.SendMessages);
    const deny = ow?.deny.has(PermissionFlagsBits.SendMessages);
    saved[ch.id] = allow ? true : deny ? false : null; // put back exactly what was there
    try { await ch.permissionOverwrites.edit(everyone, { SendMessages: false }, { reason: `lockdown by ${actor.user.tag}` }); n++; } catch {}
  }
  lockStore.set({ at: Date.now(), by: actor.id, saved });
  await log(guild, actor, "🔒 server lockdown", `${n} channels locked. reason: ${reason || "none given"}`, 0xe74c3c);
  return `locked ${n} channels. type \`unlockdown\` to undo`;
}

async function unlockdown(guild, actor) {
  const state = lockStore.get();
  if (!state) return "the server isn't in lockdown";
  let n = 0;
  for (const [id, value] of Object.entries(state.saved)) {
    const ch = guild.channels.cache.get(id);
    if (!ch) continue;
    try { await ch.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: value }, { reason: `unlockdown by ${actor.user.tag}` }); n++; } catch {}
  }
  lockStore.set(null);
  await log(guild, actor, "🔓 lockdown lifted", `${n} channels restored`, 0x2ecc71);
  return `restored ${n} channels`;
}

async function modlist(guild) {
  await guild.members.fetch().catch(() => {});
  const line = (id) => {
    const r = guild.roles.cache.get(id);
    return r ? `**${r.name}:** ${r.members.map(m => `${m}`).join(" ") || "nobody"}` : null;
  };
  const roles = [...new Set([cfg.ownerRoleId, ...cfg.staffRoleIds].filter(Boolean))].map(line).filter(Boolean);
  const banners = [`<@${guild.ownerId}> (server owner)`, ...cfg.banUserIds.map(id => `<@${id}>`),
    ...cfg.banRoleIds.map(id => guild.roles.cache.get(id)?.name).filter(Boolean).map(n => `everyone with ${n}`)];
  return new EmbedBuilder().setColor(0x3498db).setTitle("Staff")
    .setDescription(`${roles.join("\n")}\n\n**Can ban:** ${banners.join(", ")}`);
}

function status(guild) {
  const me = guild.members.me;
  const admin = me.permissions.has(PermissionFlagsBits.Administrator);
  const audit = me.permissions.has(PermissionFlagsBits.ViewAuditLog);
  const below = guild.roles.cache.filter(r => r.position > me.roles.highest.position && r.id !== cfg.ownerRoleId && !r.managed).map(r => r.name);
  return [
    `Administrator: ${admin ? "yes" : "**no**"} · View Audit Log: ${audit ? "yes" : "**no**"}`,
    below.length ? `Roles above me that I can't strip: ${below.join(", ")}` : "My role is high enough to strip any staff role.",
    `Rogue limit: more than ${sec.burstLimit} dangerous actions in ${sec.burstWindowMinutes} min · autoStrip: ${sec.autoStrip ? "on" : "off"}`,
    `Trusted bots: ${sec.trustedBotIds.map(id => `<@${id}>`).join(" ") || "none"}`,
    `New bots from anyone but the owner: ${sec.kickUnapprovedBots ? "kicked" : "only reported"} · staff roles handed out by others: ${sec.revertEscalation ? "taken back" : "only reported"}`,
    `Lockdown: ${lockStore.get() ? "**active**" : "off"}`,
  ].join("\n");
}

// ---------- startup ----------
if (!TOKEN) { console.error("PIXEL_SECURITY_TOKEN missing in .env"); process.exit(1); }
singleInstance("pixel-security");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildModeration,   // audit log events
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,      // modlist; must be switched on in the developer portal
    GatewayIntentBits.MessageContent,    // no-prefix commands; must be switched on in the developer portal
  ],
});

client.once("ready", async () => {
  const guild = await client.guilds.fetch(cfg.guildId);
  await guild.channels.fetch();
  await guild.roles.fetch();
  console.log(`Pixel Security ready as ${client.user.tag}`);
});

client.on("guildAuditLogEntryCreate", (entry, guild) => {
  if (guild.id !== cfg.guildId) return;
  onAudit(entry, guild).catch(e => console.error(e));
});

// ---------- webhook ping spam ----------
// A stolen webhook is a common way to spam @everyone. One ping is allowed (some
// announcement webhooks do that); 3 within a minute from the same webhook deletes it.
const hookPings = new Map(); // webhook id -> timestamps
async function onWebhookMessage(msg) {
  if (!msg.mentions.everyone) return;
  if (msg.flags.has(MessageFlags.IsCrosspost)) return; // followed announcement channels
  const now = Date.now();
  const list = (hookPings.get(msg.webhookId) || []).filter(t => now - t < 60e3);
  list.push(now);
  hookPings.set(msg.webhookId, list);
  if (list.length < 3) return;
  hookPings.delete(msg.webhookId);
  const hook = await msg.fetchWebhook().catch(() => null);
  let done = "I couldn't delete it, delete it by hand in the channel's Integrations settings.";
  if (hook) { try { await hook.delete("Pixel Security: webhook spamming @everyone"); done = "I deleted the webhook."; } catch {} }
  await msg.delete().catch(() => {});
  await log(msg.guild, null, "🚨 webhook spam stopped",
    `<@${msg.guild.ownerId}> the webhook **${hook?.name ?? msg.author.username}** pinged @everyone ${list.length} times in a minute in ${msg.channel}.\n${done}`, 0xff0000);
}

const COMMANDS = ["lockdown", "unlockdown", "modlist", "securitystatus"];
client.on("messageCreate", async (msg) => {
  if (msg.webhookId && msg.guildId === cfg.guildId) return onWebhookMessage(msg).catch(e => console.error(e));
  if (msg.author.bot || msg.guildId !== cfg.guildId || !msg.content) return;
  const [first, ...args] = msg.content.trim().split(/\s+/);
  const word = first.toLowerCase();
  if (!COMMANDS.includes(word)) return;
  if (word !== "lockdown" && args.length) return; // "modlist is cool" is just chat
  const actor = msg.member || await msg.guild.members.fetch(msg.author.id).catch(() => null);
  if (!actor || !isOwner(actor)) return;              // owner only, ignore everyone else silently
  const reply = (o) => msg.reply({ ...(typeof o === "string" ? { content: o } : o), allowedMentions: { repliedUser: false, parse: [] } });
  try {
    if (word === "lockdown") return reply(await lockdown(msg.guild, actor, args.join(" ")));
    if (word === "unlockdown") return reply(await unlockdown(msg.guild, actor));
    if (word === "modlist") return reply({ embeds: [await modlist(msg.guild)] });
    if (word === "securitystatus") return reply(status(msg.guild));
  } catch (e) {
    reply("something broke: " + (e.message || e)).catch(() => {});
  }
});

process.on("unhandledRejection", e => console.error(e));
client.login(TOKEN);
