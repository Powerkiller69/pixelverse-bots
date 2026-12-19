# Pixelverse Bots

Two free Discord moderation bots that work together:

- **Pixel Mod** is the bot every mod uses. Mods type plain commands with **no prefix and no slash**, like `ban @user spamming` or `move @user General`.
- **Pixel Security** is the guard behind it. It watches the audit log, catches actions that skip Pixel Mod, stops a rogue staff member who goes on a ban or delete spree, and gives the owner a one-word server lockdown.

They're built to sit alongside anti-nuke bots like Wick or Security Bot, not replace them. Use those as your last line of defence.

---

## How no-prefix commands stay safe

Pixel Mod only acts when **all three** of these are true:

1. The sender is staff (a role in `staffRoleIds`, the owner role, or the server owner).
2. The message starts with a command word.
3. The message names a real target: an @mention, a user ID, a #channel, a voice channel name, or a number for `purge` and `slowmode`.

So a mod saying "ban that guy lol" does nothing, but `ban @user` works. Non-staff are ignored silently.

## Rules built into every command

- Nobody can act on the server owner or anyone with the owner role. Only the server owner's own account can.
- Normal rank rule: you can only act on people whose top role is below yours.
- `ban`, `unban` and `softban` only work for people in `banUserIds`, roles in `banRoleIds`, and the owner.
- A mod can do at most `heavyLimit` kicks, bans and `purge all`s per `heavyWindowMinutes` (5 per 10 minutes by default).
- `role add` can't hand out roles with staff permissions (Administrator, Ban, Kick, Manage Roles and so on). Only the owner can.
- Every action is posted to your mod-log channel.

---

## Pixel Mod commands

| Command | What it does |
|---|---|
| `modhelp` | Shows the command list |
| **Voice** | |
| `move @user <vc>` | Move one person. `<vc>` is a #mention or a name like `General` or `gaming 1` |
| `moveall <vc> to <vc>` | Move everyone from one voice channel to another |
| `moverole @role <vc>` | Move everyone in voice who has that role |
| `disconnect @user` (or `dc`) | Kick someone out of voice |
| `disconnectall <vc>` | Empty a voice channel |
| `vcmute @user` / `vcunmute @user` | Server-mute or unmute in voice |
| **Members** | |
| `warn @user reason` | Warn someone. Every 3rd active warn mutes them for an hour. Warns expire after 30 days |
| `warnings @user` (or `warns`) | List their active warns, numbered |
| `unwarn @user 2` (or `delwarn`) | Remove warn number 2. Leave the number out to remove the latest |
| `clearwarns @user` | Wipe their warns |
| `modlogs @user` (or `history`) | Their full history: every warn, timeout, kick and ban with case numbers. Works with a user ID for people who left |
| `timeout @user 10m reason` (or `mute`) | Time out. Units: s, m, h, d, w. Defaults to 10m |
| `untimeout @user` (or `unmute`) | Remove a timeout |
| `kick @user reason` | Kick |
| `nick @user new name` | Change a nickname. Leave the name out to reset it |
| `userinfo @user` (or `whois`) | Account age, join date, roles, warns |
| **Bans** (ban list only) | |
| `ban @user reason` | Ban. Works with a user ID too, even if they've left |
| `softban @user reason` | Ban and unban at once, which kicks them and deletes their last 7 days of messages |
| `unban <user id>` | Unban |
| **Channels** (never in log channels) | |
| `purge 20` (or `clear`) | Delete the last 20 messages (max 100, newer than 14 days) |
| `purge 20 @user` | Delete that person's last 20 messages, looking back up to 500 messages |
| `purge all` (ban list only) | Delete **every** message in the channel. You must type `confirm purge` within 30 seconds. The channel is remade with the same name, topic, permissions, slowmode and spot, so even messages older than 14 days go. Pins, webhooks and other bots' links to the channel are lost. Log channels can't be purged |
| `lock #channel` / `unlock #channel` | Stop or allow @everyone sending messages there |
| `slowmode 10s` / `slowmode 10s #channel` / `slowmode off` | Set slowmode |
| **Roles** | |
| `role add @user @role` / `role remove @user @role` | Give or take a role |

