import type { Row } from "./schema.ts";
import type { Source } from "./source.ts";
import type { TranscriptProvider } from "./transcripts.ts";

export interface Config {
  readonly sources: readonly Source[];
  readonly sessions?: readonly TranscriptProvider[];
  readonly redact?: (row: Row, source: string) => boolean;
}

export const defineConfig = (config: Config): Config => config;

const credential =
  /\b(?:sk-[\w-]{20,}|gh[pousr]_\w{30,}|github_pat_\w{20,}|xox[abpr]-[\w-]{10,}|AKIA[0-9A-Z]{16})/u;

const field = /\b(?:password|passwd|api[_ -]?key|secret|token)/u;
const secret = new RegExp(String.raw`${credential.source}|${field.source}\s*[:=]\s*\S+`, "iu");

const dialogueSecret = new RegExp(
  String.raw`${credential.source}|["']?${field.source}["']?\s*[:=]\s*(?:bearer\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)`,
  "giu",
);

export const maskDialogue = (text: string): string => {
  const masked = text.replaceAll(dialogueSecret, "[redacted]");

  return masked === "[redacted]" ? "" : masked;
};

export const matchesSecretPattern = (text: string | null): boolean => secret.test(text ?? "");

export const sampleRedaction = (row: Row): boolean =>
  row.type !== "link" && matchesSecretPattern(row.text);
