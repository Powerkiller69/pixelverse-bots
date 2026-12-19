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
//      actions (ban, kick, channel delete, role delete, bot add, webhook create)
//      within burstWindowMinutes, and autoStrip is on, it removes every role from
//      them that it can and pings the owner in the mod-log.
//   3. Owner-only text commands (no prefix):
//        lockdown <reason>   stop @everyone sending messages in every text channel
//        unlockdown          put every channel back the way it was
//        modlist             list staff and who is on the ban list
//        securitystatus      show settings and whether Pixel Security has the rights it needs
// Settings live in config.json, the token in .env (PIXEL_SECURITY_TOKEN).

import { Client, GatewayIntentBits, AuditLogEvent, ChannelType, PermissionFlagsBits, EmbedBuilder } from "discord.js";
import { loadEnv, loadConfig, store, singleInstance, ranks, logger } from "./common.mjs";

const getEnv = loadEnv();
const TOKEN = getEnv("PIXEL_SECURITY_TOKEN");
const cfg = loadConfig();
const sec = cfg.security;
const { isOwner, isServerOwner } = ranks(cfg);
const log = logger(cfg, "Pixel Security");

const WATCH = {
  [AuditLogEvent.MemberBanAdd]: { label: "ban", danger: true },
  [AuditLogEvent.MemberKick]: { label: "kick", danger: true },
  [AuditLogEvent.MemberBanRemove]: { label: "unban" },
  [AuditLogEvent.MemberUpdate]: { label: "member update (timeout or nickname)" },
  [AuditLogEvent.MemberRoleUpdate]: { label: "role given or removed" },
  [AuditLogEvent.ChannelDelete]: { label: "channel deleted", danger: true },
  [AuditLogEvent.RoleDelete]: { label: "role deleted", danger: true },
  [AuditLogEvent.RoleUpdate]: { label: "role edited" },
  [AuditLogEvent.BotAdd]: { label: "bot added", danger: true },
  [AuditLogEvent.WebhookCreate]: { label: "webhook created", danger: true },
  [AuditLogEvent.MemberPrune]: { label: "member prune", danger: true },
};

const bursts = new Map(); // user id -> timestamps of dangerous actions
const stripped = new Set();

async function onAudit(entry, guild) {
  const info = WATCH[entry.action];
  if (!info || !entry.executorId) return;
  const me = guild.members.me;
  if (entry.executorId === me.id) return;                     // our own actions
  if (sec.trustedBotIds.includes(entry.executorId)) return;   // Pixel Mod and other trusted bots log themselves
  const actor = await guild.members.fetch(entry.executorId).catch(() => null);
  if (actor && isServerOwner(actor)) return;

  const id = entry.targetId;
  const target = !id ? ""
    : entry.targetType === "Channel" ? `#${entry.target?.name ?? id}`
    : entry.targetType === "Role" ? `role ${entry.target?.name ?? id}`
    : `<@${id}>`;
  const isBot = actor?.user.bot;
  await log(guild, actor, `👁️ ${info.label} outside Pixel Mod`,
    `${isBot ? "A bot" : "Someone"} did this directly, not through Pixel Mod.\n**target:** ${target || "n/a"}${entry.reason ? `\n**reason:** ${entry.reason}` : ""}`,
    info.danger ? 0xe67e22 : 0x95a5a6);

  if (!info.danger || !actor || stripped.has(actor.id)) return;
  const now = Date.now();
  const list = (bursts.get(actor.id) || []).filter(t => now - t < sec.burstWindowMinutes * 6e4);
  list.push(now);
  bursts.set(actor.id, list);
  if (list.length <= sec.burstLimit) return;

  // too many dangerous actions too fast
  let removed = [];
  if (sec.autoStrip) {
    const roles = actor.roles.cache.filter(r => r.id !== guild.id && !r.managed && r.position < me.roles.highest.position);
    try { await actor.roles.remove(roles, "Pixel Security: too many dangerous actions"); removed = roles.map(r => r.name); stripped.add(actor.id); }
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

const COMMANDS = ["lockdown", "unlockdown", "modlist", "securitystatus"];
client.on("messageCreate", async (msg) => {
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
