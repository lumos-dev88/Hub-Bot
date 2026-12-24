/**
 * Test environment isolation — runs before every test file across all packages.
 *
 * Redirects both HUB_BOT_DIR and legacy FORGE_HUB_DIR to an isolated temporary
 * directory so tests NEVER read or write real ~/.hub-bot or ~/.forge-hub state.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const isolatedDir =
  process.env.HUB_BOT_DIR ||
  process.env.FORGE_HUB_DIR ||
  fs.mkdtempSync(path.join(os.tmpdir(), "hub-bot-test-"));

process.env.HUB_BOT_DIR = isolatedDir;
process.env.FORGE_HUB_DIR = isolatedDir;
