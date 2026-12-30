import { RE2JS } from "./vendor/re2js/index.js";

const categories = ["userInput", "assistantOutput", "toolArguments", "toolResults", "systemInstructions", "attachments"];
const label = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const mask = "[REDACTED]";
const sensitive = /authorization|cookie|password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credential/i;

// Match the Connector credential and opt-in rule IDs. Only trusted built-ins
// may retain a captured label. Configured replacements are always literal.
function builtin(id, pattern, replacement, prefix) {
  return {
    id, pattern: RE2JS.compile(pattern), enabled: id.startsWith("credential-") && id !== "credential-jwt",
    action: replacement ? "replace" : "mask", replacement, prefix, implicit: true,
  };
}
const builtins = [
  { id: "credential-key", enabled: true, key: true, action: "mask", implicit: true },
  builtin("credential-private-key-block", String.raw`(?is)-----BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----.*?-----END[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----`, "[REDACTED PRIVATE KEY]"),
  builtin("credential-private-key-remainder", String.raw`(?is)-----BEGIN[ \t]+(?:[A-Z0-9]+[ \t]+)*PRIVATE[ \t]+KEY-----.*`, "[REDACTED PRIVATE KEY]"),
  builtin("credential-header", String.raw`(?im)\b(authorization|cookie)\s*:\s*[^\r\n]+`, mask, ": "),
  builtin("credential-assignment", String.raw`(?i)\b(password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key)\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)`, mask, "="),
  builtin("credential-bearer", String.raw`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`, "Bearer [REDACTED]"),
  builtin("credential-token", String.raw`(?i)\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b`),
  builtin("phone-number", String.raw`(?:\+86[ .-]?)?\b1[3-9][0-9]{9}\b|(?:\+?\b1[ .-])?(?:\([2-9][0-9]{2}\)[ .-]?|\b[2-9][0-9]{2}[ .-])[2-9][0-9]{2}[ .-][0-9]{4}\b`),
  builtin("email-address", String.raw`(?i)\b[A-Z0-9_%+.-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}\b`),
  builtin("ipv4-address", String.raw`\b(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\b`),
  builtin("credential-jwt", String.raw`\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{8,}`),
];

const completeKey = builtins.find((rule) => rule.id === "credential-private-key-block").pattern;
const incompleteKey = builtins.find((rule) => rule.id === "credential-private-key-remainder").pattern;

class PolicyError extends Error {}

function requireValid(condition, path) {
  if (!condition) throw new PolicyError(path);
}

function object(value, path, keys) {
  requireValid(value && typeof value === "object" && !Array.isArray(value), path);
  if (keys) requireValid(Object.keys(value).every((key) => keys.includes(key)), path);
  return value;
}

function compile(pattern, path) {
  try {
    const regex = RE2JS.compile(pattern);
    if (regex.programSize() <= 4096) return regex;
  } catch {
    // Parser diagnostics can include the entire pattern.
  }
  throw new PolicyError(path);
}

function layer(parent, section, path, budget) {
  object(section, path, ["categories", "rules"]);
  const flags = { ...parent.flags };
  if (section.categories !== undefined) {
    object(section.categories, path + ".categories", categories);
    for (const [name, value] of Object.entries(section.categories)) {
      requireValid(typeof value === "boolean", path + ".categories." + name);
      flags[name] = value;
    }
  }
  const { rules = [] } = section;
  requireValid(Array.isArray(rules) && rules.length <= 128, path + ".rules");
  const remaining = new Map(parent.rules.map((rule) => [rule.id, rule]));
  const first = new Map();
  for (const [index, patch] of rules.entries()) {
    const at = path + ".rules[" + index + "]";
    requireValid(++budget.count <= 512, at);
    object(patch, at, ["id", "category", "fieldPath", "pattern", "action", "replacement", "enabled", "riskType"]);
    const { id, fieldPath, pattern, replacement, riskType } = patch;
    requireValid(label(id) && !first.has(id), at + ".id");
    const base = remaining.get(id);
    const rule = { enabled: true, ...base, ...patch, implicit: false };
    requireValid(typeof rule.enabled === "boolean", at + ".enabled");
    requireValid(rule.category === undefined || categories.includes(rule.category), at + ".category");
    requireValid(["mask", "replace", "drop", "keep"].includes(rule.action), at + ".action");
    requireValid(riskType === undefined || riskType === "" || label(riskType), at + ".riskType");
    requireValid(replacement === undefined || (typeof replacement === "string" && replacement.length <= 1024), at + ".replacement");
    if (fieldPath !== undefined) {
      requireValid(typeof fieldPath === "string" && fieldPath.length <= 256 &&
        (!fieldPath || fieldPath.split(".").every((key) => key === "*" || label(key))), at + ".fieldPath");
      rule.path = fieldPath ? fieldPath.split(".") : undefined;
      if (fieldPath) rule.key = false;
    }
    if (pattern !== undefined) {
      requireValid(typeof pattern === "string" && pattern.length <= 2048, at + ".pattern");
      rule.pattern = pattern ? compile(pattern, at + ".pattern") : undefined;
      rule.key = false;
    }
    if (replacement !== undefined || pattern !== undefined || rule.action !== "replace") rule.prefix = undefined;
    requireValid(rule.category || rule.path || rule.pattern || rule.key, at + ".selectors");
    first.set(id, rule);
    remaining.delete(id);
  }
  return { flags, rules: [...first.values(), ...remaining.values()] };
}

