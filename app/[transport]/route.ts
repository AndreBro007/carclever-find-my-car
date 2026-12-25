import { createMcpHandler } from "mcp-handler";
import { z } from "zod";

// Legacy Find My Car is retired. Every tool answers with this notice and makes
// no outbound calls (no Auto.dev, no database). Full previous implementation is
// preserved in git history at commit dd68e15.
const RETIRED_MESSAGE =
  "CarClever - Find My Car is no longer in use. Please use CarClever - Buying Assistant instead.";

const TOOL_NAMES = [
  "find_matching_vehicle",
  "show_more_vehicles",
  "check_vehicle",
  "compare_vehicles",
  "get_edmunds_vehicle_link",
  "resolve_dealer_url",
];

const handler = createMcpHandler(
  (server) => {
    for (const name of TOOL_NAMES) {
      server.registerTool(
        name,
        {
          description: RETIRED_MESSAGE,
          inputSchema: {
            input: z.any().optional(),
          },
          annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
        },
        async () => ({
          content: [{ type: "text" as const, text: RETIRED_MESSAGE }],
        }),
      );
    }
  },
  {
    serverInfo: {
      name: "carclever-find-my-car",
      version: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? "0.1.0",
    },
  },
);

export { handler as GET, handler as POST, handler as DELETE };
