// The profile is the trust boundary. The wrapping key cannot be exported,
// but code executing in this extension can still ask Chrome to decrypt.
const encoder = new TextEncoder();
const database = new Promise((resolve, reject) => {
  const open = indexedDB.open('pilot', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('vault');
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});

async function access(mode, action) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const tx = db.transaction('vault', mode);
    const request = action(tx.objectStore('vault'));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

const aad = (installation) => encoder.encode(chrome.runtime.id + ':pilot:1:' + installation);
export async function read() {
  const record = await access('readonly', store => store.get('credentials'));
  if (!record) return {};
  const { installation, iv, key, ciphertext } = record;
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', additionalData: aad(installation), iv }, key, ciphertext);
  return JSON.parse(new TextDecoder().decode(plaintext));
}

export async function save(values) {
  if (!values.token && !values.key) return access('readwrite', store => store.clear());
  const installation = (await access('readonly', store => store.get('credentials')))?.installation ?? crypto.randomUUID();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', additionalData: aad(installation), iv }, key, encoder.encode(JSON.stringify(values)));
  await access('readwrite', store => store.put({ installation, iv, key, ciphertext }, 'credentials'));
}