export function policyFor(config, variant, check = false) {
  try {
    object(config, "config");
    const { captureContent = "preview", privacy = {} } = config;
    requireValid(["none", "preview", "full"].includes(captureContent), "captureContent");
    requireValid(!check || config.privacy !== undefined, "privacy");
    object(privacy, "privacy", ["defaults", "agents"]);
    const { defaults = {}, agents = {} } = privacy;
    object(agents, "privacy.agents");
    const names = Object.keys(agents).sort();
    requireValid(names.length <= 128, "privacy.agents");
    const budget = { count: 0 };
    const shared = layer({ flags: {}, rules: builtins }, defaults, "privacy.defaults", budget);
    // The common Qoder layer also supplies inherited IDs to the CN override.
    const read = (key, parent) => Object.hasOwn(agents, key)
      ? layer(parent, agents[key], "privacy.agents[" + names.indexOf(key) + "]", budget) : parent;
    const common = read("qoder", shared);
    const cn = read("qoder-cn", common);
    for (const name of names) {
      if (name !== "qoder" && name !== "qoder-cn") read(name, shared);
    }
    const selected = variant === "cn" ? cn : common;
    return { ...selected, rules: selected.rules.filter((r) => r.enabled), closed: captureContent === "none" };
  } catch (error) {
    return { closed: true, invalid: error instanceof PolicyError ? error.message : "privacy" };
  }
}

// Files are separate trust boundaries. Resolve ID inheritance inside each
// file, then pass only protected values to the next file. Never concatenate
// rule lists: a project whole-field keep could defeat a user pattern.
export function policyForFiles(files, variant, check = false) {
  const stages = [];
  const flags = {};
  let captureContent;
  for (const [name, config] of files) {
    const stage = policyFor(config, variant);
    if (stage.invalid) {
      const invalid = files.length === 1 ? stage.invalid : name + "." + stage.invalid;
      return { closed: true, invalid, captureContent: "none" };
    }
    if (name === "user") captureContent = config.captureContent ?? "preview";
    if (stage.closed) captureContent = "none";
    if (captureContent === "full" && config.captureContent === "preview") captureContent = "preview";
    for (const [category, enabled] of Object.entries(stage.flags)) {
      if (!enabled) flags[category] = false;
    }
    // Apply the user's built-ins once. A project can add explicit rules,
    // including opt-ins, without changing the user's credential settings.
    if (name !== "user") stage.rules = stage.rules.filter((rule) => !rule.implicit);
    if (name === "user" || stage.rules.length) stages.push(stage);
  }
  if (check && !files.some(([, config]) => config.privacy !== undefined ||
    (files.length > 1 && config.captureContent !== undefined))) {
    return { closed: true, invalid: "privacy", captureContent: "none" };
  }
  return { stages, flags, closed: captureContent === "none", captureContent: captureContent ?? "preview" };
}

const maxChars = 256_000;

function render(value, rules, budget) {
  const text = String(value);
  let edits = [];
  let count = 0;
  for (const rule of rules) {
    if (!rule.pattern) continue;
    budget.work += text.length + 1;
    if (budget.work > 16_000_000) return undefined;
    let offset = 0;
    if (rule.pattern === incompleteKey) {
      const keys = completeKey.matcher(text);
      while (keys.find()) offset = keys.end();
    }
    const matcher = rule.pattern.matcher(text.slice(offset));
    const additions = [];
    let cursor = 0;
    while (matcher.find()) {
      if (rule.action === "drop" || ++count > 8192) return undefined;
      let start = offset + matcher.start();
      const end = offset + matcher.end();
      while (cursor < edits.length && edits[cursor].end <= start && edits[cursor].start < start) cursor++;
      if (cursor < edits.length && (edits[cursor].start < end || edits[cursor].start === start)) {
        if (!rule.implicit) continue;
        // An explicit pattern may claim only part of a credential.
        for (let i = cursor; i < edits.length && edits[i].start < end; i++) {
          if (start < edits[i].start) additions.push({ start, end: edits[i].start, insert: mask });
          start = Math.max(start, edits[i].end);
        }
        if (start < end) additions.push({ start, end, insert: mask });
        continue;
      }
      const insert = rule.action === "keep" ? text.slice(start, end)
        : rule.action === "mask" ? mask
        : rule.prefix ? matcher.group(1) + rule.prefix + rule.replacement : rule.replacement ?? "";
      additions.push({ start, end, insert });
    }
    if (additions.length) edits = edits.concat(additions).sort((a, b) => a.start - b.start);
  }
  if (!edits.length) return value;
  let out = "";
  let offset = 0;
  for (const { start, end, insert } of edits) {
    out += text.slice(offset, start) + insert;
    if (out.length > maxChars) return undefined;
    offset = end;
  }
  out += text.slice(offset);
  return out.length > maxChars ? undefined : out === text ? value : out;
}

