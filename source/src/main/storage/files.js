// File primitives for everything the app persists. A write goes to a
// temporary file first and is then renamed over the real one, so a crash or a
// power cut mid-write can't leave a half-written (corrupt) file behind. Files
// are created readable by the user only.

const fs = require('fs');
const path = require('path');

function writeFileAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, value) {
  writeFileAtomic(filePath, JSON.stringify(value, null, 2));
}

module.exports = { writeFileAtomic, readJson, writeJson };
