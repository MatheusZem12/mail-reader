// Launches the end-to-end test in Electron and cleans up after it.
//
// The browser engine keeps writing to its data folder for a moment after the
// app exits, so the folder is created here and removed once Electron is gone.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const electron = require('electron'); // in plain Node, the path to the binary
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-reader-e2e-'));

const env = { ...process.env, MAIL_READER_E2E_DIR: dir };
// Set by some tools that embed Electron; with it the binary would run as Node.
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(
  electron,
  // "basic": the test encrypts with a fixed key instead of asking the system keyring.
  ['--password-store=basic', path.join(__dirname, 'main.js')],
  { stdio: 'inherit', env }
);

fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
process.exit(result.status ?? 1);
