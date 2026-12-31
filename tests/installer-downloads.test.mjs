import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

const mirror = "https://mirror.example/agent_plugins/";
const base = mirror + "qoder-otel-plugin/";
const github = "https://github.com/GuanceCloud/qoder-otel-plugin/releases/";
const archive = "qoder-otel-plugin.tar.gz";
const override = "https://custom.example/archive.tar.gz";
const cases = [
  ["latest", mirror, "", "", base + archive],
  ["1.2.3", mirror.slice(0, -1), "", "", base + "qoder-otel-plugin-v1.2.3.tar.gz"],
  ["v1.2.3", mirror, "custom.tar.gz", "", base + "custom.tar.gz"],
  ["latest", mirror, "", override, override],
  ["1.2.3", "", "", "", github + "download/v1.2.3/" + archive],
  ["latest", "", "", "", github + "latest/download/" + archive],
];

const ps = process.platform === "win32" ? "powershell" : "pwsh";
for (const shell of ["bash", ps]) {
  const available = spawnSync(shell, shell === "bash" ? ["--version"] : ["-NoProfile", "-Command", "exit 0"]).status === 0;
  for (const [version, endpoint, asset, url, expected] of cases) {
    test(`${shell} requests ${expected}`, { skip: !available }, t => {
      const home = mkdtempSync(join(tmpdir(), "qoder-download-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const log = join(home, "requests");
      const env = {
        ...process.env, HOME: home, USERPROFILE: home, QODER_HOME: join(home, ".qoder"),
        PATH: home + delimiter + process.env.PATH, REQUEST_LOG: log, OSS_ENDPOINT: endpoint,
        QODER_OTEL_NODE: process.execPath, QODER_OTEL_REPO: "", QODER_OTEL_RELEASE_API_URL: "",
        QODER_OTEL_RELEASE_ASSET_NAME: asset, QODER_OTEL_ARCHIVE_URL: url,
      };
      // Stop at the download boundary and record every request, including API lookups.
      writeFileSync(join(home, "curl"), '#!/bin/bash\necho "${!#}" >> "$REQUEST_LOG"\nexit 22\n', { mode: 0o755 });
      const args = shell === "bash" ? ["scripts/install.sh", version, "--variant", "global"] :
        ["-NoProfile", "-Command", `
          function Invoke-WebRequest([switch]$UseBasicParsing, $Uri, $OutFile) {
            Add-Content -Encoding ascii -Path $env:REQUEST_LOG -Value $Uri
            throw "Download intercepted"
          }
          & ./scripts/install.ps1 -Version ${version} -Variant cn
        `];
      const result = spawnSync(shell, args, { env, encoding: "utf8" });
      assert.notEqual(result.status, 0);
      const requests = readFileSync(log, "utf8").trim().split(/\r?\n/);
      const api = shell === "bash" && !endpoint && version === "latest"
        ? ["https://api.github.com/repos/GuanceCloud/qoder-otel-plugin/releases/latest"] : [];
      assert.deepEqual(requests, [...api, expected]);
    });
  }
}
