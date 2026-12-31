import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decodeExportMetricsServiceRequest, decodeExportTraceServiceRequest } from "../src/proto.js";

const root = path.resolve(import.meta.dirname, "..");
const example = JSON.parse(fs.readFileSync(path.join(root, "docs/telemetry-privacy.md"), "utf8").split("```json")[1].split("```")[0]);
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"))).version;
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

function verifyUsage(trace, metrics) {
  const spans = decodeExportTraceServiceRequest(Buffer.from(trace, "latin1")).resourceSpans[0].scopeSpans[0].spans;
  const usage = spans.filter((span) => ["invoke_agent", "llm", "assistant"].includes(span.name)).map((span) => {
    const count = (field) => span.attributes.find((a) => a.key === "gen_ai.usage." + field)?.value.intValue;
    return [span.name, count("input_tokens"), count("output_tokens"), count("cache_read.input_tokens")];
  });
  assert.deepEqual(usage, [
    ["invoke_agent", "34", "12", "10"], ["llm", "11", "5", "4"], ["llm", "23", "7", "6"],
    ["assistant", undefined, undefined, undefined],
  ]);
  const batch = decodeExportMetricsServiceRequest(Buffer.from(metrics, "latin1")).resourceMetrics[0].scopeMetrics[0];
  const tokens = batch.metrics.find((m) => m.name === "gen_ai.client.token.usage");
  assert.deepEqual(tokens.histogram.dataPoints.map((point) => [
    point.attributes.find((a) => a.key === "gen_ai.token.type").value.stringValue, point.sum,
  ]), [["input", 11], ["output", 5], ["input", 23], ["output", 7]]);
}

