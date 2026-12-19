#!/usr/bin/env node
// Pixel Mod: the bot every mod uses.
// No prefix and no slash commands. A mod types a plain message like
//   ban @user spamming      move @user General      purge 20
// and the bot acts. It only reacts when ALL of these are true:
//   1. the sender is staff (a role in staffRoleIds, the owner role, or the server owner)
//   2. the first word is a command word
//   3. the message names a real target (an @mention, a user id, a #channel,
//      a voice channel name, or a number for purge/slowmode)
// So "ban that guy lol" does nothing, but "ban @user" works.
//
// Rules for every command:
//   - nobody can act on the server owner or anyone with the owner role
//     (only the server owner's own account can)
//   - normal rank rule: you can only act on people below your top role
//   - ban, unban and softban: only banUserIds, banRoleIds and the owner
//   - every action is logged to the mod-log channel
//   - a mod can do at most heavyLimit bans/kicks per heavyWindowMinutes, so one
//     rogue account can't empty the server
// Settings live in config.json, the token in .env (PIXEL_MOD_TOKEN).

import { Client, GatewayIntentBits, ChannelType, EmbedBuilder } from "discord.js";
import { loadEnv, loadConfig, store, singleInstance, ranks, logger, parseDuration, fmt, userIdOf, channelIdOf, roleIdOf, DANGEROUS } from "./common.mjs";

const getEnv = loadEnv();
const TOKEN = getEnv("PIXEL_MOD_TOKEN");
const cfg = loadConfig();

const GUILD_ID = cfg.guildId;
const OWNER_ROLE = cfg.ownerRoleId;
const WARN_LIMIT = cfg.warnLimit;
const WARN_EXPIRE_MS = cfg.warnExpireDays * 864e5; // 0 = warns never expire
const AUTO_MUTE_MS = cfg.autoMuteMinutes * 6e4;
const DEFAULT_TIMEOUT_MS = cfg.defaultTimeoutMinutes * 6e4;
const HEAVY_LIMIT = cfg.heavyLimit;
const HEAVY_WINDOW = cfg.heavyWindowMinutes * 6e4;
const { top, isOwner, isStaff, canBan, canTouch } = ranks(cfg);
const log = logger(cfg, "Pixel Mod");

// Roles with any DANGEROUS permission can only be handed out by the owner with "role add".

// ---------- saved data (in the data folder, kept across updates) ----------
const warnStore = store("warns.json", {});
const warns = warnStore.get();
const saveWarns = () => warnStore.set(warns);
// warns younger than warnExpireDays; older ones stay saved and show in modlogs
const activeWarns = (id) => (warns[id] || []).filter(w => !WARN_EXPIRE_MS || Date.now() - w.at < WARN_EXPIRE_MS);

// every mod action on a member gets a case number, so "modlogs @user" can show their history
const caseStore = store("cases.json", { next: 1, list: [] });
const cases = caseStore.get();
function addCase(type, userId, actor, reason, extra) {
  const c = { id: cases.next++, type, user: userId, by: actor?.id ?? null, reason, at: Date.now(), ...(extra ? { extra } : {}) };
  cases.list.push(c);
  caseStore.set(cases);
  return c.id;
}

// the kick/ban rate limit is saved too, so restarting the bot doesn't reset it
const heavyStore = store("heavy.json", {});
const heavy = heavyStore.get();
function heavyOk(actor) {
  if (isOwner(actor)) return true;
  const now = Date.now();
  const list = (heavy[actor.id] || []).filter(t => now - t < HEAVY_WINDOW);
  if (list.length >= HEAVY_LIMIT) { heavy[actor.id] = list; heavyStore.set(heavy); return false; }
  list.push(now);
  heavy[actor.id] = list;
  heavyStore.set(heavy);
  return true;
}

const plain = (s) => s.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ").trim();
const isVoice = (c) => c && (c.type === ChannelType.GuildVoice || c.type === ChannelType.GuildStageVoice);

// voice channel from a <#mention> or its name ("General", "gaming 1", "chill zone")
function findVoice(guild, text) {
  if (!text) return null;
  const id = channelIdOf(text.trim());
  if (id) { const c = guild.channels.cache.get(id); return isVoice(c) ? c : null; }
  const want = plain(text);
  if (!want) return null;
  const vcs = guild.channels.cache.filter(isVoice);
  return vcs.find(c => plain(c.name) === want) || vcs.find(c => plain(c.name).startsWith(want)) || null;
}
function findText(guild, tok) {
  const id = channelIdOf(tok || "");
  const c = id && guild.channels.cache.get(id);
  return c && c.isTextBased() && !isVoice(c) ? c : null;
}

