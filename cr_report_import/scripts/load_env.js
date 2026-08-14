// @ts-check
/**
 * Minimal, dependency-free .env loader.
 *
 * Reads `<skill root>/.env` (git-ignored) and populates process.env for any
 * keys that are not already set, so scripts pick up saved credentials
 * (QPM_USER / QPM_PASS) automatically in a brand-new terminal session.
 *
 * Values already present in the environment (e.g. set inline in the shell)
 * take precedence and are NOT overwritten.
 */
const fs = require('fs');
const path = require('path');

function loadEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  let text;
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch {
    return; // no .env file — nothing to load
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip surrounding single or double quotes if present.
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnv();

module.exports = { loadEnv };
