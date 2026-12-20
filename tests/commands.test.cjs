const test = require("node:test");
const assert = require("node:assert/strict");
const { parseCommentCommand } = require("../.test-dist/packages/core/src/commands.js");

const trustedComment = { edited: false, isBot: false, hasWriteAccess: true };

test("rerun command accepts only an unedited writer's exact command", () => {
  assert.equal(parseCommentCommand("@nitpick rerun", trustedComment), "rerun");
  assert.equal(parseCommentCommand("  @Nitpick   rerun  ", trustedComment), "rerun");
  assert.equal(parseCommentCommand("@nitpick rerun now", trustedComment), undefined);
  assert.equal(parseCommentCommand("@nitpick rerun", { ...trustedComment, edited: true }), undefined);
  assert.equal(parseCommentCommand("@nitpick rerun", { ...trustedComment, isBot: true }), undefined);
  assert.equal(parseCommentCommand("@nitpick rerun", { ...trustedComment, hasWriteAccess: false }), undefined);
});