const attachment = new Set(["image", "image_url", "input_image", "audio", "file", "attachment", "document", "video"]);

// Each source is filtered before building any derived fields. Never fall back
// to raw text on an omitted value, exhausted budget or matcher error.
export function filterContent(policy, category, path, value, previewPath) {
  if (value == null || policy.closed || policy.flags[category] === false || !categories.includes(category)) return undefined;
  for (const stage of policy.stages ?? [policy]) {
    const current = { ...stage, flags: policy.flags };
    value = filterStage(current, category, path, value);
    if (previewPath && value !== undefined) {
      current.rules = current.rules.filter((rule) => rule.path);
      if (current.rules.length) value = filterStage(current, category, previewPath, value);
    }
    if (value === undefined) return undefined;
  }
  return value;
}

function filterStage(policy, category, path, value) {
  const budget = { nodes: 0, chars: 0, work: 0, output: 0 };
  const tool = category === "toolArguments" || category === "toolResults";
  function walk(item, source, segments, depth, implicit) {
    if (depth > 16 || ++budget.nodes > 8192) return undefined;
    if (item == null) return item;
    if (typeof item === "string") {
      budget.chars += item.length;
      if (budget.chars > maxChars) return undefined;
    }
    let encoded = false;
    const original = item;
    if (tool && typeof item === "string" && /^\s*[[{]/.test(item)) {
      try {
        item = JSON.parse(item);
        encoded = true;
      } catch {
        // Plain text still receives pattern rules.
      }
    }
    if (typeof item === "object") {
      if (attachment.has(item.type) || /^(image|audio|video)\//i.test(item.mimeType ?? "")) {
        if (policy.flags.attachments === false) return undefined;
        source = "attachments";
      }
      if (["system", "developer"].includes(item.role) || ["system", "developer", "system_instruction"].includes(item.type)) {
        source = "systemInstructions";
      }
      if (policy.flags[source] === false) return undefined;
    }
    const rules = policy.rules.filter((r) =>
      (implicit || !r.implicit) && (!r.category || r.category === source) &&
      (!r.key || sensitive.test(segments.at(-1))) &&
      (!r.path || (r.path.length === segments.length && r.path.every((k, i) => k === "*" || k === segments[i]))));
    const whole = rules.find((r) => !r.pattern);
    if (whole?.action === "drop") return undefined;
    if (whole?.action === "mask" || whole?.action === "replace" || typeof item !== "object") {
      const safe = whole?.action === "mask" ? mask : whole?.action === "replace" ? whole.replacement ?? ""
        : whole ? item : render(item, rules, budget);
      budget.output += typeof safe === "string" ? safe.length : 0;
      return budget.output > maxChars ? undefined : safe;
    }

    const entries = Object.entries(item);
    if (entries.length > 8192 - budget.nodes) return undefined;
    const result = Array.isArray(item) ? [] : Object.create(null);
    for (const [key, child] of entries) {
      budget.chars += key.length;
      if (budget.chars > maxChars) return undefined;
      const filtered = walk(child, source, [...segments, key], depth + 1, implicit && !whole);
      if (filtered === undefined) continue;
      if (Array.isArray(result)) result.push(filtered);
      else result[key] = filtered;
    }
    if (!encoded) return result;
    const serialized = JSON.stringify(result);
    const scoped = whole ? [] : rules.filter((r) => r.path && r.pattern);
    const filtered = render(original, scoped, budget);
    if (serialized === JSON.stringify(item)) return filtered;
    // Never restore redacted children by replaying a parent string edit.
    return filtered === original ? render(serialized, scoped, budget) : undefined;
  }
  try {
    return walk(value, category, path.split("."), 0, true);
  } catch {
    return undefined;
  }
}
