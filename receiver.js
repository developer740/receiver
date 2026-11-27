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
    mirror.stop(reason);   // no-op for the MJPEG path (no active MSE session)
    resetUi(reason);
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
        if (msg.ws) startMse(msg, ns, event.senderId);
        else if (msg.mode === 'mjpeg' && msg.url) startMjpeg(msg, ns, event.senderId);   // legacy transition, unused in v1
      } else if (msg.type === 'mirror.stop') {
        status('idle');
        stopMirror('stop requested');
      }
    };
  }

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
