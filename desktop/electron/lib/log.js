'use strict';

const fs = require('node:fs');
const paths = require('./paths');

let stream = null;
let bytesWritten = 0;
let rotating = false;
const MAX_BYTES = 2 * 1024 * 1024;

function open() {
  try {
    const file = paths.logFile();
    bytesWritten = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (bytesWritten >= MAX_BYTES) {
      if (fs.existsSync(`${file}.1`)) fs.unlinkSync(`${file}.1`);
      fs.renameSync(file, `${file}.1`); bytesWritten = 0;
    }
    stream = fs.createWriteStream(paths.logFile(), { flags: 'a' });
    stream.on('error', () => { stream = null; });
  } catch {
    stream = null;
  }
}

function write(level, args) {
  try { require('./diagnostics').observeLog(level, args); } catch {}
  const line = `[${new Date().toISOString()}] ${level} ${args
    .map((a) => (typeof a === 'string' ? a : safeStringify(a)))
    .join(' ')}`;
  if (process.env.NODE_ENV === 'development') console.log(line);
  if (rotating) return;
  if (!stream) open();
  if (bytesWritten >= MAX_BYTES && stream) {
    const old = stream; stream = null; rotating = true;
    old.end(() => { rotating = false; try { open(); } catch {} });
    return;
  }
  bytesWritten += Buffer.byteLength(line) + 1;
  stream?.write(`${line}\n`);
}

function safeStringify(value) {
  if (value instanceof Error) return `${value.message}\n${value.stack || ''}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

module.exports = {
  info: (...a) => write('INFO ', a),
  warn: (...a) => write('WARN ', a),
  error: (...a) => write('ERROR', a),
};
