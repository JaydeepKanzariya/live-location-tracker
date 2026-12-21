'use strict';

const crypto = require('node:crypto');

let vuCounter = 0;

/**
 * Generates realistic walking coordinates (~3–8 m per 3 s tick, well under 300 m/s plausibility
 * cap) plus a fresh `eventId` and `occurredAt` for sharer virtual users.
 *
 * Authentication cookies (`{{ cookie }}`) and usernames (`{{ username }}`) are supplied before
 * Socket.IO connects via Artillery's `config.payload` (`sessions.csv`).
 */
function nextLocationPayload(context, _events, done) {
  if (typeof context.vars.lat !== 'number' || typeof context.vars.lng !== 'number') {
    vuCounter += 1;
    context.vars.lat = 23.0225 + ((vuCounter % 100) - 50) * 0.0002;
    context.vars.lng = 72.5714 + ((vuCounter % 100) - 50) * 0.0002;
  } else {
    context.vars.lat += (Math.random() - 0.5) * 0.00006;
    context.vars.lng += (Math.random() - 0.5) * 0.00006;
  }
  context.vars.eventId = crypto.randomUUID();
  context.vars.occurredAt = Date.now();
  return done();
}

module.exports = {
  nextLocationPayload,
};
