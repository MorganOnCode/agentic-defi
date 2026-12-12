// Node globals the Cardano libraries read. Imported first so it runs before
// them. The polyfill plugin must not rewrite those libraries' own imports:
// they live in the linked off-chain package, which does not have the shim.
import { Buffer } from "buffer";
import process from "process";

const g = globalThis as unknown as Record<string, unknown>;
g.Buffer ??= Buffer;
g.global ??= globalThis;
g.process ??= process;