// ---------- commands ----------
// Each command returns undefined (= "not a real command, stay quiet") when
// the target is missing, so normal chat never triggers anything.
const HELP = [
  "**Pixel Mod commands** (no prefix, just type them)",
  "**Voice:** `move @user <vc>` · `moveall <vc> to <vc>` · `moverole @role <vc>` · `disconnect @user` · `disconnectall <vc>` · `vcmute @user` · `vcunmute @user`",
  "**Members:** `warn @user reason` · `warnings @user` · `unwarn @user 2` · `clearwarns @user` · `modlogs @user` · `timeout @user 10m reason` · `untimeout @user` · `kick @user reason` · `nick @user new name` · `userinfo @user`",
  "**Bans** (ban list and owner only): `ban @user reason` · `unban <user id>` · `softban @user reason`",
  "**Channels:** `purge 20` · `purge 20 @user` · `purge all` (ban list, asks to confirm) · `lock #channel` · `unlock #channel` · `slowmode 10s #channel` · `slowmode off`",
  "**Roles:** `role add @user @role` · `role remove @user @role`",
  `${WARN_LIMIT} warns = auto-mute for ${fmt(AUTO_MUTE_MS)}.${WARN_EXPIRE_MS ? ` Warns expire after ${cfg.warnExpireDays} days.` : ""} Nobody can act on the owner or the owner role.`,
].join("\n");

const ALIASES = { dc: "disconnect", dcall: "disconnectall", mute: "timeout", unmute: "untimeout", whois: "userinfo", clear: "purge", warns: "warnings", history: "modlogs", delwarn: "unwarn" };

// Log channels are never purged: the mod-log, anything in logChannelIds or
// purgeAllBlockedChannelIds, and any channel whose name has "log" or "logs"
// as a word (mod-logs, security-logs, bot-logs, wick-modlogs...).
const LOG_NAME = /(?<![a-z])(mod)?logs?(?![a-z])/i;
const isLogChannel = (ch) => ch.id === cfg.logChannelId
  || (cfg.logChannelIds || []).includes(ch.id)
  || (cfg.purgeAllBlockedChannelIds || []).includes(ch.id)
  || LOG_NAME.test(ch.name || "");

