'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

/**
 * All user data lives under Electron's per-user appData folder, e.g.
 *   Windows: %APPDATA%/Chronexa
 *   macOS:   ~/Library/Application Support/Chronexa
 *   Linux:   ~/.config/Chronexa
 */
function root() {
  return app.getPath('userData');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const paths = {
  root,
  settingsFile: () => path.join(root(), 'settings.json'),
  authFile: () => path.join(root(), 'auth.json'),
  attendanceFile: () => path.join(root(), 'attendance.json'),
  sessionsFile: () => path.join(root(), 'sessions.json'),
  screenshotsFile: () => path.join(root(), 'screenshots.json'),
  recordingsFile: () => path.join(root(), 'recordings.json'),
  outboxFile: () => path.join(root(), 'outbox.json'),
  tasksFile: () => path.join(root(), 'tasks.json'),
  profileFile: () => path.join(root(), 'profile.json'),
  screenshotDir: () => ensureDir(path.join(root(), 'screenshots')),
  thumbDir: () => ensureDir(path.join(root(), 'screenshots', 'thumbs')),
  recordingDir: () => ensureDir(path.join(root(), 'recordings')),
  logFile: () => path.join(root(), 'chronexa.log'),
  ensureDir,
};

module.exports = paths;
