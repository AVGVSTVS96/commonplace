import { homedir } from "node:os";
import path from "node:path";

const claudeConfigDirs = (extra?: readonly string[]): readonly string[] => {
  if (extra !== undefined && extra.length > 0) {
    return [...new Set(extra)];
  }

  const many = process.env["CLAUDE_CONFIG_DIRS"]
    ?.split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir !== "");

  if (many !== undefined && many.length > 0) {
    return [...new Set(many)];
  }

  return [process.env["CLAUDE_CONFIG_DIR"] ?? `${homedir()}/.claude`];
};

export const claudeProjects = (dirs?: readonly string[]) =>
  claudeConfigDirs(dirs).map((base) => `${base}/projects`);

export const codexSessions = () => {
  const home = process.env["CODEX_HOME"] ?? `${homedir()}/.codex`;

  return [`${home}/sessions`, `${home}/archived_sessions`];
};

export const piSessions = () =>
  `${process.env["PI_CODING_AGENT_DIR"] ?? `${homedir()}/.pi/agent`}/sessions`;

const injected =
  /(?:# AGENTS\.md instructions.*\n+)?<(?<tag>system-reminder|environment_context|user_instructions|INSTRUCTIONS|permissions instructions|t3_code_instructions)>[\s\S]*?<\/\k<tag>>/gu;

const commands =
  /<(?<tag>local-command-(?:stdout|stderr|caveat)|bash-(?:input|stdout|stderr)|user_shell_command|task-notification|command-(?:name|message|args))>[\s\S]*?<\/\k<tag>>/gu;

export const stripInjected = (text: string) => text.replaceAll(injected, "");

export const userText = (text: string) => stripInjected(text.replaceAll(commands, "")).trim();