// "purge all": wipe every message in the channel it's typed in.
// Ban-list only, and the mod has to type "confirm purge" within 30 seconds.
// Normal channels are cloned (same name, topic, permissions, slowmode, category
// and position) and the old one deleted, which also clears messages older than
// 14 days that Discord won't bulk-delete. Channels Discord won't let a bot
// delete (rules, community updates) and channels in purgeAllInPlaceChannelIds
// are cleared message by message instead.
const purgeAllBusy = new Set();
async function purgeAll(msg, actor) {
  const g = msg.guild;
  const ch = msg.channel;
  const say = (t) => msg.reply({ content: t, allowedMentions: { repliedUser: false, parse: [] } });
  if (!canBan(actor)) return say("only the owner and the ban list can use `purge all`"), true;
  if (![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(ch.type)) return say("`purge all` only works in normal text channels"), true;
  if (isLogChannel(ch)) return say("log channels can't be purged"), true;
  if (purgeAllBusy.has(ch.id)) return say("already clearing this channel"), true;

  const inPlace = ch.id === g.rulesChannelId || ch.id === g.publicUpdatesChannelId || (cfg.purgeAllInPlaceChannelIds || []).includes(ch.id);
  await say(`⚠️ This deletes **every message** in ${ch}${inPlace ? "" : ". The channel gets remade with the same settings, so pins, webhooks and other bots' links to it are lost"}.\nType \`confirm purge\` within 30 seconds to go ahead.`);
  const got = await ch.awaitMessages({ filter: m => m.author.id === actor.id && m.content.trim().toLowerCase() === "confirm purge", max: 1, time: 30000 }).catch(() => null);
  if (!got?.size) return say("`purge all` cancelled"), true;
  // counts against the same rate limit as kicks and bans, so one rogue
  // account can't wipe channel after channel (the owner is exempt)
  if (!heavyOk(actor)) return say(`slow down: max ${HEAVY_LIMIT} kicks, bans and purge alls per ${fmt(HEAVY_WINDOW)}`), true;

  purgeAllBusy.add(ch.id);
  const tag = `purge all by ${actor.user.tag}`;
  try {
    if (!inPlace) {
      const fresh = await ch.clone({ reason: tag });
      await fresh.setPosition(ch.rawPosition).catch(() => {});
      if (g.systemChannelId === ch.id) await g.setSystemChannel(fresh, tag).catch(() => {});
      await ch.delete(tag);
      const caseId = addCase("purge all", null, actor, `#${ch.name}`);
      await log(g, actor, "purge all", `case #${caseId}: cleared every message in #${ch.name} (channel remade as ${fresh})`, 0x992d22);
      await fresh.send(`🧹 channel cleared by ${actor}`).catch(() => {});
      return true;
    }
    // in place: bulk-delete recent messages, delete older ones one by one
    let recent = 0, old = 0;
    for (;;) {
      const batch = await ch.messages.fetch({ limit: 100 });
      if (!batch.size) break;
      const cutoff = Date.now() - 14 * 864e5 + 60e3;
      const young = batch.filter(m => m.createdTimestamp > cutoff);
      const before = recent + old;
      if (young.size) recent += (await ch.bulkDelete(young, true).catch(() => ({ size: 0 }))).size;
      for (const m of batch.filter(m => m.createdTimestamp <= cutoff).values()) {
        await m.delete().then(() => old++).catch(() => {});
      }
      if (recent + old === before) break; // nothing in this batch could be deleted, stop
    }
    const caseId = addCase("purge all", null, actor, `#${ch.name}`);
    await log(g, actor, "purge all", `case #${caseId}: cleared ${ch} in place, ${recent + old} messages deleted`, 0x992d22);
    const note = await ch.send(`🧹 cleared ${recent + old} messages`).catch(() => null);
    if (note) setTimeout(() => note.delete().catch(() => {}), 5000);
    return true;
  } finally {
    purgeAllBusy.delete(ch.id);
  }
}

async function run(msg, actor, word, args, rest) {
  const g = msg.guild;
  const me = g.members.me;
  const say = (t) => msg.reply({ content: t, allowedMentions: { repliedUser: false, parse: [] } });

  // resolve the first argument as a member; undefined if it isn't one
  const member = async () => {
    const id = userIdOf(args[0] || "");
    if (!id) return undefined;
    return (await g.members.fetch(id).catch(() => null)) || null;
  };
  const guard = (t, verb, opts) => {
    if (!t) { say("can't find that member"); return false; }
    if (!canTouch(actor, t, opts)) { say(`you can't ${verb} ${t}, they're protected`); return false; }
    return true;
  };
  const reasonFrom = (i) => args.slice(i).join(" ").trim() || "no reason given";
  const tag = `by ${actor.user.tag}`;

  // ---- voice ----
  const voiceOne = async (verb, fn) => {
    const t = await member(); if (t === undefined) return;
    if (!guard(t, verb, { allowSelf: true })) return true;
    if (!t.voice.channelId) return say(`${t} isn't in voice`), true;
    await fn(t);
    await log(g, actor, "voice", `${verb} ${t}`);
    return say(`done: ${verb} ${t}`), true;
  };
  const voiceMany = async (verb, members, fn) => {
    let ok = 0; const skipped = [];
    for (const t of members) {
      if (!canTouch(actor, t, { allowSelf: true })) { skipped.push(t.displayName); continue; }
      try { await fn(t); ok++; } catch { skipped.push(t.displayName); }
    }
    await log(g, actor, "voice", `${verb}: ${ok} people${skipped.length ? `, skipped ${skipped.join(", ")}` : ""}`);
    return say(`done, ${ok} people${skipped.length ? `. skipped (protected): ${skipped.join(", ")}` : ""}`), true;
  };

  switch (word) {
    case "modhelp":
      return say(HELP), true;

    case "move": {
      const to = findVoice(g, args.slice(1).join(" "));
      if (!to) return;
      return voiceOne(`moved to ${to}:`, t => t.voice.setChannel(to.id, `move ${tag}`));
    }
    case "moveall": {
      // "moveall #from #to" or "moveall Gaming 1 to General"
      let from, to;
      const ids = [...rest.matchAll(/<#(\d{17,20})>/g)].map(m => m[1]);
      if (ids.length >= 2) { from = findVoice(g, `<#${ids[0]}>`); to = findVoice(g, `<#${ids[1]}>`); }
      else {
        const parts = rest.split(/\s+to\s+/i);
        if (parts.length === 2) { from = findVoice(g, parts[0]); to = findVoice(g, parts[1]); }
      }
      if (!from || !to) return;
      return voiceMany(`moveall ${from} → ${to}`, [...from.members.values()], t => t.voice.setChannel(to.id, `moveall ${tag}`));
    }
    case "moverole": {
      const rid = roleIdOf(args[0] || ""); const to = findVoice(g, args.slice(1).join(" "));
      if (!rid || !to) return;
      const list = g.voiceStates.cache.filter(v => v.channelId && v.channelId !== to.id && v.member?.roles.cache.has(rid)).map(v => v.member);
      return voiceMany(`moverole <@&${rid}> → ${to}`, list, t => t.voice.setChannel(to.id, `moverole ${tag}`));
    }
    case "disconnect":
      return voiceOne("disconnected", t => t.voice.disconnect(tag));
    case "disconnectall": {
      const ch = findVoice(g, rest);
      if (!ch) return;
      return voiceMany(`disconnectall ${ch}`, [...ch.members.values()], t => t.voice.disconnect(tag));
    }
    case "vcmute":
      return voiceOne("vc muted", t => t.voice.setMute(true, tag));
    case "vcunmute":
      return voiceOne("vc unmuted", t => t.voice.setMute(false, tag));

    // ---- members ----
    case "warn": {
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "warn")) return true;
      const reason = reasonFrom(1);
      const caseId = addCase("warn", t.id, actor, reason);
      (warns[t.id] ||= []).push({ by: actor.id, reason, at: Date.now(), case: caseId });
      saveWarns();
      const n = activeWarns(t.id).length;
      let extra = "";
      if (n % WARN_LIMIT === 0) {
        if (t.moderatable) {
          await t.timeout(AUTO_MUTE_MS, `auto-mute after ${n} warns`);
          addCase("timeout", t.id, actor, `auto-mute after ${n} warns`, fmt(AUTO_MUTE_MS));
          extra = ` That's ${n} warns, so they're muted for ${fmt(AUTO_MUTE_MS)}.`;
        }
        else extra = ` That's ${n} warns, but I can't mute them (missing permission or role too low).`;
      }
      t.send(`you were warned in **${g.name}**: ${reason}`).catch(() => {});
      await log(g, actor, `warn · case #${caseId}`, `${t} warned (${n} active): ${reason}${extra}`, 0xf1c40f);
      return say(`warned ${t} (${n} active, case #${caseId}).${extra}`), true;
    }
    case "warnings": {
      const t = await member(); if (t === undefined) return;
      if (!t) return say("can't find that member"), true;
      const list = activeWarns(t.id);
      const expired = (warns[t.id] || []).length - list.length;
      const note = expired ? `\n(${expired} older warn(s) expired, see \`modlogs\`)` : "";
      if (!list.length) return say(`${t} has no active warns${note}`), true;
      const start = Math.max(0, list.length - 10);
      return say(`${t} has ${list.length} active warn(s):\n` + list.slice(start).map((w, i) => `${start + i + 1}. ${w.reason} (by <@${w.by}>, <t:${Math.floor(w.at / 1000)}:R>)`).join("\n") + note), true;
    }
    case "unwarn": {
      // "unwarn @user 2" removes warn number 2 from "warnings @user"; "unwarn @user" removes the latest
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "remove a warn from")) return true;
      const list = activeWarns(t.id);
      if (!list.length) return say(`${t} has no active warns`), true;
      const n = args[1] ? Number(args[1]) : list.length;
      if (!Number.isInteger(n) || n < 1 || n > list.length) return say(`pick a number from 1 to ${list.length} (see \`warnings ${t}\`)`), true;
      const w = list[n - 1];
      warns[t.id] = warns[t.id].filter(x => x !== w);
      if (!warns[t.id].length) delete warns[t.id];
      saveWarns();
      const reason = reasonFrom(2);
      const caseId = addCase("unwarn", t.id, actor, reason, `removed: ${w.reason}`);
      await log(g, actor, `unwarn · case #${caseId}`, `removed warn ${n} from ${t} ("${w.reason}"): ${reason}`, 0x2ecc71);
      return say(`removed warn ${n} from ${t} ("${w.reason}")`), true;
    }
    case "modlogs": {
      // works with a mention or a plain user id, so you can look up people who were banned
      const id = userIdOf(args[0] || ""); if (!id) return;
      const list = cases.list.filter(c => c.user === id);
      if (!list.length) return say(`no cases for <@${id}>`), true;
      const lines = list.slice(-15).reverse().map(c =>
        `**#${c.id} ${c.type}**${c.extra ? ` (${c.extra})` : ""} · ${c.reason} · by ${c.by ? `<@${c.by}>` : "system"} · <t:${Math.floor(c.at / 1000)}:R>`);
      const e = new EmbedBuilder().setColor(0x3498db).setTitle(`Mod history (${list.length} case${list.length === 1 ? "" : "s"})`)
        .setDescription(`<@${id}>\n\n${lines.join("\n")}`.slice(0, 4000))
        .setFooter({ text: list.length > 15 ? "showing the latest 15" : `active warns: ${activeWarns(id).length}` });
      return msg.reply({ embeds: [e], allowedMentions: { repliedUser: false, parse: [] } }), true;
    }
    case "clearwarns": {
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "clear warns for")) return true;
      delete warns[t.id]; saveWarns();
      const caseId = addCase("clearwarns", t.id, actor, reasonFrom(1));
      await log(g, actor, `clearwarns · case #${caseId}`, `cleared all warns for ${t}`, 0x2ecc71);
      return say(`cleared warns for ${t}`), true;
    }
    case "timeout": {
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "timeout")) return true;
      const d = parseDuration(args[1]);
      const ms = d ?? DEFAULT_TIMEOUT_MS;
      const reason = reasonFrom(d ? 2 : 1);
      if (!t.moderatable) return say(`I can't timeout ${t} (missing permission or my role is too low)`), true;
      await t.timeout(ms, `${reason} (${tag})`);
      const caseId = addCase("timeout", t.id, actor, reason, fmt(ms));
      await log(g, actor, `timeout · case #${caseId}`, `${t} timed out for ${fmt(ms)}: ${reason}`, 0xe67e22);
      return say(`timed out ${t} for ${fmt(ms)}`), true;
    }
    case "untimeout": {
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "untimeout")) return true;
      if (!t.moderatable) return say(`I can't untimeout ${t} (missing permission or my role is too low)`), true;
      await t.timeout(null, tag);
      const caseId = addCase("untimeout", t.id, actor, reasonFrom(1));
      await log(g, actor, `untimeout · case #${caseId}`, `${t} timeout removed`, 0x2ecc71);
      return say(`removed timeout for ${t}`), true;
    }
    case "kick": {
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "kick")) return true;
      if (!t.kickable) return say(`I can't kick ${t} (missing permission or my role is too low)`), true;
      if (!heavyOk(actor)) return say(`slow down: max ${HEAVY_LIMIT} kicks/bans per ${fmt(HEAVY_WINDOW)}`), true;
      const reason = reasonFrom(1);
      await t.send(`you were kicked from **${g.name}**: ${reason}`).catch(() => {});
      await t.kick(`${reason} (${tag})`);
      const caseId = addCase("kick", t.id, actor, reason);
      await log(g, actor, `kick · case #${caseId}`, `${t.user.tag} (${t.id}) kicked: ${reason}`, 0xe74c3c);
      return say(`kicked ${t.user.tag}`), true;
    }
    case "nick": {
      const t = await member(); if (t === undefined) return;
      if (!guard(t, "rename", { allowSelf: true })) return true;
      if (!t.manageable) return say(`I can't rename ${t} (missing permission or my role is too low)`), true;
      const name = args.slice(1).join(" ").slice(0, 32) || null;
      const old = t.displayName;
      await t.setNickname(name, tag);
      await log(g, actor, "nick", `${t}: "${old}" → "${name ?? t.user.username}"`);
      return say(name ? `renamed ${t} to ${name}` : `reset ${t}'s nickname`), true;
    }
    case "userinfo": {
      const t = await member(); if (t === undefined) return;
      if (!t) return say("can't find that member"), true;
      const e = new EmbedBuilder().setColor(t.displayColor || 0x95a5a6).setTitle(t.user.tag).setThumbnail(t.displayAvatarURL())
        .addFields(
          { name: "ID", value: t.id, inline: true },
          { name: "Joined", value: `<t:${Math.floor(t.joinedTimestamp / 1000)}:R>`, inline: true },
          { name: "Account made", value: `<t:${Math.floor(t.user.createdTimestamp / 1000)}:R>`, inline: true },
          { name: "Warns", value: String(activeWarns(t.id).length), inline: true },
          { name: "Cases", value: String(cases.list.filter(c => c.user === t.id).length), inline: true },
          { name: "Timed out", value: t.isCommunicationDisabled() ? `until <t:${Math.floor(t.communicationDisabledUntilTimestamp / 1000)}:R>` : "no", inline: true },
          { name: "Roles", value: t.roles.cache.filter(r => r.id !== g.id).map(r => `${r}`).join(" ").slice(0, 1000) || "none" },
        );
      return msg.reply({ embeds: [e], allowedMentions: { repliedUser: false } }), true;
    }

    // ---- bans ----
    case "ban":
    case "softban": {
      const id = userIdOf(args[0] || ""); if (!id) return;
      if (!canBan(actor)) return say("you're not on the ban list"), true;
      const t = await g.members.fetch(id).catch(() => null);
      if (t && !guard(t, word)) return true;
      if (!t && word === "softban") return say("can't find that member"), true;
      if (id === g.ownerId) return say("nobody can ban the owner"), true;
      if (t && !t.bannable) return say(`I can't ban ${t} (missing permission or my role is too low)`), true;
      if (!heavyOk(actor)) return say(`slow down: max ${HEAVY_LIMIT} kicks/bans per ${fmt(HEAVY_WINDOW)}`), true;
      const reason = reasonFrom(1);
      if (t) await t.send(`you were ${word === "ban" ? "banned" : "kicked"} from **${g.name}**: ${reason}`).catch(() => {});
      await g.members.ban(id, { reason: `${reason} (${tag})`, deleteMessageSeconds: word === "softban" ? 7 * 86400 : 0 });
      if (word === "softban") await g.members.unban(id, `softban ${tag}`);
      const who = t ? `${t.user.tag} (${id})` : `<@${id}> (${id})`;
      const caseId = addCase(word, id, actor, reason);
      await log(g, actor, `${word} · case #${caseId}`, `${who} ${word === "ban" ? "banned" : "softbanned (kicked, last 7 days of messages deleted)"}: ${reason}`, 0x992d22);
      return say(`${word === "ban" ? "banned" : "softbanned"} ${who}`), true;
    }
    case "unban": {
      const id = userIdOf(args[0] || ""); if (!id) return;
      if (!canBan(actor)) return say("you're not on the ban list"), true;
      const ban = await g.bans.fetch(id).catch(() => null);
      if (!ban) return say("that user isn't banned"), true;
      const reason = reasonFrom(1);
      await g.members.unban(id, `${reason} (${tag})`);
      const caseId = addCase("unban", id, actor, reason);
      await log(g, actor, `unban · case #${caseId}`, `${ban.user.tag} (${id}) unbanned: ${reason}`, 0x2ecc71);
      return say(`unbanned ${ban.user.tag}`), true;
    }

    // ---- channels ----
    case "purge": {
      if (args.length === 1 && args[0].toLowerCase() === "all") return purgeAll(msg, actor);
      const n = Number(args[0]);
      if (!Number.isInteger(n) || n < 1) return;
      if (isLogChannel(msg.channel)) return say("log channels can't be purged"), true;
      const count = Math.min(n, 100);
      const uid = userIdOf(args[1] || "");
      await msg.delete().catch(() => {});
      // with a user, look back up to 500 messages to find enough of theirs
      const pick = [];
      let before;
      for (let page = 0; page < (uid ? 5 : 1) && pick.length < count; page++) {
        const batch = await msg.channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
        if (!batch.size) break;
        for (const m of batch.values()) if ((!uid || m.author.id === uid) && m.id !== msg.id && pick.length < count) pick.push(m);
        before = batch.last().id;
      }
      // Discord only bulk-deletes messages younger than 14 days
      const gone = await msg.channel.bulkDelete(pick, true);
      const old = pick.length - gone.size;
      const oldNote = old ? ` (${old} older than 14 days skipped, Discord won't bulk-delete those)` : "";
      await log(g, actor, "purge", `deleted ${gone.size} messages in ${msg.channel}${uid ? ` from <@${uid}>` : ""}${oldNote}`, 0x95a5a6);
      const note = await msg.channel.send(`deleted ${gone.size} messages${oldNote}`).catch(() => null);
      if (note) setTimeout(() => note.delete().catch(() => {}), old ? 8000 : 4000);
      return true;
    }
    case "lock":
    case "unlock": {
      const ch = findText(g, args[0]); if (!ch) return;
      await ch.permissionOverwrites.edit(g.roles.everyone, { SendMessages: word === "lock" ? false : null }, { reason: tag });
      await log(g, actor, word, `${ch} ${word}ed${args[1] ? `: ${reasonFrom(1)}` : ""}`, word === "lock" ? 0xe74c3c : 0x2ecc71);
      return say(`${word}ed ${ch}`), true;
    }
    case "slowmode": {
      // "slowmode 10s", "slowmode 10s #channel", "slowmode off #channel"
      const v = (args[0] || "").toLowerCase();
      const secs = v === "off" || v === "0" ? 0 : (parseDuration(v) ?? -1000) / 1000;
      if (secs < 0) return;
      const ch = findText(g, args[1]) || msg.channel;
      await ch.setRateLimitPerUser(Math.min(secs, 21600), tag);
      await log(g, actor, "slowmode", `${ch} slowmode ${secs ? fmt(secs * 1000) : "off"}`);
      return say(`slowmode in ${ch}: ${secs ? fmt(secs * 1000) : "off"}`), true;
    }

    // ---- roles ----
    case "role": {
      const sub = (args[0] || "").toLowerCase();
      if (sub !== "add" && sub !== "remove") return;
      const uid = userIdOf(args[1] || ""); const rid = roleIdOf(args[2] || "");
      if (!uid || !rid) return;
      const t = await g.members.fetch(uid).catch(() => null);
      if (!guard(t, `change roles for`, { allowSelf: false })) return true;
      const role = g.roles.cache.get(rid);
      if (!role || role.managed) return say("can't use that role"), true;
      if (!isOwner(actor)) {
        if ((OWNER_ROLE && role.id === OWNER_ROLE) || role.position >= top(actor)) return say(`you can't give or take ${role}, it's not below your top role`), true;
        if (sub === "add" && DANGEROUS.some(p => role.permissions.has(p))) return say(`${role} has staff permissions, only the owner can hand it out`), true;
      }
      if (role.position >= top(me)) return say(`I can't manage ${role}, it's above my role`), true;
      if (sub === "add") await t.roles.add(role, tag); else await t.roles.remove(role, tag);
      await log(g, actor, `role ${sub}`, `${role} ${sub === "add" ? "given to" : "removed from"} ${t}`);
      return say(`${sub === "add" ? "gave" : "removed"} ${role} ${sub === "add" ? "to" : "from"} ${t}`), true;
    }
  }
}

