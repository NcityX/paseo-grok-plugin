#!/usr/bin/env node
/**
 * A stand-in for `grok login --device-auth` / `grok logout`, used by the auth
 * handler tests. Prints the verbatim output of Grok CLI 1.0.34 (with an ANSI
 * colour code sprinkled in, as the real binary may do), then behaves per
 * FAKE_LOGIN_MODE:
 *   approve — writes $HOME/.grok/auth.json and exits 0 after 100 ms
 *   The prompt itself goes to STDERR, exactly like Grok 1.0.34 (stdout gets a
 *   lone newline).
 *   fail    — prints "Authorization denied" on stderr and exits 1
 *   hang    — never exits (the test cancels or disposes it)
 */
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const home = process.env.HOME;
const authFile = path.join(home, ".grok", "auth.json");

if (argv[0] === "--version") {
  process.stdout.write("grok 1.0.34 (fake) [stable]\n");
  process.exit(0);
}

if (argv[0] === "logout") {
  fs.rmSync(authFile, { force: true });
  process.exit(0);
}

if (argv[0] !== "login" || argv[1] !== "--device-auth") {
  process.stderr.write(`fake-grok-login: unexpected argv ${JSON.stringify(argv)}\n`);
  process.exit(2);
}

process.stderr.write(
  [
    "To sign in, open this URL in your browser:",
    "",
    "  \u001b[36mhttps://accounts.x.ai/oauth2/device?user_code=YJSH-CDR3\u001b[0m",
    "",
    "Confirm this code in your browser:",
    "",
    "  \u001b[1mYJSH-CDR3\u001b[0m",
    "",
    "Only continue with a code you requested. Don't share it with anyone.",
    "",
    "Waiting for authorization...",
    "",
  ].join("\n"),
);

const mode = process.env.FAKE_LOGIN_MODE ?? "approve";

if (mode === "approve") {
  setTimeout(() => {
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(
      authFile,
      JSON.stringify({
        "https://auth.x.ai::client": {
          email: "user@example.com",
          expires_at: "2099-01-01T00:00:00Z",
          create_time: "2026-09-19T00:00:00Z",
          key: "SECRET",
          refresh_token: "SECRET",
        },
      }),
    );
    process.exit(0);
  }, 100);
} else if (mode === "fail") {
  setTimeout(() => {
    process.stderr.write("Authorization denied\n");
    process.exit(1);
  }, 50);
} else if (mode === "hang") {
  setInterval(() => {}, 60_000);
} else {
  process.stderr.write(`fake-grok-login: unknown FAKE_LOGIN_MODE ${mode}\n`);
  process.exit(2);
}
