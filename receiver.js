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

  var tsPlayer = null;
  function destroyTsPlayer() {
    if (!tsPlayer) return;
    try { tsPlayer.pause(); } catch (e) {}
    try { tsPlayer.unload(); } catch (e) {}
    try { tsPlayer.detachMediaElement(); } catch (e) {}
    try { tsPlayer.destroy(); } catch (e) {}
    tsPlayer = null;
  }

  function stopMirror(reason) {
    if (!session) return;
    stopLiveChase();
    if (session.ts) destroyTsPlayer();
    else if (session.native) { try { context.getPlayerManager().stop(); } catch (e) {} }
    else mirror.stop(reason);   // no-op for the MJPEG path (no active MSE session)
    resetUi(reason);
  }

  // The native CAF player buffers several seconds of a progressive live stream (that buffer IS the latency).
  // We pull it back toward the live edge by speeding playback up a little when it falls behind — NEVER by seeking:
  // seeking a progressive live mp4 lands outside its seekable range and stalls the player for good.
  var liveTimer = null;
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
  var chaseTick = 0;
  // Reports the measured latency to the phone every ~2s (logged by the SDK). Sentinels: -1 no media element found,
  // -2 bad reading, -3 exception — so we can tell from logcat whether the chase can even see the player.
  function report(latencyMs) { status('playing', { latencyMs: latencyMs }); }
  function startLiveChase() {
    stopLiveChase();
    chaseTick = 0;
    liveTimer = setInterval(function () {
      chaseTick++;
      var tell = (chaseTick % 5) === 0;
      try {
        var v = mediaElement();
        if (!v || !v.buffered || !v.buffered.length) { if (tell) report(-1); return; }
        var end = v.buffered.end(v.buffered.length - 1);
        var lat = end - v.currentTime;
        // A progressive live mp4 cannot play across a tfdt discontinuity (a key-frame jump in the
        // hub leaves a gap -> an extra buffered range the player is stuck before), and a multi-second
        // backlog never drains at 1.25x. Jump straight to the live edge, landing INSIDE the last
        // buffered range so the seek never lands outside seekable (which stalls for good), then let
        // the gentle chase hold it there.
        // With a contiguous (never-dropped) progressive feed, playbackRate cannot reduce latency: the native player
        // just refills its live buffer, pinning latency at that buffer depth (~2.6s). Seeking currentTime forward to
        // the live edge (inside the buffered range, so never outside seekable) is the only lever. Do it whenever we
        // are > ~1.3s behind, or across any discontinuity (multiple buffered ranges).
        if ((v.buffered.length > 1 || lat > 1.3) && isFinite(end) && end - 0.6 > v.currentTime) {
          try { v.currentTime = end - 0.6; v.playbackRate = 1.0; } catch (e) {}
          if (tell) report(Math.round(lat * 1000));
          return;
        }
        if (!isFinite(lat) || lat < 0) { if (tell) report(-2); return; }
        if (!v.paused) {
          // Gentle catch-up with hysteresis: dead zone 0.5-0.9s (stay at 1.0, no flapping), never chase
          // when the buffer is thin (<0.25s ahead would underrun -> CAF pauses to rebuffer -> latency spikes).
          var target =
            lat > 1.5 ? 1.4 :
            lat > 0.9 ? 1.15 : 1.0;
          var cur = v.playbackRate || 1.0;
          var rate = cur;
          if (lat < 0.5) rate = 1.0;                       // back at the edge: stop chasing, let buffer refill
          else if (lat > 0.9) rate = target;               // between 0.5 and 0.9s: keep current speed (dead zone)
          if (lat < 0.25) rate = 1.0;
          if (Math.abs(cur - rate) > 0.01) v.playbackRate = rate;
        }
        if (tell) report(Math.round(lat * 1000));
      } catch (e) { if (tell) report(-3); }
    }, 400);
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

  // CastDuo-style path: the phone serves live MPEG-TS (H.264 + AAC, shared clock) and mpegts.js plays it through MSE.
  // It chases the live edge by nudging playbackRate to 1.05x (liveSync) — never by seeking currentTime, which stalls a
  // live stream. A/V sync is inherent (both muxed in one TS). This replaces the native-player + currentTime-seek path.
  function startMpegTs(msg, ns, senderId) {
    if (session && session.url === msg.url) {
      send(ns, senderId, session.last || { type: 'mirror.status', state: 'starting' });
      return;
    }
    stopMirror('restart');
    session = { ns: ns, sender: senderId, url: msg.url, last: null, ts: true };
    player.hidden = true;        // hide the CAF cast-media-player; mpegts.js drives <video id="mirror">
    video.hidden = false;
    video.style.objectFit = 'contain';
    overlay.hidden = true;
    context.setInactivityTimeout && context.setInactivityTimeout(24 * 3600);
    status('starting');
    if (typeof mpegts === 'undefined' || !mpegts.getFeatureList || !mpegts.getFeatureList().mseLivePlayback) {
      status('error', { error: 'mpegts.js not available on this TV' });
      resetUi('mpegts missing');
      return;
    }
    try {
      if (mpegts.LoggingControl) mpegts.LoggingControl.enableAll = false;
      var p = mpegts.createPlayer(
        { type: 'mse', isLive: true, url: msg.url },
        {
          enableStashBuffer: false,          // don't pre-buffer before demux — start at the live edge, lowest latency
          lazyLoad: false,
          deferLoadAfterSourceOpen: false,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 3,
          autoCleanupMinBackwardDuration: 1,
          fixAudioTimestampGap: true,
          liveBufferLatencyChasing: true,    // actively pull the <video> to the live edge, not just playbackRate
          liveBufferLatencyMaxLatency: 0.6,  // seek to live when buffered-ahead exceeds this
          liveBufferLatencyMinRemain: 0.1,
          liveSync: true,
          liveSyncMaxLatency: 0.6,           // seek down to target when latency passes this
          liveSyncTargetLatency: 0.2,        // hold ~0.2 s of buffer (lower = less delay, higher = fewer stalls)
          liveSyncPlaybackRate: 1.08,
        }
      );
      tsPlayer = p;
      p.on(mpegts.Events.ERROR, function (type, detail) {
        if (!session || !session.ts) return;
        status('error', { error: 'mpegts ' + type + ' / ' + detail });
        resetUi('mpegts error');
      });
      // A live stream only completes when the phone stopped serving it (broadcast ended), possibly while the sender
      // app is suspended and cannot send mirror.stop.
      p.on(mpegts.Events.LOADING_COMPLETE, function () {
        if (!session || !session.ts || tsPlayer !== p) return;   // ignore a player already replaced by a restart
        status('idle');
        stopMirror('stream ended');
      });
      p.attachMediaElement(video);
      p.load();
      video.muted = false;
      video.volume = 1;
      Promise.resolve(video.play()).then(
        function () { if (session && session.ts) { overlay.hidden = true; status('playing'); } },
        function () { status('error', { error: 'play rejected' }); resetUi('play rejected'); }
      );
    } catch (e) {
      status('error', { error: 'mpegts exception: ' + (e && (e.message || e)) });
      resetUi('mpegts exception');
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
        if (msg.container === 'ts' && msg.url) startMpegTs(msg, ns, event.senderId);
        else if (msg.native && msg.url) startNative(msg, ns, event.senderId);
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
    if (!session || e.senderId !== session.sender) return;
    // TS mirror: the stream is served by the phone's Broadcast Extension, which keeps running while the iOS app is
    // suspended in the background (its Cast socket drops). Keep playing; LOADING_COMPLETE / ERROR end the session.
    if (session.ts) return;
    stopMirror('sender disconnected');
  });

  const options = new cast.framework.CastReceiverOptions();
  options.customNamespaces = {};
  NAMESPACES.forEach((ns) => { options.customNamespaces[ns] = cast.framework.system.MessageType.JSON; });
  options.disableIdleTimeout = false;
  options.maxInactivity = 3600;
  // Small auto-pause/resume windows + high initial bandwidth: avoid long CAF rebuffer stalls on a live LAN stream.
  try {
    var pc = new cast.framework.PlaybackConfig();
    pc.autoPauseDuration = 0.1;
    pc.autoResumeDuration = 0.1;
    pc.autoResumeNumberOfSegments = 1;
    pc.initialBandwidth = 20000000;
    options.playbackConfig = pc;
  } catch (e) {}
  context.start(options);
})();
