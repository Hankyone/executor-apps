# iCloud Mail

Executor apps can only make web requests, and iCloud Mail only speaks IMAP. This runs [imap-mcp-server](https://github.com/nikolausm/imap-mcp-server) in a small [bridge](bridge) container next to Executor, and an [app](app) that offers its tools to your agents.

Only everyday mail tools are exposed: search, read, flag, move, draft, reply, forward and send. Account settings and permanent deletion are left out. **Sending works without asking you first**, so tell your agents what you expect, or remove the last three tools from the list in the compose file.

## Setup, for agents

This needs a self-hosted Executor running with Docker Compose, and shell access to that machine.

1. Copy [bridge](bridge) next to the Executor `compose.yaml` as `icloud-mail`, and merge in [compose.example.yaml](compose.example.yaml). Ask the user whether agents may send mail. If not, remove `imap_reply_to_email`, `imap_forward_email` and `imap_send_email` from its tool list.
2. Executor must be allowed to reach private addresses: set `EXECUTOR_APPS_ALLOW_PRIVATE_FETCH=true` for its container.
3. Start the account setup page:

   ```sh
   docker compose build icloud-mail
   docker compose run -d --name icloud-setup -p 127.0.0.1:3000:3000 icloud-mail imap-setup --host 0.0.0.0 --no-open --skip-claude
   docker logs icloud-setup
   ```

   The log shows an address like `http://1a2b3c:3000/?token=...`. Give it to the user with `localhost` in place of `1a2b3c`. If the server is another machine, open a tunnel first: `ssh -L 3000:localhost:3000 <server>`.
4. The user picks iCloud on that page and enters an [app-specific password](https://support.apple.com/102654), not their normal one. It is stored encrypted in the container's volume.
5. Remove the setup container with `docker rm -f icloud-setup`, then run `docker compose up -d`.
6. Deploy [app](app) as "iCloud Mail" ([steps](../README.md#setup-for-agents)).
7. Check it: `imap_list_folders` should return the user's folders.

Never publish port 8000. The bridge has no login of its own.

Other IMAP accounts should work too, but only iCloud has been used.
