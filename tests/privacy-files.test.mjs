import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/qoder-config.js";
import { filterContent } from "../src/privacy.js";

const example = JSON.parse(fs.readFileSync(new URL("../docs/telemetry-privacy.md", import.meta.url), "utf8").split("```json")[1].split("```")[0]);
const prompt = (config) => filterContent(config.policy, "userInput", "gen_ai.input.messages.0.content", "number 123456789012");

for (const variant of ["global", "cn"]) {
  const dir = variant === "cn" ? ".qoder-cn" : ".qoder";
  function setup(t, user, project) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-files-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const cwd = path.join(home, "project");
    const files = [home, cwd].map((base, i) => {
      const folder = path.join(base, dir);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, "gtrace.json");
      fs.writeFileSync(file, JSON.stringify(i ? project : user));
      return file;
    });
    const check = spawnSync(process.execPath, [path.join(import.meta.dirname, "../src/check-privacy.js"), ...files], {
      cwd, env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: cwd, CODEX_HOME: cwd }, encoding: "utf8",
    });
    return { config: resolveConfig({ home, cwd, variant, qoderHome: path.join(home, dir), configRoot: cwd }), check };
  }

  test(variant + " preserves user rules alongside project category restrictions", (t) => {
    const user = structuredClone(example);
    user.privacy.agents["qoder-cn"] = { rules: [{ id: "test-number", replacement: "[CN]" }] };
    const { config, check } = setup(t, user, { timeout_ms: 1234, privacy: { defaults: { categories: { toolResults: false } } } });
    assert.equal(prompt(config), variant === "cn" ? "number [CN]" : "number [BANK_CARD]");
    assert.equal(filterContent(config.policy, "toolResults", "gen_ai.tool.call.result", "secret"), undefined);
    assert.equal(config.timeout_ms, 1234);
    assert.equal(check.status, 0);
  });

  test(variant + " keeps none when a project asks for preview", (t) => {
    const { config, check } = setup(t, { captureContent: "none" }, { captureContent: "preview" });
    assert.equal(prompt(config), undefined);
    assert.equal(config.captureContent, "none");
    assert.equal(check.status, 0);
  });

  test(variant + " rejects invalid settings on either side without echoing values", (t) => {
    const bad = { privacy: { defaults: { rules: [{ id: "hiddenId", category: "hiddenCategory", pattern: "hiddenValue", action: "mask" }] } } };
    for (const i of [0, 1]) {
      const { config, check } = setup(t, i ? example : bad, i ? bad : { privacy: {} });
      assert.equal(prompt(config), undefined);
      const where = (i ? "project" : "user") + ".privacy.defaults.rules[0].category";
      assert.equal(config.policy.invalid, where);
      assert.equal(check.status, 1);
      assert.equal(check.stderr.trim(), "PRIVACY_POLICY_INVALID at " + where);
    }
  });

  test(variant + " keeps user limits and applies project rules to sanitized values", (t) => {
    const user = structuredClone(example);
    user.captureContent = "preview";
    user.max_chars = 12;
    user.privacy.defaults = { categories: { toolArguments: false } };
    const project = { captureContent: "full", max_chars: 1000, privacy: { defaults: {
      categories: { toolArguments: true }, rules: [
        { id: "test-number", category: "userInput", action: "keep" },
        { id: "result", category: "toolResults", action: "mask" },
      ],
    } } };
    const { config } = setup(t, user, project);
    assert.equal(prompt(config), "number [BANK_CARD]");
    assert.equal(config.captureContent, "preview");
    assert.equal(config.max_chars, 12);
    assert.equal(filterContent(config.policy, "toolArguments", "gen_ai.tool.call.arguments", "hidden"), undefined);
    assert.equal(filterContent(config.policy, "toolResults", "gen_ai.tool.call.result", "hidden"), "[REDACTED]");
  });
}
