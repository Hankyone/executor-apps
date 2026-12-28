import { defineApp, toolAnnotations, withApprovals } from "apps"
import { mcpRouter } from "apps/mcp"
import { always } from "apps/operations/approval"

export default defineApp({}, async ({ signal, cache }) => ({
  tools: withApprovals(await mcpRouter({
    // The bridge container in ../bridge, on the same Docker network as Executor.
    url: "http://icloud-mail:8000/mcp",
    cache,
    signal,
  }),
    // Ask before running tools the server marks destructive. Edit this rule to change which tools need approval.
    (tool) => (toolAnnotations(tool)?.destructiveHint === true ? always() : undefined),
  ),
}))
