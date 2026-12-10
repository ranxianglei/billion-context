import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState } from "../src/state.js";
import { renderVisibleRefs } from "../src/render-refs.js";
import type { CoreMessage } from "../src/types.js";

const draftMessage: CoreMessage = {
  id: "assistant-draft",
  role: "assistant",
  contentType: "text",
  text: "Preparing the tool call.",
};

test("#8390: provisional draft ref is not rendered; finalized ref gets a closed tag", () => {
  const state = createInitialState();
  state.messageRefs = { byRaw: { [draftMessage.id]: "p" }, byRef: {} };

  // The streaming/undrafted view can exist before the host assigns the stable
  // message ref. It must not put that placeholder into persistent text.
  const draft = renderVisibleRefs([draftMessage], state)[0]!;
  assert.equal(draft.text, draftMessage.text);
  assert.doesNotMatch(JSON.stringify(draft), /<acp\b[^>]*>p(?:<\/acp>)?/);

  // Finalization assigns the real ref to the same message before rendering.
  state.messageRefs = {
    byRaw: { [draftMessage.id]: "m00001" },
    byRef: { m00001: draftMessage.id },
  };
  const finalized = renderVisibleRefs([draftMessage], state)[0]!;
  assert.match(finalized.text!, /^<acp tokens="\d+" type="text">m00001<\/acp>\n/);
  assert.doesNotMatch(JSON.stringify(finalized), /<acp\b[^>]*>p(?:<\/acp>)?/);
});
