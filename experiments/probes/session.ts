import { SessionManager } from "pi-src/coding-agent/src/core/session-manager.ts";
const sm = SessionManager.inMemory(process.cwd());
console.log(typeof sm);
