// Runs on the interpreter console page. Relays window.postMessage <-> extension port.
(() => {
  let port = null;

  function connect() {
    try {
      port = chrome.runtime.connect({ name: "tc-console" });
    } catch {
      port = null;
      return;
    }
    port.onMessage.addListener((msg) => {
      window.postMessage({ ...msg, __tc: "from-ext" }, window.location.origin);
    });
    port.onDisconnect.addListener(() => {
      port = null;
      // Service worker restarted or extension reloaded: reconnect shortly.
      setTimeout(connect, 500);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || msg.__tc !== "to-ext") return;
    if (msg.type === "hello") {
      window.postMessage({ __tc: "from-ext", type: "ext-ready", version: chrome.runtime.getManifest().version }, window.location.origin);
    }
    if (!port) connect();
    const { __tc, ...rest } = msg;
    try { port?.postMessage(rest); } catch { /* ignore */ }
  });

  connect();
})();
