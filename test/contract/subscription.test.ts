import { subscriptionBackend } from "../../src/backends/subscription/backend.ts"
import { setup } from "../helpers.ts"
import { describeBackend, type Harness, type Sent } from "./contract.ts"

/** The subscription backend over the fake sessions API. */
function subscriptionHarness(): Harness {
  const s = setup()
  let made = 0
  return {
    backend: subscriptionBackend(s.deps),
    addSession() {
      const id = `cse_contract${String(++made).padStart(6, "0")}`
      s.fake.addSession(id)
      return id
    },
    hear: (id, text) =>
      s.fake.addEvent(id, {
        type: "user",
        message: { role: "user", content: text },
      }),
    work(id, did) {
      s.fake.addEvent(id, {
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: did.thinking },
            { type: "tool_use", name: "Bash", input: { command: did.input } },
          ],
        },
      })
      s.fake.addEvent(id, {
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "t1", content: did.result },
          ],
        },
      })
      s.fake.addEvent(id, {
        type: "assistant",
        message: { content: [{ type: "text", text: did.text }] },
      })
    },
    endTurn: (id, result) =>
      s.fake.addEvent(id, { type: "result", subtype: "success", result }),
    askPermission: (id, requestId, toolName, input) =>
      s.fake.askPermission(id, {
        requestId,
        toolName,
        description: "Run it",
        input,
      }),
    askQuestion: (id, requestId, input) =>
      s.fake.askQuestion(id, { requestId, input }),
    answers: () =>
      s.fake.posted.flatMap((p) =>
        (
          p.body as {
            events: {
              event_type: string
              payload: {
                response: {
                  request_id: string
                  response: {
                    behavior: "allow" | "deny"
                    message?: string
                    updatedInput?: Record<string, unknown>
                  }
                }
              }
            }[]
          }
        ).events
          .filter((e) => e.event_type === "control_response")
          .map(({ payload: { response } }) => {
            const { behavior, message, updatedInput } = response.response
            const sent: Sent =
              behavior === "allow"
                ? { kind: "allow", input: updatedInput! }
                : { kind: "deny", message: message! }
            return { requestId: response.request_id, response: sent }
          }),
      ),
  }
}

describeBackend("subscription", subscriptionHarness)
