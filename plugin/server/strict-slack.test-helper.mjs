// What a person sees in a Slack menu fed by an app, as strict as Slack is documented and was measured to be. The first
// fake took any answer, and the real one showed "Nothing could be found" (2026-12-23).
//
// Slack gives no error for an answer it won't use: a late one (3 s) or a wrong one leaves the previous list standing
// (measured by others: slack.green/en/blog/slack-block-kit-select-menu, 2026-10). With no previous list there is nothing.
// Only `text` and `value` are in Slack's example for an external list, so only those are allowed here. Whether Slack
// refuses a `description` there isn't known; this answers without needing it. Lengths count &, < and > as Slack sends them.
const NOTHING = "Nothing could be found.";
const size = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").length;
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function optionProblem(option) {
  for (const key of Object.keys(option)) if (!["text", "value"].includes(key)) return `field ${key}`;
  const { text, value } = option;
  if (text?.type !== "plain_text" || typeof text.text !== "string") return "text isn't plain_text";
  for (const key of Object.keys(text)) if (!["type", "text"].includes(key)) return `text field ${key}`;
  if (text.text.trim() === "" || text.text !== text.text.trim()) return "text is empty or has outer spaces";
  if (size(text.text) > 75) return "text over 75";
  if (/[\u0000-\u001f\u007f]/.test(text.text)) return "control character";
  if (LONE.test(text.text)) return "half a character";
  if (typeof value !== "string" || value === "" || value.length > 150) return "value";
  return null;
}

export function answerProblem(payload) {
  if (payload === undefined || payload === null) return "no payload in the ack";
  if (Object.keys(payload).join() !== "options" || !Array.isArray(payload.options)) return "not { options }";
  if (payload.options.length > 100) return "over 100 options";
  if (new Set(payload.options.map((o) => o.value)).size !== payload.options.length) return "a value twice";
  for (const option of payload.options) { const problem = optionProblem(option); if (problem) return problem; }
  return null;
}

/** A menu in an open pop-up: `answer(payload, ms)` is one reply to a typed search; returns the rows shown. */
export function slackMenu() {
  let shown = null;
  return {
    answer(payload, ms = 0) {
      if (ms <= 3_000 && answerProblem(payload) === null) shown = payload.options.map((o) => o.text.text);
      return shown === null || shown.length === 0 ? NOTHING : shown;
    },
  };
}
