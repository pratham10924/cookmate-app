/* =====================================================================
   NATIVE ADAPTERS (Capacitor). When CookMate runs as the Android / iOS app,
   these use the phone's own speech recogniser, voice, keep-awake and
   notifications. In a normal browser everything here is a no-op and the
   web APIs are used instead.
   ===================================================================== */
const NATIVE = (() => {
  const C = window.Capacitor;
  const isNative = !!(C && typeof C.isNativePlatform === "function" && C.isNativePlatform());
  const P = (isNative && C.Plugins) || {};
  const has = (n) => isNative && !!P[n];
  const platform = isNative && C.getPlatform ? C.getPlatform() : "web";

  /* Speech recognition: an object with the same shape as the Web Speech API
     recogniser (start/abort, onstart/onresult/onerror/onend), so the rest of
     the app doesn't care which one it is talking to. */
  function createRecognizer() {
    if (!has("SpeechRecognition")) return null;
    const SR = P.SpeechRecognition;
    const rec = { lang: "en-IN", continuous: true, interimResults: true, maxAlternatives: 1, onstart: null, onresult: null, onerror: null, onend: null };
    // Android order of events: "started" (speech begins) → partial words → "stopped" (speech ends)
    // → the FINAL words arrive a moment later. Short commands like "next" often only come as that final
    // result, so after "stopped" we wait briefly for it instead of ending the phrase straight away.
    let active = false, ending = false, heardSpeech = false, last = "", ready = false, perm = null, idx = 0;
    const T = {};
    const clear = () => Object.keys(T).forEach((k) => { clearTimeout(T[k]); delete T[k]; });

    const emit = (txt, isFinal) => {
      const alt = [{ transcript: txt }]; alt.isFinal = isFinal;
      const results = new Array(idx + 1); results[idx] = alt;
      rec.onresult && rec.onresult({ resultIndex: idx, results });
      if (isFinal) idx++;
    };
    function finish() {
      clear();
      if (!active) return;
      active = false; ending = false;
      if (last) emit(last, true);
      last = "";
      rec.onend && rec.onend();   // the app restarts listening while hands-free is on
    }
    const stopAndFinish = () => { SR.stop().catch(() => {}); finish(); };

    async function setup() {
      if (perm === null) {
        try {
          let p = await SR.checkPermissions();
          if (p.speechRecognition !== "granted") p = await SR.requestPermissions();
          perm = p.speechRecognition === "granted";
        } catch (e) { perm = false; }
      }
      if (!ready && perm) {
        ready = true;
        await SR.addListener("partialResults", (d) => {
          const txt = (d && d.matches && d.matches[0]) || "";
          if (!active || !txt) return;
          last = txt;
          if (ending) { finish(); return; }          // the final words after "stopped": use them now
          emit(txt, false);
          if (platform === "ios") {                    // iOS never stops on its own: 1.4 s of silence ends the phrase
            clearTimeout(T.silence);
            T.silence = setTimeout(stopAndFinish, 1400);
          }
        });
        await SR.addListener("listeningState", (d) => {
          if (!active || !d) return;
          if (d.status === "started") { heardSpeech = true; clearTimeout(T.noSpeech); }
          if (d.status === "stopped") {
            ending = true;
            clearTimeout(T.grace);
            T.grace = setTimeout(finish, 1500);        // no final words came (e.g. just noise)
          }
        });
      }
      return perm;
    }
    rec.start = async () => {
      if (active) return;
      active = true; ending = false; heardSpeech = false; last = "";
      if (!(await setup())) {
        active = false;
        rec.onerror && rec.onerror({ error: "not-allowed" });
        rec.onend && rec.onend();
        return;
      }
      rec.onstart && rec.onstart();
      // Android gives up silently after ~5 s of silence; restart quickly so the mic is never "deaf"
      T.noSpeech = setTimeout(() => { if (!heardSpeech) stopAndFinish(); }, 6000);
      T.watchdog = setTimeout(stopAndFinish, 20000);
      try {
        await SR.start({ language: rec.lang, maxResults: 1, partialResults: true, popup: false });
      } catch (e) {
        // "busy" / "no match" errors end this cycle; it restarts automatically
        setTimeout(finish, 300);
      }
    };
    rec.abort = rec.stop = stopAndFinish;
    return rec;
  }

  /* Text to speech */
  const tts = has("TextToSpeech");
  function speak(text, lang, rate) {
    return P.TextToSpeech.speak({ text, lang, rate: rate || 1, pitch: 1, volume: 1, category: "playback" });
  }
  function stopSpeaking() { if (tts) P.TextToSpeech.stop().catch(() => {}); }

  /* Keep the screen on while cooking */
  function keepAwake(on) {
    if (!has("KeepAwake")) return false;
    (on ? P.KeepAwake.keepAwake() : P.KeepAwake.allowSleep()).catch(() => {});
    return true;
  }

  /* Timer alarms that fire even when the phone is locked */
  let notifPerm = null;
  async function scheduleAlarm(id, at, title, body) {
    if (!has("LocalNotifications")) return false;
    try {
      if (notifPerm === null) {
        let p = await P.LocalNotifications.checkPermissions();
        if (p.display !== "granted") p = await P.LocalNotifications.requestPermissions();
        notifPerm = p.display === "granted";
      }
      if (!notifPerm) return false;
      await P.LocalNotifications.schedule({ notifications: [{ id, title, body, schedule: { at: new Date(at), allowWhileIdle: true } }] });
      return true;
    } catch (e) { return false; }
  }
  function cancelAlarm(id) { if (has("LocalNotifications")) P.LocalNotifications.cancel({ notifications: [{ id }] }).catch(() => {}); }

  /* Share sheet */
  async function share(title, text) {
    if (!has("Share")) return false;
    try { await P.Share.share({ title, text, dialogTitle: title }); return true; } catch (e) { return true; }
  }

  /* Android back button + status bar */
  function onBack(handler) { if (has("App")) P.App.addListener("backButton", handler); }
  function exitApp() { if (has("App")) P.App.minimizeApp ? P.App.minimizeApp().catch(() => P.App.exitApp()) : P.App.exitApp(); }
  if (has("StatusBar")) { P.StatusBar.setStyle({ style: "DARK" }).catch(() => {}); if (platform === "android") P.StatusBar.setBackgroundColor({ color: "#14110f" }).catch(() => {}); }

  /* Vibration feedback: "tap" (a command worked), "success", "warning" (allergy found), "alarm" */
  function buzz(kind) {
    try {
      if (has("Haptics")) {
        if (kind === "tap") return P.Haptics.impact({ style: "LIGHT" }).catch(() => {});
        if (kind === "alarm") return P.Haptics.vibrate({ duration: 1200 }).catch(() => {});
        return P.Haptics.notification({ type: kind === "warning" ? "WARNING" : "SUCCESS" }).catch(() => {});
      }
      if (navigator.vibrate) navigator.vibrate(kind === "tap" ? 30 : kind === "warning" ? [200, 100, 200] : kind === "alarm" ? [400, 200, 400, 200, 400] : 60);
    } catch (e) {}
  }

  /* Internet on/off: calls handler(true|false) whenever it changes */
  function onNetwork(handler) {
    if (has("Network")) { P.Network.addListener("networkStatusChange", (s) => handler(!!(s && s.connected))); return; }
    window.addEventListener("online", () => handler(true));
    window.addEventListener("offline", () => handler(false));
  }
  async function isOnline() {
    if (has("Network")) { try { return !!(await P.Network.getStatus()).connected; } catch (e) { return true; } }
    return navigator.onLine !== false;
  }

  /* Take a photo with the camera. Returns a data: URL, or null if the user cancelled.
     Browsers: opens the camera / file picker through a hidden file input. */
  async function takePhoto(labels) {
    if (has("Camera")) {
      const lb = labels || {};
      try {
        const p = await P.Camera.getPhoto({ source: "PROMPT", promptLabelHeader: lb.header || "Photo", promptLabelPhoto: lb.gallery || "From photos",
          promptLabelPicture: lb.camera || "Take picture", promptLabelCancel: lb.cancel || "Cancel", resultType: "dataUrl", quality: 85, width: 1600, correctOrientation: true, saveToGallery: false, allowEditing: false });
        return (p && p.dataUrl) || null;
      } catch (e) { return null; }   // cancelled or permission denied
    }
    return new Promise((resolve) => {
      const inp = document.createElement("input");
      inp.type = "file"; inp.accept = "image/*";
      inp.style.display = "none";
      inp.onchange = () => {
        const f = inp.files && inp.files[0]; inp.remove();
        if (!f) return resolve(null);
        const fr = new FileReader(); fr.onload = () => resolve(fr.result); fr.onerror = () => resolve(null); fr.readAsDataURL(f);
      };
      document.body.appendChild(inp); inp.click();
    });
  }

  return { isNative, platform, createRecognizer, tts, speak, stopSpeaking, keepAwake, scheduleAlarm, cancelAlarm, share, onBack, exitApp, buzz, onNetwork, isOnline, takePhoto };
})();
