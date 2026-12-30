import { readJsonIfExists } from "./qoder-config.js";
import { policyForFiles } from "./privacy.js";

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2) {
  console.error("Usage: node src/check-privacy.js USER_FILE [PROJECT_FILE]");
  process.exitCode = 1;
} else {
  const files = args.map((file, index) => [index ? "project" : "user", readJsonIfExists(file)]);
  // policyFor validates all overrides, including the complete CN chain.
  const { invalid } = policyForFiles(files, "global", true);
  if (invalid) {
    console.error("PRIVACY_POLICY_INVALID at " + invalid);
    process.exitCode = 1;
  } else {
    console.log("Privacy policy is valid.");
  }
}
