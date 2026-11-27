/*
 * MirrorSDK shared MSE player (Chromecast web receiver + Samsung Tizen TV app).
 * Source of truth: receiver-shared/mirror-player.js; copies are made by scripts/sync-receiver-shared.sh.
 *
 * Wire format from the phone over the WebSocket: one text frame {"type":"init","codecs":…}, then a binary
 * init segment, then binary fMP4 fragments. Works as a browser <script> (window.MirrorPlayer) and in node.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MirrorPlayer = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var LIVE_JUMP_S = 0.8;      // further behind than this -> jump to the live edge
  var LIVE_SPEEDUP_S = 0.3;   // between SPEEDUP and JUMP -> play 5 % faster
  var KEEP_BEHIND_S = 10;     // drop buffered media older than this
  var DEFAULT_STALL_MS = 5000;

  function parseStart(json) {
    var msg = json;
    try { if (typeof json === 'string') msg = JSON.parse(json); } catch (e) { msg = null; }
    if (!msg || typeof msg !== 'object' || typeof msg.ws !== 'string' || msg.ws === '') throw new Error('bad mirror.start');
    return {
      ws: msg.ws,
      codecs: typeof msg.codecs === 'string' ? msg.codecs : '',
      fps: typeof msg.fps === 'number' ? msg.fps : 0,
      audio: !!msg.audio
    };
  }

  // Same thresholds as the original chaseLiveEdge. 'none' and 'rate' carry the playbackRate to set; 'seek' carries the new currentTime.
  function liveEdgeDecision(currentTime, bufferedEnd) {
    var lag = bufferedEnd - currentTime;
    if (lag > LIVE_JUMP_S) return { action: 'seek', value: bufferedEnd - 0.2 };
    if (lag > LIVE_SPEEDUP_S) return { action: 'rate', value: 1.05 };
    return { action: 'none', value: 1.0 };
  }

  /*
   * opts: video, overlay (element with .hidden), overlayText (optional; default overlay.querySelector('#overlay-text')),
   *       onStatus(obj), onStopped(reason) (optional, fired whenever an active session ends), stallMs.
   * Injectable for tests: WebSocket, MediaSource, URL, setTimeout, clearTimeout, setInterval, clearInterval.
   */
  function create(opts) {
    var g = (typeof globalThis !== 'undefined') ? globalThis : {};
    var video = opts.video, overlay = opts.overlay;
    var overlayText = opts.overlayText || (overlay && overlay.querySelector ? overlay.querySelector('#overlay-text') : null);
    var onStatus = opts.onStatus || function () {};
    var onStopped = opts.onStopped || function () {};
    var stallMs = opts.stallMs > 0 ? opts.stallMs : DEFAULT_STALL_MS;
    var WS = opts.WebSocket || g.WebSocket;
    var MS = opts.MediaSource || g.MediaSource;
    var URLApi = opts.URL || g.URL;
    var st = opts.setTimeout || g.setTimeout.bind(g), ct = opts.clearTimeout || g.clearTimeout.bind(g);
    var si = opts.setInterval || g.setInterval.bind(g), ci = opts.clearInterval || g.clearInterval.bind(g);

    var session = null;   // { ws, mediaSource, sourceBuffer, queue, playing, codecs, edgeTimer, stallTimer }

    function status(state, extra) {
      var o = { type: 'mirror.status', state: state };
      if (extra) for (var k in extra) o[k] = extra[k];
      onStatus(o);
    }
    function showOverlay(text) { if (overlayText) overlayText.textContent = text; if (overlay) overlay.hidden = false; }
    function hideOverlay() { if (overlay) overlay.hidden = true; }

    // keepOverlay: stall keeps the overlay visible; every other end hides it (as the Cast receiver always did).
    function teardown(reason, keepOverlay) {
      if (!session) return;
      var s = session;
      session = null;
      try { s.ws && s.ws.close(); } catch (e) {}
      ci(s.edgeTimer);
      ct(s.stallTimer);
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.hidden = true;
      if (!keepOverlay) hideOverlay();
      onStopped(reason || '');
    }

    function armStall(s) {
      ct(s.stallTimer);
      s.stallTimer = st(function () {
        if (session !== s) return;
        if (!s.playing) {   // never started: tell the phone why (an 'idle' would be indistinguishable from a normal stop)
          fail(s, 'no stream data from the phone within ' + Math.round(stallMs / 1000) + ' s (websocket ' +
            (s.opened ? 'open' : 'not open') + ', init ' + (s.gotInit ? 'received' : 'missing') + ', ' + s.ws.url + ')');
          return;
        }
        status('idle');
        showOverlay('Stream lost');
        teardown('stalled', true);
      }, stallMs);
    }

    function fail(s, message) {
      if (session !== s) return;
      status('error', { error: message });
      showOverlay('Mirroring stopped');
      teardown(message);
    }

    function pump(s) {
      if (!s.sourceBuffer || s.sourceBuffer.updating || s.queue.length === 0) return;
      try {
        s.sourceBuffer.appendBuffer(s.queue.shift());
      } catch (e) {
        if (e.name === 'QuotaExceededError') { trimBuffer(s, 2); return; }
        fail(s, 'append failed: ' + e.message);
      }
    }

    function trimBuffer(s, keep) {
      var b = video.buffered;
      if (!s.sourceBuffer || s.sourceBuffer.updating || b.length === 0) return;
      var from = b.start(0), to = video.currentTime - keep;
      if (to > from + 1) { try { s.sourceBuffer.remove(from, to); } catch (e) {} }
    }

    function chaseLiveEdge(s) {
      var b = video.buffered;
      if (b.length === 0) return;
      var end = b.end(b.length - 1);
      var d = liveEdgeDecision(video.currentTime, end);
      if (d.action === 'seek') { video.currentTime = d.value; video.playbackRate = 1.0; }
      else video.playbackRate = d.value;
      trimBuffer(s, KEEP_BEHIND_S);
      if (video.paused && end - video.currentTime > 0.2) video.play().catch(function () {});
    }

    function openMediaSource(s, codecs) {
      var type = 'video/mp4; codecs="' + codecs + '"';
      if (!MS || !MS.isTypeSupported(type)) { fail(s, 'unsupported codecs ' + codecs); return; }
      var ms = new MS();
      s.mediaSource = ms;
      video.src = URLApi.createObjectURL(ms);
      ms.addEventListener('sourceopen', function () {
        if (session !== s) return;
        try { s.sourceBuffer = ms.addSourceBuffer(type); }
        catch (e) { fail(s, 'addSourceBuffer failed: ' + (e && e.message)); return; }
        s.sourceBuffer.mode = 'segments';
        s.sourceBuffer.addEventListener('updateend', function () { pump(s); });
        s.sourceBuffer.addEventListener('error', function () { fail(s, 'decoder error'); });
        pump(s);
      }, { once: true });
    }

    function start(startMsg) {
      teardown('restart');
      var p;
      try { p = parseStart(startMsg); }
      catch (e) { status('error', { error: e.message }); return; }
      var s = { queue: [], playing: false, codecs: p.codecs };
      session = s;
      video.hidden = false;
      showOverlay('Connecting…');

      var ws;
      try { ws = new WS(p.ws); }   // throws SecurityError for ws:// from an https page when mixed content is blocked
      catch (e) { fail(s, 'cannot open websocket ' + p.ws + ': ' + (e && (e.name + ' ' + e.message))); return; }
      ws.binaryType = 'arraybuffer';
      s.ws = ws;
      ws.onopen = function () { if (session === s) s.opened = true; };
      ws.onmessage = function (ev) {
        if (session !== s) return;
        armStall(s);
        if (typeof ev.data === 'string') {
          var info;
          try { info = JSON.parse(ev.data); } catch (e) { return; }
          if (info && info.type === 'init') s.gotInit = true;
          if (info && info.type === 'init') openMediaSource(s, info.codecs || s.codecs);
          return;
        }
        s.queue.push(ev.data);
        pump(s);
      };
      ws.onerror = function () { fail(s, 'cannot reach the phone (' + p.ws + ')'); };
      ws.onclose = function () { if (session === s) fail(s, 'stream closed by the phone'); };

      s.edgeTimer = si(function () { if (session === s) chaseLiveEdge(s); }, 500);
      armStall(s);
    }

    function stop(reason) { teardown(reason || 'stop requested'); }

    function handleText(str) {
      var msg = str;
      if (typeof msg === 'string') { try { msg = JSON.parse(msg); } catch (e) { return; } }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'mirror.start') start(msg);
      else if (msg.type === 'mirror.stop') {
        if (session) status('idle');
        stop('stop requested');
      }
    }

    video.addEventListener('playing', function () {
      var s = session;
      if (!s || s.playing) return;
      s.playing = true;
      hideOverlay();
      var b = video.buffered;
      var latency = b.length ? Math.round((b.end(b.length - 1) - video.currentTime) * 1000) : -1;
      status('playing', { latencyMs: latency });
    });
    video.addEventListener('error', function () {
      if (session) fail(session, 'video element error ' + (video.error && video.error.code));
    });

    return { start: start, stop: stop, handleText: handleText };
  }

  return { create: create, parseStart: parseStart, liveEdgeDecision: liveEdgeDecision };
});