## Pixel Security commands (owner only)

| Command | What it does |
|---|---|
| `lockdown reason` | Stops @everyone sending messages in every text channel |
| `unlockdown` | Puts every channel back exactly how it was |
| `modlist` | Lists staff and who can ban |
| `securitystatus` | Shows its settings and whether it has the rights it needs |

What it does on its own:

- **Audit-log watch.** Bans, kicks, unbans, timeouts, role changes, channel or role deletes, new bots and new webhooks done by a person (not through Pixel Mod) are posted to the mod-log.
- **Rogue staff stop.** If one person does more than `burstLimit` dangerous actions (ban, kick, channel delete, role delete, bot add, webhook create, prune, handing out staff permissions) in `burstWindowMinutes`, Pixel Security removes their roles and pings the owner. A bot can't lose its own role, so a rogue bot is kicked instead. Set `autoStrip` to `false` to only alert.
- **Unapproved bots kicked.** A bot added by anyone but the owner is kicked at once, unless its ID is in `allowedBotIds` or `trustedBotIds`.
- **Staff permissions taken back.** If anyone but the owner or a trusted bot gives someone a role with staff permissions (Administrator, Ban, Kick, Manage Roles, Manage Channels, Manage Server, Manage Webhooks, Mention Everyone, Timeout), edits a role to gain them, or creates a role with them, Pixel Security undoes it.
- **Webhook spam stopped.** A webhook that pings @everyone or @here 3 times in a minute is deleted.
- **Less noise.** Nickname changes, and normal roles handed out by bots (reaction roles, level roles), aren't logged.

---

## Setup

You need [Node.js](https://nodejs.org) 18 or newer, and a Discord server where you're the owner.

### 1. Make the two bots

Do this twice, once for **Pixel Mod** and once for **Pixel Security**.

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) and click **New Application**.
2. Open **Bot**, click **Reset Token**, and copy the token somewhere safe. **Never share it, post it or commit it.** Anyone with it controls the bot.
3. On the same page, under **Privileged Gateway Intents**, switch on:
   - Pixel Mod: **Message Content Intent**
   - Pixel Security: **Message Content Intent** and **Server Members Intent**
4. Open **OAuth2 → URL Generator**, tick `bot`, then pick permissions:
   - Pixel Mod: Kick Members, Ban Members, Moderate Members, Manage Messages, Manage Channels, Manage Roles, Manage Nicknames, Move Members, Mute Members, View Channels, Send Messages, Embed Links, Read Message History
   - Pixel Security: Administrator
5. Open the generated link and add the bot to your server.

### 2. Put the roles in the right order

In **Server Settings → Roles**, drag the bots' roles up. A bot can't act on anyone whose role is above its own.

```
Owner role
Pixel Security
Pixel Mod
Admin
Moderator
...everyone else
```

### 3. Get the code and install

```bash
git clone https://github.com/Powerkiller69/pixelverse-bots.git
cd pixelverse-bots
npm install
```

### 4. Add your tokens

Copy `.env.example` to `.env` and paste in both tokens:

```
PIXEL_MOD_TOKEN=paste-pixel-mod-token-here
PIXEL_SECURITY_TOKEN=paste-pixel-security-token-here
```

`.env` is in `.gitignore`, so it never gets uploaded.

### 5. Fill in your server's settings

Copy `config.example.json` to `config.json`. To copy IDs, turn on **Developer Mode** in Discord (User Settings → Advanced), then right-click a server, role, channel or user and pick **Copy ID**.

