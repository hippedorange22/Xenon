'use strict';

// Live loudness per frequency band for the background visualizer.
// `xenon-helper audio-serve` runs only while a dashboard is subscribed; it reports
// levels, never sound. Each subscriber gets a small event stream of its own, so the
// ~20 frames a second stay out of the main dashboard stream.

const { spawn } = require('child_process');

const LINE = /^[0-9a-f]{48}$/;

function createAudioLevels({ helperExe, spawnImpl = spawn, graceMs = 4000, retryMs = 60000 }) {
  const clients = new Set();
  let proc = null, stopTimer = null, badUntil = 0;

  function dropAll() {
    for (const res of clients) { try { res.end(); } catch { /* gone */ } }
    clients.clear();
  }

  function start() {
    let buf = '', spoke = false;
    let p;
    try { p = spawnImpl(helperExe, ['audio-serve'], { windowsHide: true }); }
    catch { badUntil = Date.now() + retryMs; return false; }
    proc = p;
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      // Only the newest frame matters if several arrive together.
      const line = lines.map(l => l.trim()).filter(l => LINE.test(l)).pop();
      if (!line) return;
      spoke = true;
      for (const res of clients) {
        if (res.writableLength > 4096) continue;      // a stalled screen skips frames
        try { res.write('data:' + line + '\n\n'); } catch { clients.delete(res); }
      }
    });
    p.stderr.on('data', () => {});
    p.stdin.on('error', () => {});
    const ended = () => {
      if (proc !== p) return;
      proc = null;
      // An older helper does not know this mode and exits at once: leave it alone a while.
      if (!spoke) badUntil = Date.now() + retryMs;
      dropAll();
    };
    p.on('error', ended);
    p.on('exit', ended);
    if (p.unref) p.unref();
    return true;
  }

  function stop() {
    clearTimeout(stopTimer); stopTimer = null;
    const p = proc;
    proc = null;
    if (p) { try { p.stdin.end(); } catch { /* already gone */ } }   // the helper exits on EOF
  }

  // Returns false when there is nothing to stream; the caller answers 503.
  function subscribe(req, res) {
    if (!proc && (Date.now() < badUntil || !start())) return false;
    clearTimeout(stopTimer); stopTimer = null;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive' });
    res.write(':connected\n\n');
    clients.add(res);
    req.on('close', () => {
      clients.delete(res);
      if (clients.size || !proc || stopTimer) return;
      stopTimer = setTimeout(() => { stopTimer = null; if (!clients.size) stop(); }, graceMs);
      if (stopTimer.unref) stopTimer.unref();
    });
    return true;
  }

  return { subscribe, stop, running: () => !!proc };
}

module.exports = { createAudioLevels };
