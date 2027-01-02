// pilot/access.js
var origin = "https://calls.example.org";
async function request(path, token, body) {
  const headers = { "X-Protocol": "1" };
  if (token) headers.Authorization = "Bearer " + token;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(origin + "/v1/" + path, {
    method: body ? "POST" : "GET",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8e3),
    redirect: "error",
    credentials: "omit",
    cache: "no-store"
  });
  if (!response.ok) throw new AccessError(response.status);
  return response.status === 204 ? {} : response.json();
}
var AccessError = class extends Error {
  constructor(status) {
    super();
    this.status = status;
  }
};

// pilot/vault.js
var encoder = new TextEncoder();
var database = new Promise((resolve, reject) => {
  const open = indexedDB.open("pilot", 1);
  open.onupgradeneeded = () => open.result.createObjectStore("vault");
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
async function access(mode, action) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction("vault", mode);
    const request2 = action(tx.objectStore("vault"));
    tx.oncomplete = () => resolve(request2.result);
    tx.onabort = () => reject(tx.error);
  });
}
var aad = (installation) => encoder.encode(chrome.runtime.id + ":pilot:1:" + installation);
async function read() {
  const record = await access("readonly", (store) => store.get("credentials"));
  if (!record) return {};
  const { installation, iv, key, ciphertext } = record;
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", additionalData: aad(installation), iv }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(plaintext));
}
async function save(values) {
  if (!values.token && !values.key) return access("readwrite", (store) => store.clear());
  const installation = (await access("readonly", (store) => store.get("credentials")))?.installation ?? crypto.randomUUID();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", additionalData: aad(installation), iv }, key, encoder.encode(JSON.stringify(values)));
  await access("readwrite", (store) => store.put({ installation, iv, key, ciphertext }, "credentials"));
}

// pilot/setup.js
var el = (id) => document.getElementById(id);
var value = (id) => (
  /** @type {HTMLInputElement} */
  el(id)
);
async function show(problem = "") {
  const { token, key } = await read();
  el("status").textContent = !token ? "Activate with your shop invitation." : !key ? "Save your Sarvam key to get started." : "Ready. Start a WhatsApp Web call and use the switch on it.";
  el("activate").hidden = Boolean(token);
  el("save").hidden = el("revoke").hidden = !token;
  el("forget").hidden = !key;
  el("keyLabel").textContent = key ? "Replace saved Sarvam key" : "Sarvam API key";
  el("error").textContent = problem;
}
async function activate(invite) {
  const { token } = await request("activate", null, { invite });
  if (!token) throw Error();
  try {
    await save({ ...await read(), token });
  } catch (error) {
    await request("device/revoke", token, {}).catch(() => {
    });
    throw error;
  }
}
async function revoke() {
  const { token } = await read();
  try {
    await request("device/revoke", token, {});
  } catch (error) {
    if (![401, 403].includes(error.status)) throw error;
  }
  await save({});
}
var busy = false;
async function act(work) {
  if (busy) return;
  busy = true;
  el("error").textContent = "";
  try {
    await work();
    await show();
  } catch (error) {
    await show(error instanceof AccessError && error.status < 500 ? "Access denied. Check your invitation or contact the operator." : error.message === "bad_key" ? "Check the key format." : "Service unavailable. Check your connection and try again.");
  } finally {
    busy = false;
  }
}
function submit(form, field, work) {
  el(form).onsubmit = (event) => {
    event.preventDefault();
    const text = value(field).value.trim();
    value(field).value = "";
    void act(() => work(text));
  };
}
submit("activate", "invite", activate);
submit("save", "key", async (key) => {
  if (!/^[A-Za-z0-9._~-]{8,512}$/.test(key)) throw Error("bad_key");
  await save({ ...await read(), key });
});
el("forget").onclick = () => void act(async () => save({ token: (await read()).token }));
el("revoke").onclick = () => {
  if (confirm("Erase both credentials? You will need a new invitation.")) void act(revoke);
};
el("privacy").setAttribute("href", "https://calls.example.org/privacy");
void show();
