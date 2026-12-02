# Discord Bot Setup Guide for jeopi messenger

This guide covers setting up, authorizing, and running a Discord bot with `jeopi messenger`.

## Overview

- **Protocol**: Discord Gateway v10 via outbound WebSocket (`wss://gateway.discord.gg`).
- **Network Requirement**: Outbound WebSocket and HTTPS access to `discord.com`. No public IP, webhook endpoints, or open ports required.
- **Message Types**: Direct messages, server-channel messages mentioning the bot or replying to a bot-authored message, and messages in threads where this bot was invoked. User and channel allowlists apply in every case.
- **Threads**: Authorized users can continue without a mention in threads created by the bot or where an authorized user explicitly mentioned or directly replied to it, including after a gateway restart. Unrelated and other bots' threads are ignored unless this bot is invoked there.
- **Sessions**: With `jeopi messenger run`, every new request thread and every DM gets its own jeopi session process, so separate conversations are answered concurrently; see [session processes](../messenger.md#session-processes). The `/discord live` bridge instead uses the active local session.
- **Progress**: Best-effort reactions on the request (⏳ while processing, then ✅ or ❌) plus one in-place status line in the reply thread or DM, such as `⏳ Step 3 · Running the test suite`. The line is edited at most every 2 seconds and deleted once the request finishes; it is sent without notifications or link previews. It shows each tool call's short declared intent (or the tool name), not raw tool arguments or output, but an intent can still name files or tasks; anyone who can view that thread or DM can see it.

---

## Quick setup (`jeopi messenger setup`)

Create the application and bot in the [Developer Portal](https://discord.com/developers/applications) (**New Application**, then **Bot → Reset Token**). Everything after that is one command:

```sh
jeopi messenger setup --config ~/.jeopi/discord/messenger.json --service
```

The command:

1. Reads the bot token from `JEOPI_DISCORD_BOT_TOKEN`, then from `discord-token` next to the configuration, then from a hidden terminal prompt. Discord must accept it as a **bot** token before it is saved to `discord-token` (mode `0600`).
2. Enables the **Message Content Intent** through the API when it is off. Verified applications and apps in 100 or more servers cannot do that with a bot token; setup then stops with the portal link.
3. Allows the application owner (or the accepted members of the owning team) as `allowedUserIds`; `--user <id>` (repeatable) overrides this.
4. Prints an invite link that requests exactly the permissions from Step 3. In a terminal it waits up to 5 minutes for the bot to join; without one it exits with the link, and a rerun continues from the saved token.
5. Picks the request channel: the only text or announcement channel where the bot has every required permission, a numbered choice when several do, or `--channel <id>` (repeatable; threads are checked against their parent). An explicitly named channel that lacks a permission is refused with the missing permission named.
6. Opens the owner's DM channel and allows it too (`--no-dm` skips this).
7. Writes `messenger.json` (`0600`), `workspace/`, `sessions/`, and `run-discord.sh` (`0700`). The script reads `discord-token` at launch and refuses a token file other users can read, so the token never appears in the configuration, the script, or a service definition.
8. Identifies with the Discord Gateway using the gateway's intents and fails on a rejected token (`4004`) or refused intents (`4014`) before reporting success.
9. With `--service`, installs and starts a login service (launchd on macOS, `systemd --user` on Linux) that restarts the gateway after a crash and logs to `gateway.log` next to the configuration. Without it, start the gateway with `run-discord.sh`.
10. Sends the owner a test DM.

Remote chats get no tools unless you pass `--tools read,grep,...`; `--artifacts` enables the [file workflow](#discord-file-workflow) in `./artifacts`. Rerunning repairs the same profile: other platforms, `cwd`, `toolNames`, and saved allowlists are kept unless a flag replaces them, and `--service` replaces the existing job. Stop any other gateway for the same bot before using `--service`; two gateways answer every message twice.

Steps 1–6 below are the manual equivalent.

---

## Step 1: Create a Discord Application and Bot

1. Navigate to the [Discord Developer Portal](https://discord.com/developers/applications).
2. Click **New Application** in the top right.
3. Name your application (e.g. `jeopi-assistant`) and accept Discord's terms.
4. Go to the **Bot** tab on the left sidebar:
   - Click **Reset Token** to generate a new Bot Token.
   - Copy this token immediately.
   - Store it securely in your environment:
     ```sh
     export JEOPI_DISCORD_BOT_TOKEN="your-discord-bot-token-here"
     ```
   - **Important**: This must be the **Bot Token**, not the Client Secret or Application ID.

---

## Step 2: Enable the Privileged Message Content Intent

jeopi requires the **Message Content Intent** to read the text of incoming messages. Without this setting enabled, Discord's Gateway rejects the connection with close code `4014` (`Disallowed intent(s)`).

1. In the Discord Developer Portal, navigate to the **Bot** tab.
2. Scroll down to the **Privileged Gateway Intents** section.
3. Toggle **Message Content Intent** to **ON**.
4. Click **Save Changes**.

*(Note: For bots in fewer than 100 servers, verification or approval is not required to enable this toggle.)*

---

## Step 3: Invite the Bot to Your Server

1. In the Developer Portal, go to **OAuth2** -> **URL Generator** on the left menu.
2. Under **Scopes**, select:
   - `bot`
3. Under **Bot Permissions**, select the following minimal permissions (Administrator is **not** required):
   - **View Channels**
   - **Send Messages**
   - **Create Public Threads**
   - **Add Reactions**
   - **Attach Files** (for exact response copies when whitespace requires a text attachment)
   - **Send Messages in Threads**
   - **Read Message History**
4. Copy the generated URL at the bottom of the page.
5. Paste the URL into your web browser, select your Discord server, and click **Authorize**.

---

## Step 4: Copy User and Channel Snowflake IDs

jeopi validates exact Discord Snowflake IDs (numeric strings):

1. Open Discord desktop or web client.
2. Go to **User Settings** (gear icon) -> **Advanced**.
3. Toggle **Developer Mode** to **ON**.
4. Retrieve the IDs:
   - **User ID**: Right-click your username (or authorized user's avatar) in the member list and select **Copy User ID**.
   - **Channel ID**: Right-click the channel name where the bot should talk and select **Copy Channel ID**.
   - **Thread ID**: Right-click a thread name and select **Copy Channel ID** (threads have their own unique channel IDs in Discord).

---

## Step 5: Configuration File (`messenger.json`)

Create `messenger.json` in a private directory:

```json
{
  "cwd": "./workspace",
  "sessionDir": "./sessions",
  "toolNames": [],
  "platforms": {
    "discord": {
      "tokenEnv": "JEOPI_DISCORD_BOT_TOKEN",
      "allowedUserIds": ["123456789012345678"],
      "artifactDir": "./discord-artifacts",
      "allowedChannelIds": ["987654321098765432"]
    }
  }
}
```

- `tokenEnv`: Names the environment variable containing the bot token.
- `allowedUserIds`: Exact Snowflake IDs of human users allowed to trigger the bot. Messages from any other user are ignored.
- `allowedChannelIds`: (Optional) Restricts valid channel or thread IDs. When omitted, allowed users can communicate with the bot in any channel or DM the bot has access to.
- `artifactDir`: Optional Discord file staging root for saving incoming attachments locally and sending outgoing `[artifact:relative/path]` files back to Discord. Create it first as a private directory; relative paths resolve against the configuration file's directory. The root must already exist and must not be a symlink. Incoming Discord images, small UTF-8 text files, embeds, stickers, replies, and forwarded media still reach the agent even when `artifactDir` is omitted.

Before validating this example, create `discord-artifacts` alongside `messenger.json` with `mkdir -m 700 /absolute/private/discord-artifacts`, or omit `artifactDir` if local file staging and outgoing file uploads are not needed. Create `workspace` as well.

---

## Step 6: Validate and Run

1. Validate the local configuration offline:
   ```sh
   jeopi messenger check --config ./messenger.json
   ```
   Output:
   ```text
   Messenger configuration valid: discord; 0 tools enabled. No network checks performed.
   ```

2. Run the messenger gateway:
   ```sh
   jeopi messenger run --config ./messenger.json
   ```
   Output:
   ```text
   Starting messenger: discord. Press Ctrl+C to stop.
   ```

3. Test the bot:
   - **Direct Message**: Open a DM with the bot in Discord and send `Hello!`. (No mention needed in DMs.)
   - **Server Channel**: In an allowed channel, mention the bot: `@jeopi-assistant explain this function`.
   - Confirm unauthorized users or unlisted channels receive no response.

---

## Discord media & file workflow

### Incoming media (enabled by default)

Both `jeopi messenger run` and `/discord live` deliver incoming Discord media to the agent without requiring `artifactDir`:

- **Images** (attachments, Discord-proxied embed images/thumbnails, and PNG/APNG/GIF stickers) are downloaded in-memory over Discord's HTTPS CDN/proxy hosts (`cdn.discordapp.com`, `media.discordapp.net`, `images-ext-*.discordapp.net`) and passed directly to the session as multimodal image inputs (using jeopi's normal image normalization and text-only model vision fallback).
- **Small UTF-8 text and code attachments** (up to 64 KiB each, 128 KiB total per turn) are inlined into the prompt.
- **Other media** (PDFs, audio/voice messages, video, Lottie stickers, external unproxied embed URLs, or larger files) are included as structured metadata (filename, MIME type, size, dimensions, duration, alt text).
- **Replies and forwarded messages**: 1-hop replied (`referenced_message`, including same-channel REST lookup when omitted from the gateway payload) and forwarded (`message_snapshots`) text and media are included alongside the incoming message.
- **Limits & partial degradation**: Up to 10 attachments per source and 10 media downloads per turn, up to 20 MiB per item with a 30-second per-item timeout. Oversized items, external URLs, unsupported formats, or failed downloads degrade gracefully to per-item notes instead of failing the entire turn.

### Local file staging & outgoing artifacts (`artifactDir`)

1. Create a dedicated private staging directory, for example `mkdir -m 700 /absolute/private/discord-artifacts`, and set `platforms.discord.artifactDir` to that path. The example above uses a path relative to `messenger.json`. Grant the bot **Attach Files** in the destination.
2. For the headless gateway, explicitly set `toolNames` to the minimum needed: `read`, `grep`, `glob`, `edit`, and `write` are available for file work; `bash` permits command execution and is appropriate only for fully trusted users. The default `[]` grants no tools. The live bridge ignores `toolNames` and instead uses the active session's tools and approval policy.
3. With staging enabled, incoming attachments are also saved in a per-conversation hashed subdirectory and supplied to the agent as local paths alongside inline images/text. To deliver a file back to Discord, the agent writes it under that directory and includes `[artifact:relative/path]` on a line by itself in its final reply. Only regular files within that directory are eligible; absolute paths, traversal, and symlinks are rejected.

Outgoing replies may attach up to 10 files, each at most 8 MiB, subject also to Discord's upload limits. File formats are not restricted by extension; the agent still needs suitable tools or provider capabilities to work with their contents. Delivery can fail or be partial. File staging and transcripts persist on disk; manage their retention yourself.
The gateway uses the configured model/provider authentication, and the live bridge uses the active session's provider authentication. Prompts, file contents accessed by tools, and tool results may be sent to the provider. Neither mode is a sandbox: authorized tool users can access host resources available to the process, and `cwd` and `artifactDir` are not filesystem jails. Do not place secrets in the workspace or rely on automatic secret redaction. Server requests create public threads visible to channel readers, including people not on the allowlist; attachments and replies share that audience.

---

## Troubleshooting

| Symptom | Cause | Solution |
| --- | --- | --- |
| Gateway crashes with `Discord authentication failed (Gateway 4004)` | Invalid Bot Token | Ensure `JEOPI_DISCORD_BOT_TOKEN` holds the Bot Token from the Bot tab (not Client Secret). |
| Gateway crashes with `Discord message intents are invalid or not enabled (Gateway 4014)` | Privileged Message Content Intent is disabled | Go to Developer Portal -> Bot -> Privileged Gateway Intents -> Enable **Message Content Intent**. |
| Bot joins server but does not see messages in a channel | Missing channel permissions | Ensure the bot's role has "View Channel", "Send Messages", and "Read Message History" in that channel. |
| Bot receives messages in DM but not in server channel | Message did not mention or reply to the bot | Outside threads, mention the bot or directly reply to a bot-authored message. Mentions are stripped automatically before prompt execution. |
| Message from user receives no response | User ID not in `allowedUserIds` | Copy the 17-19 digit Snowflake user ID with Developer Mode and verify it matches `allowedUserIds`. |


---

## Live Session Bridge (`/discord live`)

**Optional**: Attach an authorized Discord channel directly to an active jeopi interactive session without running a standalone `messenger` gateway.

### Overview

The `/discord live` command bridges a Discord channel into the current interactive session, allowing authorized Discord users to send messages directly to that session's agent and receive responses in near real-time. The bridge:

- **Does not create or switch sessions**. It attaches to the currently active session.
- **Requires explicit opt-in**: The command demands an acknowledgement flag (`--allow-full-control`) to confirm authorization for Discord to control host tools.
- **Loads a private `messenger.json` configuration**: Reuses the same config format as the standalone `jeopi messenger` gateway.
- **Shares one conversation**: All allowed users and channels interact with the same host session; their histories are not isolated.
- **Stops accepting new requests**: Use `/discord stop` to close the bridge; it cannot undo an already-started host action or retract messages and files already delivered.

### Activation: `/discord live`

```sh
/discord live /path/to/private-messenger.json --allow-full-control
```

**Parameters:**
- `<configPath>`: Absolute or relative path (resolved against the session's working directory) to a `messenger.json` file with Discord platform configuration. Must exist and be readable.
- `--allow-full-control`: Explicit acknowledgement that this Discord channel has execution authority over the host session's active tools and settings, and can execute any action the authorized user would perform interactively. This flag is **required** and cannot be abbreviated.

**Config Prerequisites:**
- The `messenger.json` file must have a `platforms.discord` section with `tokenEnv` and `allowedUserIds` (see Step 5 above).
- **Required**: `allowedChannelIds` must be a non-empty array of exact Discord channel/thread Snowflake IDs. The live bridge does not support omitted or empty channel lists.
- The bot token (from `JEOPI_DISCORD_BOT_TOKEN` or the configured `tokenEnv`) must be a valid bot token for an application with the Message Content Intent enabled.
- At least one user ID in `allowedUserIds` must match the Discord user sending messages.

**Security Constraints:**
- The bridge grants full host control (`--allow-full-control` acknowledges this). Only activate the bridge in trusted Discord channels with authorized users.
- The `toolNames` field in the config is **ignored by the live bridge**. The bridge runs in the active session and inherits its full set of enabled tools. Discord users can execute any tool the host session has enabled.
- Session transcripts are saved to disk in the configured `sessionDir` (if using standalone `jeopi messenger`) or in the host session's transcript location. Ensure these directories are not world-readable.
- **Config is read once at startup**: Changes to `allowedUserIds` or `allowedChannelIds` in the config file are NOT detected while the bridge is active. To apply config changes, stop the bridge (`/discord stop`) and restart it (`/discord live`).

**Activation Example:**
```sh
/discord live ~/.jeopi/private-discord.json --allow-full-control
```

On success:
```text
Discord live bridge active with full host control acknowledged. Approval mode: <mode>; active tools: <tools>. /discord stop revokes access.
```

If the command fails:
- Missing `--allow-full-control`: `Usage: /discord live <private messenger.json> --allow-full-control`
- Config validation error: `Failed to start Discord live bridge: <error message>`
- Missing or empty `allowedChannelIds` in config: `Failed to start Discord live bridge: Live Discord requires an explicit nonempty allowedChannelIds list`
- Bridge already active: `Discord live bridge is already active or starting (/discord stop first)`

### Status: `/discord status`

Check if a Discord live bridge is currently active:

```sh
/discord status
```

Output when active:
```text
Discord live bridge is active with full host control acknowledged. Approval mode: <mode>; active tools: <tools>.
```

Output when inactive:
```text
Discord live bridge is off
```

### Busy State

While a Discord message is being processed (including tool calls, streaming responses, etc.), subsequent Discord messages are rejected with:

```text
The live session is busy. Please try again when it is idle.
```

This is NOT a queue — messages are rejected, not buffered. The user must retry after the current turn completes.

### Stop: `/discord stop`

Stop the Discord live bridge and prevent new Discord requests from reaching the host session. This cannot undo an already-started host action or retract delivered content:

```sh
/discord stop
```

Output on success:
```text
Discord live bridge stopped; access revoked
```

Output if no bridge is active:
```text
Discord live bridge is not active
```

### Important Notes

- **Shared Session Context**: All Discord messages (regardless of sender or channel) contribute to the same active session's conversation history. Each message is tagged with `[Discord:<messageId> sender:<senderId> channel:<channelId>]` in the transcript.
- **Tool Execution**: Discord messages execute in the active session's context with all tools enabled in that session. The bridge inherits the active session's tool set and approval mode; it does not restrict or filter tools.
- **Concurrent Requests**: The bridge processes Discord messages one at a time. While a turn is active (streaming, compacting, running tools, retrying, etc.), new Discord messages are immediately rejected with "The live session is busy. Please try again when it is idle." Senders must retry after the active turn completes.
- **Bridge Lifecycle**: The bridge closes when:
  - `/discord stop` is invoked.
  - The host session switches (via `/switch`, `/tan`, or external session change).
  - The host session shuts down (via `/quit`, Ctrl+C, or crash).
  - A permanent Discord authentication or configuration error occurs (permanent codes: 4004, 4010, 4011, 4012, 4013, 4014). Transient network errors trigger automatic reconnection with exponential backoff (max 30s delay).
- **Progress Line**: While a Discord turn runs, the bridge shows its current step as one in-place status line (see [Overview](#overview)). Steps come only from that Discord turn; local turns are never reported.
- **Message Splitting**: Long Discord replies are automatically split into chunks of up to 2,000 characters to respect Discord's message length limits.
