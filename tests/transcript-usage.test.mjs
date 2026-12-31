import assert from "node:assert/strict";
import test from "node:test";
import { policyFor } from "../src/privacy.js";
import { buildSpans, collectLlmEvents, parseTurn, perCallUsage } from "../src/qoder-hook-wrapper.js";
import { buildQoderMetrics } from "../src/qoder-metrics.js";

const user = { type: "user", timestamp: "2026-09-11T02:00:00.000Z", message: { role: "user", content: "Read demo" } };
const result = {
  type: "user", timestamp: "2026-09-11T02:00:02.000Z",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "marker" }] },
};

function assistant(id, input, output, cache) {
  return {
    type: "assistant", uuid: id, timestamp: "2026-09-11T02:00:01.000Z",
    message: {
      role: "assistant", model: "demo/model", content: [{ type: "text", text: "done" }],
      usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cache },
    },
  };
}

function spansFor(events, rows = []) {
  const hook = { session_id: "test-session" };
  const turn = parseTurn(events, hook, { rows, latest: rows.at(-1) });
  return buildSpans({ max_chars: 1000, policy: policyFor({ captureContent: "none" }) }, hook, turn);
}

test("transcript wins over SQLite and input already includes cache reads", () => {
  const rows = [{ usage: { prompt_tokens: 999, completion_tokens: 999 } }];
  const [call] = collectLlmEvents([user, assistant("a", 3648, 49, 2048)], rows);
  assert.deepEqual(perCallUsage(call.tokenInfo.usage), {
    inputTokens: 3648, outputTokens: 49, cachedTokens: 2048, promptTokens: 3648,
  });
});

test("one call uses its last valid snapshot even if a later chunk lacks usage", () => {
  const calls = collectLlmEvents([user, assistant("a", 3648, 20, 2048), assistant("a", 3648, 49, 2048), assistant("a")]);
  assert.equal(calls.length, 1);
  assert.equal(perCallUsage(calls[0].tokenInfo.usage).outputTokens, 49);
});

test("older transcripts fall back to the SQLite row for the same call", () => {
  const legacy = assistant("b");
  delete legacy.message.usage;
  const rows = [{ usage: { prompt_tokens: 999 } }, { usage: { prompt_tokens: 9, completion_tokens: 2, cached_tokens: 3 } }];
  const [root, , second] = spansFor([user, assistant("a", 10, 1, 4), result, legacy], rows);
  assert.equal(second.attributes["gen_ai.usage.input_tokens"], 9);
  assert.equal(root.attributes["gen_ai.usage.input_tokens"], 19);
  assert.equal(root.attributes["gen_ai.usage.output_tokens"], 3);
  assert.equal(root.attributes["gen_ai.usage.cache_read.input_tokens"], 7);
});

test("missing usage stays absent and zero survives on spans without creating token metrics", () => {
  for (const count of [undefined, 0]) {
    const spans = spansFor([user, assistant("a", count, count, count)]);
    for (const { attributes } of spans.slice(0, 2)) {
      assert.equal(attributes["gen_ai.usage.input_tokens"], count);
      assert.equal(attributes["gen_ai.usage.output_tokens"], count);
      assert.equal(attributes["gen_ai.usage.cache_read.input_tokens"], count);
    }
    assert.ok(!buildQoderMetrics(spans).some((m) => m.name === "gen_ai.client.token.usage"));
  }
});

test("content disabled preserves two calls, exact root totals and LLM-only metrics", () => {
  const second = { ...assistant("b", 3735, 13, 3072), timestamp: "2026-09-11T02:00:03.000Z" };
  const spans = spansFor([user, assistant("a", 3648, 49, 2048), result, second]);
  assert.deepEqual(spans.map((s) => s.name), ["invoke_agent", "llm", "llm", "assistant"]);
  const root = spans[0].attributes;
  assert.equal(root["gen_ai.usage.input_tokens"], 7383);
  assert.equal(root["gen_ai.usage.output_tokens"], 62);
  assert.equal(root["gen_ai.usage.cache_read.input_tokens"], 5120);
  assert.equal(spans[1].attributes["gen_ai.request.model"], "demo/model");
  assert.equal(spans.at(-1).attributes["gen_ai.usage.input_tokens"], undefined);
  for (const { attributes } of spans) {
    assert.equal(attributes["gen_ai.input.messages"], undefined);
    assert.equal(attributes["gen_ai.output.messages"], undefined);
  }
  const points = buildQoderMetrics(spans).filter((m) => m.name === "gen_ai.client.token.usage");
  assert.deepEqual(points.map((m) => m.value), [3648, 49, 3735, 13]);
});
