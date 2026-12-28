# Outlook tools

The official Outlook app gives agents the full Microsoft Graph API, whose replies are long. This file adds four short, plain-text tools: `search`, `read`, `draft` and `agenda`.

It is an add-on rather than a full app, so you keep the official source.

## Setup, for agents

1. Install the official Outlook app if it is missing, and download its source with `executor apps source --app <app-id> --out ./outlook`.
2. Copy [tools/outlook.ts](tools/outlook.ts) to `outlook/tools/outlook.ts`. Set `defaultZone` at the top to the user's time zone.
3. In `outlook/index.ts`, import it:

   ```ts
   import { outlook as outlookTools } from "./tools/outlook.js";
   ```

4. In the same file, change the first argument of the main `router(...)` call from the `accountRouter` result to this. The full API moves under `api`:

   ```ts
   {
     ...outlookTools(user?.accounts.outlook ?? []),
     api: router(
       await accountRouter(/* unchanged */),
       {
         title: "Outlook API",
         description: "The complete Microsoft Graph API for Outlook: every tool takes accountId and the API's own input.",
       },
     ),
   }
   ```

5. Deploy with `executor apps deploy --app <app-id> --files ./outlook`.
6. Check it: `search` with `max: 1` should return the user's newest message in a few lines. Tools that were at the top level are now under `api`, so update anything that calls them.
