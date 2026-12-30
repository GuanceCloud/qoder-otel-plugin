import { readFileSync } from "node:fs";
import { policyFor } from "./privacy.js";

let invalid = "config";
try {
  const config = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
  invalid = policyFor(config, "global", true).invalid;
} catch {
  // Do not print the input, file path, or parser error.
}
if (invalid) {
  console.error("PRIVACY_POLICY_INVALID at " + invalid);
  process.exitCode = 1;
} else {
  console.log("Privacy policy is valid.");
}