// ---------- startup ----------
if (!TOKEN) { console.error("PIXEL_MOD_TOKEN missing in .env"); process.exit(1); }

singleInstance("pixel-mod");

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent, // must be switched on in the developer portal
  ],
});

client.once("ready", async () => {
  const guild = await client.guilds.fetch(GUILD_ID);
  await guild.commands.set([]); // remove the old slash commands, mods use plain text now
  await guild.channels.fetch();
  console.log(`Pixel Mod ready as ${client.user.tag} (no-prefix commands)`);
});

client.on("messageCreate", async (msg) => {
  if (msg.author.bot || msg.guildId !== GUILD_ID || !msg.content) return;
  const content = msg.content.trim();
  const [first, ...args] = content.split(/\s+/);
  let word = first.toLowerCase();
  word = ALIASES[word] || word;
  const KNOWN = ["modhelp", "move", "moveall", "moverole", "disconnect", "disconnectall", "vcmute", "vcunmute",
    "warn", "warnings", "unwarn", "clearwarns", "modlogs", "timeout", "untimeout", "kick", "nick", "userinfo",
    "ban", "softban", "unban", "purge", "lock", "unlock", "slowmode", "role"];
  if (!KNOWN.includes(word)) return;
  if (word === "modhelp" && args.length) return;

  const actor = msg.member || await msg.guild.members.fetch(msg.author.id).catch(() => null);
  if (!actor || !isStaff(actor)) return; // non-mods: ignore silently

  const rest = content.slice(first.length).trim();
  try {
    await run(msg, actor, word, args, rest);
  } catch (e) {
    msg.reply({ content: "something broke: " + (e.message || e), allowedMentions: { repliedUser: false } }).catch(() => {});
  }
});

process.on("unhandledRejection", e => console.error(e));
client.login(TOKEN);
