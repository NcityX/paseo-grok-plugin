import type { GrokSession } from "./session";
/** Only sessions owned by this plugin instance; cleared on process/session close. */
export const liveSessions = new Map<string, GrokSession>();
