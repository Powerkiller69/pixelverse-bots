// Shared helpers for Pixel Mod and Pixel Security:
// reading .env and config.json, the single-instance lock, rank checks and mod-log posting.

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EmbedBuilder, PermissionFlagsBits } from "discord.js";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Permissions that make a role a staff role. Handing one out is how a server gets taken over.
export const DANGEROUS = [
  PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles,
  PermissionFlagsBits.ManageChannels, PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers,
  PermissionFlagsBits.ManageWebhooks, PermissionFlagsBits.MentionEveryone, PermissionFlagsBits.ModerateMembers,
];
export const dangerousIn = (bits) => DANGEROUS.filter(p => (BigInt(bits ?? 0) & p) === p);

// ---------- .env ----------
export function loadEnv() {
  const env = {};
  try {
    for (const line of readFileSync(join(ROOT, ".env"), "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  return (key) => process.env[key] || env[key];
}

// ---------- config.json ----------
const DEFAULTS = {
  guildId: "",
  ownerRoleId: "",
  staffRoleIds: [],
  banUserIds: [],
  banRoleIds: [],
  logChannelId: "",
  logChannelIds: [],
  purgeAllBlockedChannelIds: [],
  purgeAllInPlaceChannelIds: [],
  warnLimit: 3,
  warnExpireDays: 30,
  autoMuteMinutes: 60,
  defaultTimeoutMinutes: 10,
  heavyLimit: 5,
  heavyWindowMinutes: 10,
  security: {
    trustedBotIds: [],
    burstLimit: 3,
    burstWindowMinutes: 5,
    autoStrip: true,
    kickUnapprovedBots: true,
    allowedBotIds: [],
    revertEscalation: true,
    lockdownSkipChannelIds: [],
  },
};

export function loadConfig() {
  const file = join(ROOT, "config.json");
  if (!existsSync(file)) {
    console.error("config.json missing. Copy config.example.json to config.json and fill in your server's ids.");
    process.exit(1);
  }
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { console.error("config.json is not valid JSON: " + e.message); process.exit(1); }
  const cfg = { ...DEFAULTS, ...raw, security: { ...DEFAULTS.security, ...(raw.security || {}) } };
  const missing = ["guildId", "logChannelId"].filter(k => !cfg[k]);
  if (!cfg.staffRoleIds.length) missing.push("staffRoleIds");
  if (missing.length) { console.error("config.json is missing: " + missing.join(", ")); process.exit(1); }
  return cfg;
}

// ---------- json storage ----------
// Saved data (warns, cases, lockdown) lives in the data folder, not next to the code,
// so uploading a new version of the bots never overwrites it. Set DATA_DIR in .env to
// keep it somewhere else. Files from older versions, saved next to the code, are moved here.
export function dataDir() {
  const dir = resolve(ROOT, loadEnv()("DATA_DIR") || "data");
  mkdirSync(dir, { recursive: true });
  return dir;
}
export function store(name, fallback) {
  const dir = dataDir();
  const file = join(dir, name);
  const old = join(ROOT, name);
  if (!existsSync(file) && existsSync(old)) { try { renameSync(old, file); } catch {} }
  let data = fallback;
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch {}
  return {
    get: () => data,
    // write a temp file first, so a crash mid-write can't leave a half-written file
    set: (d) => { data = d; writeFileSync(file + ".tmp", JSON.stringify(d, null, 2)); renameSync(file + ".tmp", file); },
  };
}

// ---------- single instance lock ----------
export function singleInstance(name) {
  const lock = join(ROOT, `.${name}.pid`);
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    try { if (pid && pid !== process.pid) { process.kill(pid, 0); console.log(`${name} already running`); process.exit(0); } } catch {}
  }
  writeFileSync(lock, String(process.pid));
}

// ---------- ranks ----------
export function ranks(cfg) {
  const top = (m) => m.roles.highest.position;
  const isOwner = (m) => m.id === m.guild.ownerId || (cfg.ownerRoleId && m.roles.cache.has(cfg.ownerRoleId));
  const isServerOwner = (m) => m.id === m.guild.ownerId;
  const isStaff = (m) => isOwner(m) || cfg.staffRoleIds.some(r => m.roles.cache.has(r));
  const canBan = (m) => isOwner(m) || cfg.banUserIds.includes(m.id) || cfg.banRoleIds.some(r => m.roles.cache.has(r));
  // can `actor` act on `target`? Nobody but the server owner touches the owner or the owner role.
  function canTouch(actor, target, { allowSelf = false } = {}) {
    if (target.id === actor.id) return allowSelf;
    if (isServerOwner(actor)) return true;
    if (target.id === actor.guild.ownerId) return false;
    if (cfg.ownerRoleId && target.roles.cache.has(cfg.ownerRoleId)) return false;
    return top(target) < top(actor);
  }
  return { top, isOwner, isServerOwner, isStaff, canBan, canTouch };
}

// ---------- mod-log ----------
export function logger(cfg, botName) {
  return async function log(guild, actor, action, text, color = 0x3498db) {
    try {
      const ch = await guild.channels.fetch(cfg.logChannelId);
      const by = actor ? `\n**by** ${actor} (${actor.user?.tag ?? actor.tag ?? actor.id})` : "";
      await ch.send({ embeds: [new EmbedBuilder().setColor(color).setTitle(action)
        .setDescription(`${text}${by}`).setFooter({ text: botName }).setTimestamp()] });
    } catch {}
  };
}

export function parseDuration(s) {
  const m = /^(\d+)\s*(s|sec|m|min|h|hr|d|day|w)?s?$/i.exec(s || "");
  if (!m) return null;
  const unit = (m[2] || "m").toLowerCase()[0];
  const ms = Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[unit];
  return Math.min(ms, 28 * 864e5); // Discord's longest timeout is 28 days
}
export const fmt = (ms) => ms >= 864e5 ? `${Math.round(ms / 864e5)}d` : ms >= 36e5 ? `${Math.round(ms / 36e5)}h`
  : ms >= 6e4 ? `${Math.round(ms / 6e4)}m` : `${Math.round(ms / 1e3)}s`;

export const userIdOf = (tok) => (/^<@!?(\d{17,20})>$/.exec(tok) || /^(\d{17,20})$/.exec(tok) || [])[1];
export const channelIdOf = (tok) => (/^<#(\d{17,20})>$/.exec(tok) || [])[1];
export const roleIdOf = (tok) => (/^<@&(\d{17,20})>$/.exec(tok) || [])[1];