test("installed Global and CN hooks filter real OTLP requests and retry from source", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "qoder-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, "appdata"),
    XDG_CONFIG_HOME: path.join(home, "xdg"), XDG_CACHE_HOME: path.join(home, "cache"),
    CODEX_HOME: path.join(home, "codex"), PATH: process.env.PATH, QODER_TEST: "hiddenEnv",
  };
  const requests = [];
  let fail = "";
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, body: Buffer.concat(chunks).toString("latin1") });
    response.writeHead(request.url === fail ? 503 : 200);
    response.end("hiddenResponse");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const endpoint = "http://127.0.0.1:" + server.address().port;
  const opts = { cwd: root, env, stdio: "pipe" };
  const homes = [".qoder", ".qoder-cn"].map((name) => path.join(home, name));
  for (const dir of homes) fs.mkdirSync(dir);

  for (const [i, dir] of homes.entries()) {
    const variant = i ? "cn" : "global";
    const file = path.join(dir, "gtrace.json");
    const installed = path.join(dir, "plugins/cache/qoder-marketplace/qoder-otel-plugin", version);
    const config = { ...structuredClone(example), enabled: true, endpoint, captureContent: i ? "full" : "preview",
      headers: { "X-Token": "hiddenToken" } };
    config.privacy.agents["qoder-cn"] = { categories: { toolResults: false } };
    write(file, config);
    const useShell = !i && process.platform !== "win32";
    const install = (...args) => execFileSync(useShell ? "bash" : process.execPath,
      [useShell ? "scripts/install-local.sh" : "scripts/install-local.mjs", "--variant", variant, ...args],
      { ...opts, env: { ...env, QODER_HOME: dir, QODER_CONFIG_ROOT: path.join(home, variant) } });
    install("--endpoint", endpoint);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).privacy, config.privacy);
    const before = fs.readFileSync(file);
    install("--no-config");
    assert.deepEqual(fs.readFileSync(file), before);
    // Importing the installed helpers must leave the host process and stdin alone.
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      const listeners = process.listeners("unhandledRejection");
      await import("./src/qoder-hook-wrapper.js");
      assert.deepEqual(process.listeners("unhandledRejection"), listeners);
      assert.equal(fs.readFileSync(0, "utf8"), "unused");
    `], { ...opts, cwd: installed, input: "unused" });
    const log = path.join(dir, "qoder-otel-hook.log");
    assert.equal(fs.existsSync(log), false);
    const wrapper = path.join(installed, "src/qoder-hook-wrapper.js");
    const entry = process.platform === "win32" ? wrapper : path.join(home, variant + " hook.js");
    if (entry !== wrapper) fs.symlinkSync(wrapper, entry);
    execFileSync(process.execPath, [entry], { ...opts, cwd: installed, input: "{hiddenMalformed" });
    const failure = JSON.parse(fs.readFileSync(log, "utf8"));
    assert.equal(failure.message, "failed");
    assert.deepEqual(Object.keys(failure).sort(), ["message", "ts"]);
    const check = (...targets) => execFileSync(process.execPath, [path.join(installed, "src/check-privacy.js"), ...targets], opts);
    const cwd = path.join(home, "workspace");
    const project = path.join(cwd, path.basename(dir), "gtrace.json");
    fs.mkdirSync(path.dirname(project), { recursive: true });
    const sample = path.join(home, "privacy-test.json");
    write(sample, example);
    check(sample);
    check(file);
    const hooks = JSON.parse(fs.readFileSync(path.join(installed, "hooks.json")));
    const transcript = path.join(home, variant + ".jsonl");
    const events = [
      ["user", "number 123456789012 and 1234567890123456"],
      ["assistant", [{ type: "thinking", thinking: "privateThought" },
        { type: "tool_use", name: "Skill", id: "call", input: { skill: "privateSkill", command: "command 123456789012" } }],
        { input_tokens: 11, output_tokens: 5, cache_read_input_tokens: 4 }],
      ["user", [{ type: "tool_result", tool_use_id: "call", content: "result 123456789012", is_error: true }]],
      ["assistant", [{ type: "text", text: "reply 123456789012" }],
        { input_tokens: 23, output_tokens: 7, cache_read_input_tokens: 6 }],
    ];
    const save = (rows) => fs.writeFileSync(transcript, rows.map(([type, content, usage], n) => JSON.stringify({
      type, message: { content, usage }, timestamp: new Date(1700000000000 + n * 1000).toISOString(), uuid: String(n),
    })).join("\n"));
    save(events);
    const hook = async (session, event = "Stop") => {
      const command = hooks.hooks[event][0].hooks[0].command;
      const child = spawn(command, { shell: true, cwd: installed, env, stdio: ["pipe", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdin.end(JSON.stringify({ cwd, hook_event_name: event, session_id: session, transcript_path: transcript,
        prompt: "fallback 123456789012", last_assistant_message: "fallbackReply",
        tool_name: "Skill", tool_input: { command: "hiddenArgument" } }));
      assert.equal((await once(child, "exit"))[0], 0);
      assert.doesNotMatch(stderr, /hidden|private|123456789012/);
    };
    await hook("a", "PreToolUse");
    requests.length = 0;
    await Promise.all([hook("a"), hook("a")]);
    assert.deepEqual(requests.map((r) => r.path), ["/v1/traces", "/v1/metrics"]);
    const trace = requests[0].body;
    verifyUsage(trace, requests[1].body);
    assert.equal(trace.split("number [BANK_CARD] and 1234567890123456").length - 1, 3);
    assert.doesNotMatch(trace, /number 123456789012/);
    assert.match(trace, /reply 123456789012/);
    assert.equal(trace.split("command 123456789012").length - 1, 2);
    assert.equal(trace.split("result 123456789012").length - 1, i ? 0 : 2);
    assert.match(trace, /skill:privateSkill/);
    assert.match(requests[1].body, /gen_ai.agent.operation.count/);
    await hook("a");
    assert.equal(requests.length, 2);

    const layered = structuredClone(config);
    layered.privacy.agents["qoder-cn"] = { rules: [{ id: "test-number", replacement: "[CN]" }] };
    write(file, layered);
    write(project, { endpoint: endpoint + "/untrusted", privacy: { defaults: {
      categories: { toolResults: false },
      rules: [{ id: "skill", fieldPath: "gen_ai.tool.call.arguments.skill", action: "drop" }],
    } } });
    check(file, project);
    await hook("layered");
    assert.equal(requests.at(-2).path, "/v1/traces");
    const protectedTrace = requests.at(-2).body;
    assert.equal(protectedTrace.split(i ? "number [CN]" : "number [BANK_CARD]").length - 1, 3);
    assert.doesNotMatch(protectedTrace, /number 123456789012|result 123456789012|privateSkill/);
    assert.doesNotMatch(requests.at(-1).body, /privateSkill/);
    assert.match(protectedTrace, /command 123456789012/);
    assert.match(protectedTrace, /reply 123456789012/);

    write(project, { captureContent: "preview", max_chars: 1000, privacy: {} });
    config.privacy.agents.qoder.categories = { assistantOutput: false, toolArguments: false, toolResults: false };
    config.max_chars = 10;
    write(file, config);
    fail = "/v1/traces";
    await hook("retry");
    assert.match(requests.at(-1).body, /number \[BA/);
    assert.doesNotMatch(requests.at(-1).body, /number 123|private|reply |result |command /);
    fail = "";
    config.captureContent = "none";
    write(file, config);
    await hook("retry");
    const metadataOnly = () => {
      verifyUsage(requests.at(-2).body, requests.at(-1).body);
      assert.match(requests.at(-2).body, /invoke_agent/);
      assert.match(requests.at(-2).body, /tool:Skill/);
      assert.match(requests.at(-1).body, /gen_ai.agent.operation.count/);
      for (const { body } of requests.slice(-2)) assert.doesNotMatch(body, /private|hidden|fallback|number |reply |command |result |input_preview|output_preview|123456789012/);
    };
    metadataOnly();

    fail = "/v1/metrics";
    write(file, { ...example, enabled: true, endpoint });
    await hook("partial");
    fail = "";
    write(file, config);
    const checkpoint = requests.length;
    await hook("partial");
    assert.deepEqual(requests.slice(checkpoint).map((r) => r.path), ["/v1/metrics"]);
    verifyUsage(requests[checkpoint - 2].body, requests.at(-1).body);
    assert.doesNotMatch(requests.at(-1).body, /privateSkill/);

    config.captureContent = "full";
    config.privacy.agents.privateOverride = { rules: [{ id: "hiddenId", category: "hiddenCategory", pattern: "hiddenPattern", action: "mask" }] };
    write(file, config);
    assert.throws(() => check(file), (error) => {
      assert.match(String(error.stderr), /privacy.agents\[0\].rules\[0\].category/);
      assert.doesNotMatch(String(error.stderr), /hidden|private/);
      return true;
    });
    assert.throws(() => check(file, project), (error) => {
      assert.match(String(error.stderr), /user\.privacy.agents\[0\].rules\[0\].category/);
      return true;
    });
    await hook("bad");
    metadataOnly();
    assert.match(fs.readFileSync(path.join(dir, "qoder-otel-hook.log"), "utf8"), /PRIVACY_POLICY_INVALID/);
    save([]);
    write(file, { ...example, enabled: true, endpoint });
    await hook("fallback");
    assert.match(requests.at(-2).body, /fallback \[BANK_CARD\]/);
    assert.doesNotMatch(requests.at(-2).body, /fallback 123456789012/);
    const count = requests.length;
    write(file, { ...example, enabled: false, endpoint });
    await hook("off");
    assert.equal(requests.length, count);
    for (const file of fs.readdirSync(dir, { recursive: true })) {
      if (!file.startsWith("qoder-otel-") || !fs.statSync(path.join(dir, file)).isFile()) continue;
      assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /hidden|private|123456789012|BANK_CARD/);
    }
    fs.writeFileSync(file, "{hiddenMalformed");
    assert.throws(() => check(file), (error) => !String(error.stderr).includes("hiddenMalformed"));
    assert.throws(() => install("--endpoint", endpoint), (error) => !String(error.stderr).includes("hiddenMalformed"));
    assert.equal(fs.readFileSync(file, "utf8"), "{hiddenMalformed");
    t.diagnostic(variant + " installed hooks, CLI fallback, transcript and retry passed");
  }
});
