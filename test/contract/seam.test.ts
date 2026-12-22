import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

const SRC = join(import.meta.dirname, "..", "..", "src")

/**
 * The shared part (core/, mcp/ and a2a/) is to serve any backend: it takes
 * nothing from a backend, from the CLI, from the sign-in or from the
 * network.
 */
describe.each(["core", "mcp", "a2a"])("src/%s", (folder) => {
  it("imports only itself, the other shared folder and the log", () => {
    const outside: string[] = []
    for (const file of readdirSync(join(SRC, folder))) {
      const text = readFileSync(join(SRC, folder, file), "utf8")
      for (const [, path] of text.matchAll(/from "(\.[^"]*)"/g))
        if (!/^(\.\/|\.\.\/core\/)[^/]+$|^\.\.\/log\.ts$/.test(path!))
          outside.push(`${file}: ${path}`)
    }
    expect(outside).toEqual([])
  })
})
