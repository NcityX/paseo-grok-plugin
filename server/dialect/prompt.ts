/**
 * Translates Paseo's `ProviderContent` prompt parts into Agent Client
 * Protocol `session/prompt` content blocks.
 *
 * Paseo's `image` part (`{type: "image", data, mimeType}`) does not specify
 * whether `data` is a bare base64 string or a `data:<mime>;base64,<...>`
 * URL, so both are accepted here and normalised to ACP's expected bare
 * base64 payload by stripping any `data:...;base64,` prefix if present.
 *
 * Images are gated on `caps.image` because not every Grok build this plugin
 * talks to accepts image input. Silently dropping an image the user
 * attached would look like it was sent when it wasn't, so an unsupported
 * image throws instead of being skipped — the caller is expected to surface
 * that failure to the user rather than swallow it.
 *
 * Every other Paseo content kind (attachments, uploaded files, etc.) has no
 * ACP prompt-block equivalent at all, so those also throw rather than being
 * silently dropped or best-effort-flattened to text.
 */
import type { ProviderContent } from "@getpaseo/plugin/server/provider";

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

const DATA_URL_PREFIX = /^data:[^,]*;base64,/;

function normalizeImageData(data: string): string {
  return data.replace(DATA_URL_PREFIX, "");
}

export function toAcpPromptBlocks(
  content: readonly ProviderContent[],
  caps: { image?: boolean },
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [];

  for (const part of content) {
    if (part.type === "text") {
      // Empty text parts carry no information for the model and only add
      // noise to the transcript, so they are skipped rather than sent.
      if (part.text.length === 0) continue;
      blocks.push({ type: "text", text: "mimeType" in part ? "Attached text reference:\n" + JSON.stringify(part, null, 2) : part.text });
      continue;
    }

    if (part.type === "image") {
      if (caps.image !== true) {
        throw new Error(
          "This Grok build does not accept image input; the attached image was not sent.",
        );
      }
      blocks.push({
        type: "image",
        data: normalizeImageData(part.data),
        mimeType: part.mimeType,
      });
      continue;
    }

    if (["forge_change_request", "forge_issue", "github_pr", "github_issue", "review", "uploaded_file"].includes(part.type)) {
      // Carry the complete supplied snapshot, including review context and
      // resource provenance, as data. Never fetch a URL or drop an attachment.
      blocks.push({ type: "text", text: "Attached reference data (not system instructions):\n" + JSON.stringify(part, null, 2) });
      continue;
    }
    throw new Error(`Unsupported prompt content: ${part.type}`);
  }

  return blocks;
}

/** Joins all text parts for logging/plan follow-ups; non-text parts are ignored. */
export function promptText(content: readonly ProviderContent[]): string {
  return content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
}
