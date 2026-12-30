import assert from "node:assert/strict";
import { test } from "node:test";
import { filterContent, policyFor } from "../src/privacy.js";

const input = "gen_ai.input.messages.0.content";
const tool = "gen_ai.tool.call.arguments";
const digits = { id: "digits", category: "userInput", pattern: "\\b[0-9]{12}\\b", action: "replace", replacement: "[BANK_CARD]" };
const apply = (rules, value, category = "userInput", path = input) =>
  filterContent(policyFor({ privacy: { defaults: { rules } } }), category, path, value);

test("source, path and pattern are conjunctive, including history roots", () => {
  for (const category of ["userInput", "assistantOutput", "toolArguments", "toolResults", "systemInstructions", "attachments"]) {
    const val = "number 123456789012";
    assert.equal(apply([digits], val, category), category === "userInput" ? "number [BANK_CARD]" : val);
    assert.equal(apply([{ id: "one", category, action: "mask" }], val, category), "[REDACTED]");
  }
  assert.equal(apply([digits], "1234567890123456"), "1234567890123456");
  const rules = [{ ...digits, category: "toolArguments", fieldPath: tool + ".rows.*.number", replacement: "$1$&" }];
  const data = { rows: [{ number: "n 123456789012", other: "123456789012" }] };
  const safe = { rows: [{ number: "n $1$&", other: "123456789012" }] };
  assert.equal(JSON.stringify(apply(rules, data, "toolArguments", tool)), JSON.stringify(safe));
  assert.equal(apply(rules, JSON.stringify(data), "toolArguments", tool), JSON.stringify(safe));
  assert.equal(JSON.stringify(apply(rules, data, "toolResults", tool)), JSON.stringify(data));
});

test("CN inherits common and default settings, including disabled rules", () => {
  const config = { privacy: {
    defaults: { categories: { toolArguments: false }, rules: [{ ...digits, enabled: false }] },
    agents: {
      qoder: { rules: [{ id: "digits", replacement: "common" }] },
      "qoder-cn": { categories: { toolArguments: true }, rules: [{ id: "digits", enabled: true }] },
    },
  } };
  const cn = policyFor(config, "cn");
  const global = policyFor(config, "global");
  assert.equal(filterContent(global, "toolArguments", tool, "a"), undefined);
  assert.equal(filterContent(cn, "toolArguments", tool, "a"), "a");
  assert.equal(filterContent(global, "userInput", input, "123456789012"), "123456789012");
  assert.equal(filterContent(cn, "userInput", input, "123456789012"), "common");
});

test("legacy rules, priority, drop, explicit child rules and credential defaults", () => {
  const legacy = { id: "a", pattern: "abc", action: "replace", replacement: "xyz" };
  const second = { id: "b", pattern: "bc|xyz", action: "mask" };
  assert.equal(apply([legacy, second], "abc xyz"), "xyz [REDACTED]");
  assert.equal(apply([legacy, { ...second, action: "drop" }], "abc"), undefined);
  assert.equal(apply([legacy, { id: "whole", fieldPath: input, action: "keep" }], "abc"), "abc");
  assert.equal(apply([{ id: "email-address", enabled: true }], "a@example.com"), "[REDACTED]");
  assert.equal(apply([], "password=abc"), "password=[REDACTED]");
  const data = { token: "abc", secret: "hidden" };
  assert.equal(apply([], data, "toolArguments", tool).token, "[REDACTED]");
  const result = apply([{ id: "k", fieldPath: tool, action: "keep" }, legacy], data, "toolArguments", tool);
  assert.equal(result.token, "xyz");
  assert.equal(result.secret, "hidden");
});

test("bad overrides close every source and identify only safe fields", () => {
  for (const [field, value] of Object.entries({ pattern: "(secret", category: "UserInput", enabled: "yes", action: "secret", fieldPath: "a..b" })) {
    const policy = policyFor({ privacy: { agents: { privateName: { rules: [{ ...digits, [field]: value }] } } } });
    assert.equal(policy.invalid, "privacy.agents[0].rules[0]." + field);
    assert.equal(filterContent(policy, "userInput", input, "hidden"), undefined);
  }
  for (const privacy of [null, { defaults: { rules: [digits, digits] } }, { agents: [] },
    { defaults: { rules: Array(129).fill(digits) } }, { defaults: { categories: { userInput: null } } }]) {
    assert.equal(policyFor({ privacy }).closed, true);
  }
});

test("typed blocks require parent and nested categories, with bounded traversal", () => {
  const data = [{ type: "image", data: "private" }, { role: "developer", text: "hidden" }];
  const policy = policyFor({ privacy: { defaults: { categories: { attachments: false, systemInstructions: false } } } });
  assert.deepEqual(filterContent(policy, "toolResults", tool, data), []);
  assert.equal(filterContent(policy, "toolResults", tool, JSON.stringify(data)), "[]");
  let deep = "private";
  for (let i = 0; i < 100; i++) deep = { nested: deep };
  assert.doesNotMatch(JSON.stringify(apply([], deep, "toolArguments", tool)), /private/);
  assert.equal(apply([], "a".repeat(256001)), undefined);
  assert.equal(apply([{ id: "many", pattern: "a", action: "mask" }], "a".repeat(9000)), undefined);
  assert.equal(apply([{ id: "safe", pattern: "(a+)+$", action: "drop" }], "a".repeat(50000)), undefined);
});
