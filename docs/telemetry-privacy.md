# Telemetry privacy

Available in this source tree and packages built from it. The published
v0.2.1 package lacks this feature. Merge the example into the active
`gtrace.json`, keeping the existing endpoint, credentials and `enabled` setting.

| Edition | Default file | Agent overrides in that file |
| --- | --- | --- |
| Global | `~/.qoder/gtrace.json` | `qoder` |
| CN | `~/.qoder-cn/gtrace.json` | `qoder`, then `qoder-cn` |

`QODER_HOME` selects the directory. Use `QODER_OTEL_VARIANT=cn` or
`global` for a custom directory. The two files are independent. The plugin
does not read Connector settings or change host transcripts.

## Replace digits in prompts

Save this as `privacy-test.json` for either edition.

```json
{
  "privacy": {
    "agents": {
      "qoder": {
        "rules": [{
          "id": "test-number",
          "category": "userInput",
          "pattern": "\\b[0-9]{12}\\b",
          "action": "replace",
          "replacement": "[BANK_CARD]"
        }]
      }
    }
  }
}
```

`number 123456789012` becomes `number [BANK_CARD]`. Replies, commands,
tool results and 16-digit numbers are unchanged by this rule.

From the package or installed plugin root, check the example and then the
active files offline. The checker reads only the specified files and validates all
overrides without starting Qoder or contacting the receiver.

```sh
node src/check-privacy.js privacy-test.json
node src/check-privacy.js ~/.qoder-cn/gtrace.json
node src/check-privacy.js ~/.qoder/gtrace.json /path/to/project/.qoder/gtrace.json
```

Pass the user file first and the optional project file second. Use
`.qoder-cn` in both paths for CN. Single-file checks require `privacy`.
Paired checks accept `privacy` or `captureContent` in either file.
Missing files named on the command line fail validation.

Each file resolves defaults, `qoder` and any CN override independently.
Rule IDs only override within one file. Project rules see user-filtered
values, including previews. A project cannot restore a disabled category,
increase `max_chars` or relax the capture mode. Either file can set `none`.

At runtime an absent policy uses default credential masking. Invalid settings in any layer disable content. Look for
`PRIVACY_POLICY_INVALID` in the hook log. Indexes start at zero and agent
keys are sorted. Verify matches separately with synthetic inputs.

## Capture and source paths

Set top-level `captureContent` to `preview` (default), `full` or `none`.
Both enabled modes filter before the plugin's `max_chars` limit. Neither
adds new transcript fields. With `none`, metadata such as session IDs,
user identity, file paths, tool names and metrics can still be sent.
The plugin accepts `riskType` for compatibility and emits no risk findings.

All six case-sensitive categories default to enabled. Set
`"categories": {"toolResults": false}` beside `rules` to omit results
including copies in later LLM inputs.

| Category | Source path or limit |
| --- | --- |
| `userInput` | `gen_ai.input.messages.0.content` for the prompt, first LLM input and preview |
| `assistantOutput` | `gen_ai.output.messages.0.content` for replies and preview, `gen_ai.output.thinking` for reasoning parts |
| `toolArguments` | `gen_ai.tool.call.arguments` including LLM calls and derived Skill names and paths |
| `toolResults` | `gen_ai.tool.call.result` including errors and history |
| `systemInstructions` | Typed system/developer blocks inside tools only |
| `attachments` | Typed image/file blocks inside tools only |

Nested blocks also require the parent tool category. No standalone system
prompt or attachment stream is collected. Use source paths across copies.
Use `input_preview` or `output_preview` to further restrict only the root preview.
Append keys, zero-based indexes or single-segment wildcards, for example
`gen_ai.tool.call.arguments.rows.*.number`. Plain text has no child paths.

## Rules

Start with `privacy.defaults`. Agent layers override switches and rules by
`id`, inheriting omitted fields including `enabled`. New rules default on.
Use unique IDs per layer (1–64 ASCII letters, digits, underscores or hyphens).
Supply at least one of `category`, `fieldPath` and `pattern`. All supplied
selectors must match. Patterns use bundled RE2JS syntax without lookaround
or backreferences. A missing pattern selects the whole value.

- `mask` writes `[REDACTED]`. `replace` inserts a literal `replacement`.
- `drop` removes the value even for a partial match. `keep` preserves it.
  Keeping a container skips implicit credentials below it. Explicit child rules still run.
- More specific layers run first, in array order. Whole-value rules win
  over patterns. Patterns use original text. Earlier matches win overlaps
  unless a matching pattern drops the value.

Default credential rules cover `credential-key`, `credential-header`,
`credential-assignment`, `credential-bearer`, `credential-token`,
`credential-private-key-block` and `credential-private-key-remainder`.
Opt in to `email-address`, `phone-number`, `ipv4-address` or `credential-jwt`
with `"enabled": true`. Set it to false to disable a rule.

Limits include 128 rules per layer, 2,048 characters per pattern and 256
per path. Oversized or deeply nested content can be omitted. Existing
logs from older versions may contain raw events and are left untouched.
