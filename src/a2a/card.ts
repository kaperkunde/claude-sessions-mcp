import { EXTENSION_URI } from "./extension.ts"
import { PROTOCOL_VERSION } from "./wire.ts"

/**
 * The public agent card. It says what the service speaks, and nothing of an
 * account, its sessions or whether it is signed in: it is read without a
 * token. What it lists of the extension follows the backend's code alone.
 */

export type Agent = { name: string; description: string; version: string }

export function agentCard(
  agent: Agent,
  url: string,
  bearer: boolean,
  methods: string[],
) {
  return {
    name: agent.name,
    description: agent.description,
    version: agent.version,
    supportedInterfaces: [
      {
        url,
        protocolBinding: "JSONRPC",
        protocolVersion: PROTOCOL_VERSION,
      },
    ],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [
        {
          uri: EXTENSION_URI,
          description:
            "Coding sessions: the repository and environment to start in, answering permission prompts and questions, and methods to list and manage sessions.",
          required: false,
          params: { methods },
        },
      ],
    },
    ...(bearer
      ? {
          securitySchemes: {
            bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } },
          },
          securityRequirements: [{ schemes: { bearer: { list: [] } } }],
        }
      : {}),
    defaultInputModes: ["text/plain", "application/json"],
    defaultOutputModes: ["text/plain", "application/json"],
    skills: [
      {
        id: "coding-session",
        name: "Coding session",
        description:
          "Starts a coding agent session on a GitHub repository and works on the task it is sent. A context is a session, and each turn of it a task.",
        tags: ["coding", "github"],
        examples: ["Fix the failing test on main."],
      },
    ],
  }
}
