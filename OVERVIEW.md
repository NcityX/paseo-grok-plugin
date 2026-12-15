Grok Plugin runs the xAI Grok CLI as a Paseo provider. Plan reviews, questions, and tool approvals use Paseo's cards. Each tab is its own Grok process.

The plugin starts `grok agent --no-leader stdio` and speaks the Agent Client Protocol. Prompts, tool calls, and plan text go to xAI through that CLI, using the account signed in on the daemon host. The plugin does not read or store the Grok token. The login panel runs device login and shows the URL, the code, and the signed-in email. The token stays in the daemon host's `~/.grok/auth.json`.

Paseo MCP servers for the tab are forwarded to that process. A small compatibility bridge covers older Paseo MCP servers that Grok's discovery probe does not speak.

Setup needs Paseo 0.8.0 or later with plugins enabled, Node.js 20 or later, and Grok CLI 1.0.34 or later on the daemon `PATH`. Sign in from the Grok login panel, or with Grok's own login on the daemon host. Install steps are in the repository README. On Paseo 0.11 and later, account credit usage is Paseo's built-in Grok usage source. This plugin has no usage panel of its own.

The provider offers:

- A plan card with implement, request changes, and quit. Plan approval always needs a person, including in Always-approve mode.
- A question card, with multiple selections adapted to include or skip rows, free text, and a skip choice per question.
- A tool permission card in Ask mode, using the choices Grok offers.
- Ask, Auto, and Always-approve. Grok does not report Auto back, so leaving Auto for Ask shows a warning.
- Plan mode, per-model reasoning effort, and mid-session model changes from the catalog the running CLI advertises.
- Context size from Grok's own report. At 100k tokens or more the tab suggests compacting once. The plugin does not send that command itself.
- Session resume, a sessions panel to list, inspect, export, fork, and review plans, and the slash commands the CLI advertises.
- Image prompts when that Grok build advertises image input. Steering stays text only.

An image is refused when the running CLI does not advertise images. Other attachments with no prompt block fail the turn. Steering never accepts an image. The larger 500k context window is a Grok configuration option, not a control in this plugin.

Checked on 2026-10-27 against Grok CLI 1.0.70 for initialize, authenticate, and the image flag, with Paseo 0.13.0 installed. That check did not open a session and did not re-run the full QA list.
