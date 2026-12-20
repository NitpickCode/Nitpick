export const NITPICK_CHECK_NAME = "Nitpick / review";
export const NITPICK_SERVER_CHECK_NAME = "Nitpick";
export const NITPICK_BOT_LOGIN = "nitpick-ai";
export const LEGACY_NITPICK_BOT_LOGIN = "Nitpick-Bot";
export const GITHUB_ACTIONS_BOT_LOGIN = "github-actions[bot]";

export const SURE_O_METER_THRESHOLD = 80;
export const MAX_DIFF_CHARS = 60_000;
export const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const SMALL_CHANGE_LINE_THRESHOLD = 100;
export const SMALL_CHANGE_FILE_THRESHOLD = 5;
export const LARGE_CHANGE_LINE_THRESHOLD = 400;

export const SENSITIVE_PATH_PATTERNS = [
  /^\.github\/workflows\//i,
  /^action\.yml$/i,
  /(^|\/)[^/]*(auth|permission|secret|token)[^/]*(\/|$)/i,
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/i,
  /(^|\/)Dockerfile(?:\.[^/]*)?$/i,
  /(^|\/)(?:migrations?|db\/migrate)(\/|$)/i,
  /^src\/(index|scoring|constants)\.ts$/i,
  /(^|\/)[^/]*(review|approval)[^/]*(\/|$)/i,
] as const;
