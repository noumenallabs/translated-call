const origin = __CONTROL_ORIGIN__; // set by package.mjs

export async function request(path, token, body) {
  const headers = { 'X-Protocol': '1' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(origin + '/v1/' + path, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000), redirect: 'error', credentials: 'omit', cache: 'no-store',
  });
  if (!response.ok) throw new AccessError(response.status);
  return response.status === 204 ? {} : response.json();
}
export class AccessError extends Error {
  constructor(status) {
    super();
    this.status = status;
  }
}
