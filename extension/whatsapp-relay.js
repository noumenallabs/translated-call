// Isolated-world relay inside WhatsApp Web frames: page (MAIN world hook) <-> extension port.
(() => {
  let port = null;
  const TO_PAGE = "tc-to-wa";
  const FROM_PAGE = "tc-from-wa";

  function connect() {
    try {
      port = chrome.runtime.connect({ name: "tc-whatsapp" });
    } catch {
      port = null;
      return;
    }
    port.onMessage.addListener((msg) => {
      window.postMessage({ ...msg, __tc: TO_PAGE }, "*");
    });
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(connect, 500);
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.__tc !== FROM_PAGE) return;
    const { __tc, ...rest } = msg;
    try { port?.postMessage(rest); } catch { /* ignore */ }
  });

  connect();
})();
