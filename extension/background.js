// Routes messages between the interpreter console tab and the WhatsApp Web tab(s).
// Holds no audio or text; it only forwards.
let consolePort = null;
const waPorts = new Set();

function waStatus() {
  return { type: "status", waConnected: waPorts.size > 0 };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "tc-console") {
    if (consolePort) {
      try { consolePort.disconnect(); } catch { /* ignore */ }
    }
    consolePort = port;
    port.onMessage.addListener((msg) => {
      for (const wa of waPorts) {
        try { wa.postMessage(msg); } catch { /* ignore */ }
      }
    });
    port.onDisconnect.addListener(() => {
      if (consolePort === port) consolePort = null;
    });
    port.postMessage(waStatus());
    return;
  }

  if (port.name === "tc-whatsapp") {
    waPorts.add(port);
    port.onMessage.addListener((msg) => {
      try { consolePort?.postMessage(msg); } catch { /* ignore */ }
    });
    port.onDisconnect.addListener(() => {
      waPorts.delete(port);
      try { consolePort?.postMessage(waStatus()); } catch { /* ignore */ }
    });
    try { consolePort?.postMessage(waStatus()); } catch { /* ignore */ }
  }
});
