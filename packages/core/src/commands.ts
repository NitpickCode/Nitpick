export interface CommentCommandContext {
  edited: boolean;
  isBot: boolean;
  hasWriteAccess: boolean;
}

export type CommentCommand = "rerun";

export function parseCommentCommand(
  body: string,
  context: CommentCommandContext
): CommentCommand | undefined {
  if (context.edited || context.isBot || !context.hasWriteAccess) return undefined;
  const command = body.trim().match(/^@nitpick\s+rerun\s*$/i);
  return command ? "rerun" : undefined;
}
