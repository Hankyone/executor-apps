# Calendar RSVP

iCloud Calendar handles invitations between iCloud users, but not well with anyone else. When someone on Google or Microsoft invites your iCloud address, the event may never reach your calendar, and your answer may never reach them.

This fixes that. Every minute it:

- puts new invitations, updates and cancellations from your iCloud inbox into iCloud Calendar;
- emails the answer you give in Calendar on your Mac or iPhone to the organizer, in the standard format Google and Microsoft record;
- resends replies Apple Mail sent as attachments, which Outlook ignores, in a format it accepts.

It sends email as you, but only meeting replies to organizers.

It has two parts: a [service](service) that talks to iCloud, and a small [Executor app](app) that runs it every minute and shows what it did.

## Setup, for agents

This needs a self-hosted Executor running with Docker Compose, and shell access to that machine.

1. Make sure no other copy runs for the same iCloud account, or organizers may get each answer twice.
2. Copy [service](service) next to the Executor `compose.yaml` as `calendar-rsvp`, and [calendar-rsvp.env.example](calendar-rsvp.env.example) as `calendar-rsvp.env`, readable only by its owner. Merge in [compose.example.yaml](compose.example.yaml).
3. Ask the user for their iCloud address and every other address people invite them at that arrives in the same inbox. Fill in `ICLOUD_USER` and `ALLOWED_FROM`.
4. Have the user put an [app-specific password](https://support.apple.com/102654) in `calendar-rsvp.env` themselves.
5. Find the calendar address, and ask which calendar should get new invitations:

   ```sh
   docker run --rm --env-file calendar-rsvp.env -v "$PWD/calendar-rsvp:/s" node:22-alpine node /s/find-calendars.mjs
   ```

   Put the results in `CALDAV_URL` and `DEFAULT_CALENDAR`.
6. Executor must be allowed to reach private addresses: set `EXECUTOR_APPS_ALLOW_PRIVATE_FETCH=true` for its container. Then run `docker compose up -d --build`.
7. Deploy [app](app) as "Calendar RSVP" ([steps](../README.md#setup-for-agents)).
8. Check it: after two minutes, `recentFixes` should show a recent `lastScan` and no new `lastError`. Then ask the user to have someone on Google or Outlook send them a test invitation.

Never publish the service's port. It has no login of its own.

## Tools

- `recentFixes` shows totals, the last error and the 25 latest items.
- `fixReplies` runs it now. With `dryRun: true` it only lists the Apple Mail replies it would resend.
