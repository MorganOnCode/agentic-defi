// Node globals the Cardano libraries read. Imported first by main.ts so it
// runs before any of them in the production bundle (see vite.config.ts).
import { Buffer } from "buffer";
import process from "process";

const g = globalThis as unknown as Record<string, unknown>;
g.Buffer ??= Buffer;
g.global ??= globalThis;
g.process ??= process;
