'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const sessionsPath = path.join(__dirname, 'sessions.json');
let sessions = [];
if (fs.existsSync(sessionsPath)) {
  sessions = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
}
let cursor = 0;

function assignSession(context, _events, done) {
  if (sessions.length === 0) {
    return done(new Error('sessions.json is empty — run `npm run provision` first'));
  }
  const entry = sessions[cursor % sessions.length];
  cursor += 1;
  context.vars.cookie = entry.cookie;
  context.vars.username = entry.username;
  context.vars.isSharer = entry.isSharer;
  context.vars.lat = 23.0225 + ((cursor % 100) - 50) * 0.0002;
  context.vars.lng = 72.5714 + ((cursor % 100) - 50) * 0.0002;
  return done();
}

function nextLocationPayload(context, _events, done) {
  // Small realistic walking step (~3–8 m per 3 s, well below 300 m/s plausibility cap).
  context.vars.lat += (Math.random() - 0.5) * 0.00006;
  context.vars.lng += (Math.random() - 0.5) * 0.00006;
  context.vars.eventId = crypto.randomUUID();
  context.vars.occurredAt = Date.now();
  return done();
}

module.exports = {
  assignSession,
  nextLocationPayload,
};
