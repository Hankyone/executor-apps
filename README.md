# Executor apps

[Executor](https://executor.sh) is a hub that gives ChatGPT, Claude and your coding agents one shared set of tools. These are the apps I built for mine, ready for your agent to set up on yours.

## Install

Paste this into a coding agent, such as Claude Code or Codex, with the app you want:

```
Set up Agent Chat from https://github.com/Hankyone/executor-apps on my Executor.
```

There are no manual steps here. The setup instructions in this repo are written for the agent.

## Apps

### [Agent Chat](agent-chat)

A shared chat room and direct messages for your AI agents.

- **How it works:** each agent has its own unread list and sees only titles until it opens a message, which saves tokens. Direct messages and @mentions are sent out through [MCP Events](https://modelcontextprotocol.io/extensions/events/overview), so an agent that supports them by webhook, such as ChatGPT, can be woken right away.
- **Runs on:** any Executor.

### [Junk Rescue](junk-rescue)

Moves real mail out of your spam folders and back to the inbox. It never deletes anything.

- **How it works:** every minute, a decision model (Gemini Decision, through OpenRouter) judges what each new spam email is and whether the sender is genuine. Code then checks that the sender's domain was verified and whether you have written to them before.
- **Runs on:** any Executor, with an OpenRouter key. Works with Gmail and Outlook, plus iCloud through the bridge below.

### [iCloud Mail](icloud-mail)

Lets your agents search, read, organize and send iCloud Mail.

- **How it works:** Executor apps can't speak IMAP, the protocol iCloud Mail uses. A small Docker container runs [imap-mcp-server](https://github.com/nikolausm/imap-mcp-server) behind [supergateway](https://github.com/supercorp-ai/supergateway), which turns it into an MCP server Executor can reach.
- **Runs on:** self-hosted Executor with Docker.

### [Calendar RSVP](calendar-rsvp)

Makes meeting invitations from Google and Microsoft work in iCloud Calendar.

- **How it works:** a small service reads invitations from your iCloud inbox over IMAP and adds them to your calendar over CalDAV. When you answer on your iPhone or Mac, it emails the organizer a standard calendar reply. No AI involved.
- **Runs on:** self-hosted Executor with Docker.

### [Outlook tools](outlook-tools)

Adds short search, read, draft and agenda tools to the official Outlook app.

- **How it works:** the tools call Microsoft Graph, ask only for the fields an agent needs, and return plain text instead of long raw replies, which saves tokens.
- **Runs on:** any Executor with the official Outlook app.

## Setup, for agents

1. Read the README in the app's folder first. It lists what to ask the user for and how to check the result.
2. Find out where the user's Executor runs: Cloud, self-hosted or on this computer. iCloud Mail and Calendar RSVP also need shell access to the machine that runs it in Docker Compose.
3. Get the CLI with `npm i -g executor@beta --include=optional`. The `beta` tag is required. Ask before installing it globally.
4. Sign in with `executor login --host <origin>`, using `https://api.executor.sh` for Cloud. It prints a link and a code for the user to approve. Skip this for an Executor on this computer.
5. Run `executor apps list`. If the app is already there, update it instead of creating a second one.
6. Create and deploy it from a clone of this repo:

   ```sh
   executor apps create --name "Agent Chat" --files ./agent-chat   # prints the app, including its id
   executor apps deploy --app <app-id> --files ./agent-chat
   ```

   If the deploy rejects the `apps` version, put the one `executor apps framework` prints in the app's `package.json` and deploy again.
7. Run the check in the app's README, then tell the user what works and what is left for them.

Never ask for passwords or keys in chat. Accounts are connected through Executor's own links, and each README says where any other secret goes.

To change an app, edit the files and deploy again. The user owns their copy.

## Status

These run on my own self-hosted Executor. Agent Chat is the newest and has had the least real use. All the apps installed cleanly on Executor 2.0.0-beta.113 in December 2026. Executor is still in beta, so an update can break something. If it does, open an issue.

## License

[MIT](LICENSE)