| Setting | What to put |
|---|---|
| `guildId` | Your server ID |
| `ownerRoleId` | Your owner role. Nobody can act on people with it. Leave `""` if you don't have one |
| `staffRoleIds` | Roles that can use Pixel Mod, such as Moderator and Admin |
| `banUserIds` | Extra people allowed to ban, by user ID |
| `banRoleIds` | Roles allowed to ban, such as Admin |
| `logChannelId` | Your private mod-log channel |
| `logChannelIds` | Extra log channels. Neither `purge` nor `purge all` works in a log channel: the mod-log, these, and any channel with "log" or "logs" in its name |
| `purgeAllBlockedChannelIds` | Channels `purge all` must never touch |
| `purgeAllInPlaceChannelIds` | Channels `purge all` clears message by message instead of remaking, for channels other bots point at. Slower for old messages. Rules and community-updates channels are always done this way |
| `warnLimit` | Warns before an auto-mute (default 3) |
| `warnExpireDays` | Days before a warn stops counting (default 30, `0` = never). Expired warns still show in `modlogs` |
| `autoMuteMinutes` | Auto-mute length (default 60) |
| `defaultTimeoutMinutes` | Timeout length when no time is given (default 10) |
| `heavyLimit`, `heavyWindowMinutes` | Max kicks and bans per mod in that window (default 5 in 10) |
| `security.trustedBotIds` | Bots Pixel Security shouldn't report or block. Put Pixel Mod's user ID here, since it logs its own actions, plus your anti-nuke bot (Wick, Security Bot) |
| `security.kickUnapprovedBots` | `true` kicks any bot added by someone other than the owner (default `true`) |
| `security.allowedBotIds` | Bots a non-owner may add without them being kicked |
| `security.revertEscalation` | `true` undoes staff permissions handed out by anyone but the owner (default `true`) |
| `security.burstLimit`, `security.burstWindowMinutes` | Dangerous actions allowed before someone is stopped (default more than 3 in 5 minutes) |
| `security.autoStrip` | `true` removes the rogue person's roles, `false` only alerts |
| `security.lockdownSkipChannelIds` | Channels `lockdown` should leave alone. The mod-log is always skipped |

### 6. Start them

Start both at once:

```bash
npm start
```

Or run each on its own:

```bash
npm run mod        # starts Pixel Mod
npm run security   # starts Pixel Security
```

`npm start` only starts the bots whose token is in `.env`, so you can run just one of them.

You should see `Pixel Mod ready as ...` and `Pixel Security ready as ...`. Type `modhelp` in your server as a mod to test it.

---

## Hosting 24/7 (Wispbyte or any Node host)

Your PC has to stay on for the bots to stay online. A free host like [Wispbyte](https://wispbyte.com) runs them for you. Both bots fit in one small Node.js server. On Wispbyte or any similar panel:

1. Create a **Node.js** server.
2. Upload the project files, without `node_modules` or the `.git` folder.
3. Upload your `config.json` and your `.env` with both tokens (or add `PIXEL_MOD_TOKEN` and `PIXEL_SECURITY_TOKEN` as environment variables if the panel has that).
4. Set the startup or main file to `index.js` if the panel asks. It starts both bots and restarts one if it crashes.
5. Start the server and check the console for both `ready` lines.

The panel's file manager is private to you, so `.env` is safe there. Just never put it in a public repo.

Warns, mod cases, the kick/ban rate limit and the lockdown state are saved in the `data` folder. Uploading a new version never overwrites it, so you can update the bots without losing warns. **Don't delete the `data` folder when you update.** To keep it somewhere else, set `DATA_DIR` in `.env`. If you're updating from an older version, its `warns.json` is moved into `data` on the first start. Copy the `data` folder if you move hosts.

## Working with Wick, Security Bot and other anti-nuke bots

Bots can't run each other's commands, but they can still work together:

- Add Pixel Mod and Pixel Security to your anti-nuke bot's **whitelist or trusted list**, so normal mod work isn't blocked. Keep its limits on, so a mass ban still gets stopped even if it comes through our bots.
- Anti-nuke bots read the same audit log, so they see every action Pixel Mod takes.
- Point everyone's logs at channels next to each other so staff see the full picture.

## Troubleshooting

- **Pixel Mod doesn't respond at all:** Message Content Intent is off, or your role isn't in `staffRoleIds`.
- **"I can't ... (missing permission or my role is too low)":** give the bot that permission, or move its role above the person's top role.
- **`config.json missing`:** copy `config.example.json` to `config.json` and fill it in.
- **`PIXEL_MOD_TOKEN missing in .env`:** create `.env` from `.env.example`.
- **`Used disallowed intents`:** switch on the intents from step 1 in the developer portal.

## License

MIT. Use it, change it, share it.
