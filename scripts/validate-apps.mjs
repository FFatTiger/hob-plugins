#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP_ID_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ICON_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/i;
const ALLOWED_TOP_FIELDS = new Set([
  "id",
  "version",
  "name",
  "description",
  "icon",
  "run",
  "setup",
  "web",
  "autostart",
  "config",
  "minHobVersion",
  "license",
  "homepage",
]);
const CONFIG_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONFIG_FIELDS = new Set(["type", "title", "description", "required", "default", "options", "multiple", "sensitive", "min", "max"]);
const CONFIG_TYPES = new Set(["string", "number", "boolean", "file", "directory"]);

export const FORBIDDEN_FILES = new Set([".env", ".env.local", ".env.production", ".env.development", "id_rsa", "id_ed25519", "secrets.json", "credentials.json"]);
export const FORBIDDEN_EXT_RE = /\.(?:pem|key|p12|pfx)$/i;

export const SECRET_PATTERNS = [
  { name: "private key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "sk-* API key", re: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|live_[A-Za-z0-9]{16,}|test_[A-Za-z0-9]{16,}|[A-Za-z0-9_-]{20,})\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "GitLab token", re: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { name: "npm token", re: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { name: "Bearer token", re: /Bearer\s+(?!\$\{)[A-Za-z0-9._-]{24,}/ },
  { name: "hardcoded secret", re: /(?:api[_-]?key|api[_-]?secret|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|private[_-]?key|token|password|passwd)["']?\s*[:=]\s*["'](?!\$\{|<|your[_-]|example|placeholder|changeme|dummy|test)[A-Za-z0-9/+=_.-]{16,}["']/i },
];

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function validateRelativeFile(dir, raw, field) {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`${field} must be a non-empty relative path`);
  const rel = raw.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(rel) || rel.startsWith("//")) throw new Error(`${field} must be a relative path inside the app directory, not a URL`);
  if (rel.includes("\\") || isAbsolute(rel) || /[?#\x00-\x1f]/.test(rel)) throw new Error(`${field} contains an unsafe path: ${rel}`);
  if (rel.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`${field} must stay inside the app directory: ${rel}`);
  const base = resolve(dir);
  const target = resolve(base, `.${rel.startsWith("/") ? rel : `/${rel}`}`);
  if (target !== base && !target.startsWith(`${base}${sep}`)) throw new Error(`${field} escapes the app directory: ${rel}`);
  return target;
}

function validateConfig(raw) {
  if (!isObject(raw)) throw new Error("config must be an object");
  for (const [key, value] of Object.entries(raw)) {
    if (!CONFIG_KEY_RE.test(key) || !isObject(value)) throw new Error(`config.${key} is invalid`);
    for (const field of Object.keys(value)) {
      if (!CONFIG_FIELDS.has(field)) throw new Error(`config.${key} has unknown field ${field}`);
    }
    if (!CONFIG_TYPES.has(String(value.type))) throw new Error(`config.${key}.type must be string, number, boolean, file, or directory`);
    for (const field of ["title", "description"]) {
      if (value[field] !== undefined && typeof value[field] !== "string") throw new Error(`config.${key}.${field} must be a string`);
    }
    for (const field of ["required", "multiple", "sensitive"]) {
      if (value[field] !== undefined && typeof value[field] !== "boolean") throw new Error(`config.${key}.${field} must be a boolean`);
    }
    for (const field of ["min", "max"]) {
      if (value[field] !== undefined && (typeof value[field] !== "number" || !Number.isFinite(value[field]))) throw new Error(`config.${key}.${field} must be a number`);
    }
    if (typeof value.min === "number" && typeof value.max === "number" && value.min > value.max) throw new Error(`config.${key}.min cannot exceed max`);
    const itemType = value.type === "number" ? "number" : value.type === "boolean" ? "boolean" : "string";
    const validItem = (item) => typeof item === itemType && (typeof item !== "number" || Number.isFinite(item));
    if (value.options !== undefined && (!Array.isArray(value.options) || !value.options.every(validItem))) throw new Error(`config.${key}.options is invalid`);
    if (value.default !== undefined && !(value.multiple ? Array.isArray(value.default) && value.default.every(validItem) : validItem(value.default))) {
      throw new Error(`config.${key}.default is invalid`);
    }
  }
}

export function validateAppDir(appDir, expectedId) {
  const manifestPath = join(appDir, "app.json");
  if (!existsSync(manifestPath)) throw new Error(`Missing app.json in ${appDir}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!isObject(manifest)) throw new Error("app.json must be a JSON object");
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_TOP_FIELDS.has(key)) throw new Error(`app.json has unknown field: ${key}`);
  }
  if (typeof manifest.id !== "string" || !APP_ID_RE.test(manifest.id)) {
    throw new Error("app.json.id must be 1-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit");
  }
  if (expectedId && manifest.id !== expectedId) {
    throw new Error(`app.json.id (${manifest.id}) must match directory name (${expectedId})`);
  }
  if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version)) {
    throw new Error("app.json.version must be a valid semver string (e.g. 1.0.0)");
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    throw new Error("app.json.name must be a non-empty string");
  }
  if (typeof manifest.description !== "string" || !manifest.description.trim()) {
    throw new Error("app.json.description must be a non-empty string");
  }
  if (typeof manifest.web !== "boolean") {
    throw new Error("app.json.web must be a boolean");
  }
  if (typeof manifest.autostart !== "boolean") {
    throw new Error("app.json.autostart must be a boolean");
  }
  if (typeof manifest.license !== "string" || !manifest.license.trim()) {
    throw new Error("app.json.license must be a non-empty string");
  }
  if (manifest.run !== undefined && (typeof manifest.run !== "string" || !manifest.run.trim())) {
    throw new Error("app.json.run must be a non-empty string when provided");
  }
  if (!manifest.web && !manifest.run) {
    throw new Error("app.json must set web: true or provide a run command");
  }
  if (manifest.web && !manifest.run) {
    const indexHtml = join(appDir, "index.html");
    if (!existsSync(indexHtml) || lstatSync(indexHtml).isSymbolicLink() || !statSync(indexHtml).isFile()) {
      throw new Error("Static web app (web: true without run) must contain index.html");
    }
  }
  if (manifest.setup !== undefined && (typeof manifest.setup !== "string" || !manifest.setup.trim())) {
    throw new Error("app.json.setup must be a non-empty string when provided");
  }
  if (manifest.icon !== undefined) {
    const iconFile = validateRelativeFile(appDir, manifest.icon, "app.json.icon");
    if (!ICON_EXT_RE.test(iconFile)) throw new Error("app.json.icon must point to an image file (png, jpg, jpeg, gif, webp, avif, svg, ico)");
    if (!existsSync(iconFile) || lstatSync(iconFile).isSymbolicLink() || !statSync(iconFile).isFile()) {
      throw new Error(`app.json.icon file does not exist: ${manifest.icon}`);
    }
  }
  if (manifest.minHobVersion !== undefined && (typeof manifest.minHobVersion !== "string" || !SEMVER_RE.test(manifest.minHobVersion))) {
    throw new Error("app.json.minHobVersion must be a valid semver string when provided");
  }
  if (manifest.homepage !== undefined) {
    if (typeof manifest.homepage !== "string" || !manifest.homepage.trim()) throw new Error("app.json.homepage must be a URL string");
    let parsed;
    try { parsed = new URL(manifest.homepage); } catch { throw new Error("app.json.homepage is not a valid URL"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("app.json.homepage must use http or https");
  }
  if (manifest.config !== undefined) validateConfig(manifest.config);
  return manifest;
}

export function scanSecretsInDir(rootDir) {
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".git" || name === "node_modules") continue;
      const fullPath = join(dir, name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) throw new Error(`Symbolic link is not allowed: ${fullPath}`);
      if (stat.isDirectory()) { walk(fullPath); continue; }
      if (!stat.isFile()) throw new Error(`Unsupported file type: ${fullPath}`);
      const rel = relative(rootDir, fullPath).split(sep).join("/");
      const lower = basename(name).toLowerCase();
      if (FORBIDDEN_FILES.has(lower) || FORBIDDEN_EXT_RE.test(lower)) {
        hits.push(`${rel}: forbidden secret/credential file`);
        continue;
      }
      const buf = readFileSync(fullPath);
      if (buf.includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        for (const pattern of SECRET_PATTERNS) {
          if (pattern.re.test(lines[i])) {
            hits.push(`${rel}:${i + 1}: matched ${pattern.name}`);
            break;
          }
        }
      }
    }
  };
  walk(rootDir);
  if (hits.length) throw new Error(`Secret scan failed:\n${hits.join("\n")}`);
}

export function validateAppsRoot(appsDir) {
  if (!existsSync(appsDir)) return [];
  const validated = [];
  for (const entry of readdirSync(appsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (!APP_ID_RE.test(entry.name)) throw new Error(`Invalid app directory name: ${entry.name}`);
    const dir = join(appsDir, entry.name);
    const manifest = validateAppDir(dir, entry.name);
    scanSecretsInDir(dir);
    validated.push({ id: entry.name, dir, manifest });
  }
  return validated;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2];
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  try {
    if (arg) {
      const target = resolve(arg);
      if (existsSync(join(target, "app.json"))) {
        validateAppDir(target);
        scanSecretsInDir(target);
      } else {
        validateAppsRoot(existsSync(join(target, "apps")) ? join(target, "apps") : target);
      }
    } else {
      validateAppsRoot(join(root, "apps"));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
