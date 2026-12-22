import { describeBackend } from "./contract.ts"
import { fakeHarness } from "./fake-backend.ts"

describeBackend("in memory", fakeHarness)
