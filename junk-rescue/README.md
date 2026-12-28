# Junk Rescue

Checks the spam folder of every linked Gmail and Outlook mailbox once a minute, and iCloud if you run the [iCloud Mail bridge](../icloud-mail). When a message looks real, it goes back to the inbox as unread. Nothing is ever deleted.

## How it decides

1. The receiving server must have verified the sender's domain. If not, the message stays in spam.
2. A decision model (Gemini Decision, through OpenRouter) says what kind of email it is and whether the sender is who they claim to be.
3. If you have emailed the sender before and the sender looks genuine, it is rescued. Otherwise it needs a genuine sender and a legitimate kind, such as a receipt, a sign-in code or a personal message.

If anything fails, the message stays in spam. Failed checks are retried for about 10 hours.

On 236 labeled emails from my own five mailboxes, it rescued 45 of 46 real emails and none of the 188 junk ones. The questions have had small wording changes since, and your mail will differ.

In its first three weeks on those mailboxes it judged 326 spam messages for about five cents in total and moved 19 back to the inbox. I haven't had to overrule it yet.

## Setup, for agents

1. Tell the user what this sends to OpenRouter (see [below](#what-leaves-your-server)) and get their agreement.
2. If they want iCloud included, set up [iCloud Mail](../icloud-mail) first, then set `ICLOUD_BRIDGE` in [config.ts](config.ts) to `"http://icloud-mail:8000/mcp"`.
3. Deploy this folder as "Junk Rescue" ([steps](../README.md#setup-for-agents)).
4. Have the user link their accounts on the app's Accounts tab:
   - an [OpenRouter key](https://openrouter.ai/settings/keys) with a monthly spending limit;
   - each Gmail and Outlook mailbox to watch. Accounts already connected for the official Gmail and Outlook apps can be linked here too.

   A self-hosted Executor needs its own OAuth clients for these: see [Executor's guide for Google](https://executor.sh/docs/run/self-host/oauth-clients), and register an app in Entra for Microsoft.
5. Check it: after two minutes, `status` should list every mailbox with a recent `last_checked` and no open problems.
6. Mail already in spam is left alone. Offer to go through it: run `reviewExisting` with `rescue: false`, show the user what it would move, and run it with `rescue: true` only if they agree.

## What leaves your server

For each new spam message, OpenRouter and the model's provider receive the sender, recipient, subject, attachment names, link domains, up to 2,500 characters of the body, and how many emails you have exchanged with that sender.

## Checking on it

- `recent` lists the latest decisions with reasons.
- `status` shows each mailbox, open problems, cost, and how often you overruled it.
- An optional private RSS feed reports mistakes, messages it could not judge and mailboxes that stop working. Add the `problemsFeed` webhook in Executor, open its address once, then get the full address from `status`. Executor must be reachable from your feed reader.
