/*
 * MirrorSDK custom Web Receiver.
 *  - Normal casting: standard CAF media player (LOAD requests from the SDK work unchanged).
 *  - Screen mirror: the phone sends {"type":"mirror.start","ws":"ws://<phone>:<port>/…","codecs":"avc1…,mp4a.40.2"}.
 *    The shared player (mirror-player.js) opens the WebSocket: text init info → binary init segment → one fMP4 fragment
 *    per sample, appends them to MSE and keeps playback close to the live edge. It answers {"type":"mirror.status",…}.
 * Namespaces: urn:x-cast:com.amplio.mirrorsdk (iOS SDK) and urn:x-cast:com.connectsdk (Android SDK via ConnectSDK).
 */
(function () {
  'use strict';
  const NAMESPACES = ['urn:x-cast:com.amplio.mirrorsdk', 'urn:x-cast:com.connectsdk'];

  const context = cast.framework.CastReceiverContext.getInstance();
  const video = document.getElementById('mirror');
  const mjpeg = document.getElementById('mjpeg');
  const player = document.getElementById('player');
  const overlay = document.getElementById('overlay');
  const overlayText = document.getElementById('overlay-text');

  let session = null;   // { ns, sender }

  function send(ns, senderId, obj) {
    try { context.sendCustomMessage(ns, senderId, obj); } catch (e) { console.warn('send failed', e); }
  }

  function status(state, extra) {
    if (!session) return;
    send(session.ns, session.sender, Object.assign({ type: 'mirror.status', state: state }, extra || {}));
  }

  // Restores the idle Cast UI. Runs when the shared player ends a session (stop/fail/stall) and for the legacy MJPEG path.
  function resetUi(reason) {
    stopLiveChase();
    session = null;
    mjpeg.hidden = true;
    mjpeg.removeAttribute('src');
    player.hidden = false;
    overlay.hidden = true;
    context.setInactivityTimeout && context.setInactivityTimeout(300);
    console.log('mirror stopped', reason || '');
  }

  const mirror = MirrorPlayer.create({
    video: video,
    overlay: overlay,
    overlayText: overlayText,
    onStatus: (obj) => { if (session) { session.last = obj; send(session.ns, session.sender, obj); } },
    onStopped: resetUi
  });

  function stopMirror(reason) {
    if (!session) return;
    stopLiveChase();
    if (session.native) { try { context.getPlayerManager().stop(); } catch (e) {} }
    else mirror.stop(reason);   // no-op for the MJPEG path (no active MSE session)
    resetUi(reason);
  }

  // The native CAF player buffers several seconds of a progressive live stream (that buffer IS the latency).
  // getLiveSeekableRange() is null for a progressive mp4, so instead we read the real <video> element and chase
  // its own buffered live edge: a gentle playbackRate nudge for small drift, a hard seek for a big gap.
  var liveTimer = null;
  var LIVE_TARGET_S = 0.5;   // aim this far behind the buffered live edge
  var LIVE_NUDGE_S = 0.9;    // above this, speed up a little to drift back toward live
  var LIVE_JUMP_S = 2.0;     // above this, hard-seek to the edge
  function mediaElement() {
    var vids = document.getElementsByTagName('video');
    for (var i = 0; i < vids.length; i++) {
      if (vids[i].buffered && vids[i].buffered.length) return vids[i];
    }
    var cmp = document.getElementsByTagName('cast-media-player')[0];
    if (cmp && cmp.shadowRoot) { var v = cmp.shadowRoot.querySelector('video'); if (v) return v; }
    return null;
  }
  function stopLiveChase() {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
    var v = mediaElement(); if (v) { try { v.playbackRate = 1.0; } catch (e) {} }
  }
  function startLiveChase() {
    stopLiveChase();
    liveTimer = setInterval(function () {
      try {
        var v = mediaElement();
        if (!v || !v.buffered || !v.buffered.length) return;
        var end = v.buffered.end(v.buffered.length - 1);
        var lat = end - v.currentTime;
        if (!isFinite(lat)) return;
        if (lat > LIVE_JUMP_S) {
          try { v.currentTime = end - LIVE_TARGET_S; } catch (e) {}   // too far behind: jump to the edge
          v.playbackRate = 1.0;
        } else if (lat > LIVE_NUDGE_S) {
          v.playbackRate = 1.15;                                      // ~15% faster: catch up with no visible jump
        } else {
          v.playbackRate = 1.0;
        }
      } catch (e) { /* ignore */ }
    }, 500);
  }

  // Native path: the phone serves the fMP4 live stream over a plain HTTP GET and we let the built-in
  // CAF player play it (smooth + audio, buffering/jitter/A-V sync handled natively; http:// media URLs
  // are allowed by the Cast framework, so no mixed-content block). No MSE / WebSocket.
  function startNative(msg, ns, senderId) {
    if (session && session.url === msg.url) {
      send(ns, senderId, session.last || { type: 'mirror.status', state: 'starting' });
      return;
    }
    stopMirror('restart');
    session = { ns: ns, sender: senderId, url: msg.url, last: null, native: true };
    video.hidden = true;
    player.hidden = false;
    overlay.hidden = true;
    context.setInactivityTimeout && context.setInactivityTimeout(24 * 3600);
    status('starting');
    try {
      var media = new cast.framework.messages.MediaInformation();
      media.contentId = msg.url;
      media.contentUrl = msg.url;
      media.contentType = 'video/mp4';
      media.streamType = cast.framework.messages.StreamType.LIVE;
      var load = new cast.framework.messages.LoadRequestData();
      load.media = media;
      load.autoplay = true;
      context.getPlayerManager().load(load)
        .then(function () { status('playing'); startLiveChase(); })
        .catch(function (e) { status('error', { error: 'load failed: ' + (e && (e.message || e)) }); resetUi('load failed'); });
    } catch (e) {
      status('error', { error: 'load exception: ' + (e && (e.message || e)) });
      resetUi('load exception');
    }
  }

  function startMse(msg, ns, senderId) {
    // The phone may repeat mirror.start while it has heard nothing: same stream -> just repeat our last answer.
    if (session && session.ws === msg.ws) {
      send(ns, senderId, session.last || { type: 'mirror.status', state: 'starting' });
      return;
    }
    stopMirror('restart');
    session = { ns: ns, sender: senderId, ws: msg.ws, last: null };
    player.hidden = true;
    context.setInactivityTimeout && context.setInactivityTimeout(24 * 3600);
    status('starting');   // ack: tells the phone the message arrived (it keeps waiting for playing/error)
    mirror.start(msg);
  }

  // Legacy MJPEG path (unused in v1), kept Cast-side because it only drives the <img> element.
  function startMjpeg(msg, ns, senderId) {
    stopMirror('restart');
    session = { ns: ns, sender: senderId };
    player.hidden = true;
    mjpeg.hidden = false;
    mjpeg.onload = () => { overlay.hidden = true; status('playing'); mjpeg.onload = null; };
    mjpeg.onerror = () => { status('error', { error: 'cannot load MJPEG' }); resetUi('cannot load MJPEG'); };
    mjpeg.src = msg.url;
  }

  function onMessage(ns) {
    return (event) => {
      let msg = event.data;
      if (typeof msg === 'string') { try { msg = JSON.parse(msg); } catch (e) { return; } }
      if (!msg || typeof msg.type !== 'string') return;
      if (msg.type === 'mirror.start') {
        if (msg.native && msg.url) startNative(msg, ns, event.senderId);
        else if (msg.ws) startMse(msg, ns, event.senderId);
        else if (msg.mode === 'mjpeg' && msg.url) startMjpeg(msg, ns, event.senderId);   // legacy transition, unused in v1
      } else if (msg.type === 'mirror.stop') {
        status('idle');
        stopMirror('stop requested');
      }
    };
  }

  context.getPlayerManager().addEventListener(cast.framework.events.EventType.ERROR, (e) => {
    if (session && session.native) {
      status('error', { error: 'player error ' + ((e && e.detailedErrorCode) || '') });
      resetUi('player error');
    }
  });

  NAMESPACES.forEach((ns) => context.addCustomMessageListener(ns, onMessage(ns)));
  context.addEventListener(cast.framework.system.EventType.SENDER_DISCONNECTED, (e) => {
    if (session && e.senderId === session.sender) stopMirror('sender disconnected');
  });

  const options = new cast.framework.CastReceiverOptions();
  options.customNamespaces = {};
  NAMESPACES.forEach((ns) => { options.customNamespaces[ns] = cast.framework.system.MessageType.JSON; });
  options.disableIdleTimeout = false;
  options.maxInactivity = 3600;
  context.start(options);
})();
