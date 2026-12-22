import { readFileSync, writeFileSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { createMcpHttpServer } from "../src/http.ts"
import { setup } from "./helpers.ts"

/**
 * tools-list.json is what `tools/list` answers on the wire: every tool's
 * name, description, input and output schemas and annotations, in order.
 * A change to it is a change to the service's contract. After a change
 * that is meant, write it again with
 * `UPDATE_TOOLS_LIST=1 pnpm vitest run test/tools-list.test.ts && pnpm format`.
 */

const SNAPSHOT = join(import.meta.dirname, "tools-list.json")

async function toolsList(): Promise<unknown> {
  const s = setup()
  const server = createMcpHttpServer(
    { path: "/mcp", authToken: undefined, allowedHosts: [] },
    s.deps,
    s.logger,
  )
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const { port } = server.address() as AddressInfo
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })
    const body = await response.text()
    const data = /^data: (.*)$/m.exec(body)?.[1] ?? body
    return (JSON.parse(data) as { result: unknown }).result
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe("tools/list", () => {
  it("answers what tools-list.json holds", async () => {
    const listed = await toolsList()
    if (process.env.UPDATE_TOOLS_LIST)
      writeFileSync(SNAPSHOT, `${JSON.stringify(listed, null, 2)}\n`)
    const held = JSON.parse(readFileSync(SNAPSHOT, "utf8")) as unknown
    // As text: the order of the tools and of their fields counts too.
    expect(JSON.stringify(listed, null, 2)).toBe(JSON.stringify(held, null, 2))
  })
})
