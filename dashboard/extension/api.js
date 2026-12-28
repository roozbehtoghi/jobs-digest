// Talks to the user's own JobMaster. The browser's normal login is used, whichever one that JobMaster has (password, Cloudflare
// Access or Google's Identity-Aware Proxy), so the extension holds no password or key.

export class ApiError extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }  // kind: connect, signin, update, other
}
export const base = async () => (await chrome.storage.local.get('base')).base || '';

let csrf = '';

async function request(path, options = {}) {
  const origin = await base();
  if (!origin || !await chrome.permissions.contains({origins: [origin + '/*']})) throw new ApiError('connect', 'Connect your JobMaster first.');
  let res;
  try {
    // A login page is always a redirect. Not following it tells "signed out" apart from an answer.
    res = await fetch(`${origin}/app/${path}`, {credentials: 'include', redirect: 'manual', headers: {'X-Requested-With': 'XMLHttpRequest'}, ...options});
  } catch {
    throw new ApiError('other', 'Could not reach your JobMaster. Check your connection.');
  }
  if (res.type === 'opaqueredirect' || res.status === 401) throw new ApiError('signin', 'You are signed out of JobMaster.');
  return res;
}

async function answer(res) {
  if (!/json/.test(res.headers.get('content-type') || '')) {
    if (res.status === 404) throw new ApiError('update', 'Your JobMaster is an older version without autofill. Update it first.');
    if (res.status === 403) throw new ApiError('signin', 'JobMaster refused the login.');
    throw new ApiError('other', `JobMaster had a problem (${res.status}). Try again.`);
  }
  const data = await res.json();
  if (!res.ok) throw new ApiError('other', data.error || `JobMaster had a problem (${res.status}). Try again.`);
  return data;
}

export async function load() {
  const data = await answer(await request('autofill/data'));
  csrf = data.csrf;
  return data;
}
export const get = async path => answer(await request(path));

export async function post(path, form = {}) {
  if (!csrf) await load();
  const send = () => request(path, {method: 'POST', body: new URLSearchParams({...form, csrf})});
  let res = await send();
  if (res.status === 403) { await load(); res = await send(); }  // the session was renewed in the meantime
  return answer(res);
}

// Without an application: the CV as it was uploaded to JobMaster.
export async function pdf(application, which) {
  const res = await request(application ? `applications/${application}/${which}.pdf` : 'applications/cv.pdf');
  if (!res.ok) throw new ApiError('other', 'Could not load the PDF.');
  const name = res.headers.get('content-disposition')?.match(/filename="?([^";]+)/)?.[1] || (which === 'cv' ? 'CV.pdf' : 'Cover Letter.pdf');
  return {name, data: toBase64(await res.arrayBuffer())};
}
function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 32768) out += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(out);
}

// A Google login often renews itself as soon as a page is opened. Try that in a tab nobody has to look at.
export async function renew() {
  const tab = await chrome.tabs.create({url: await base() + '/app', active: false});
  for (let i = 0; i < 9; i++) {
    await new Promise(done => setTimeout(done, 900));
    try { const data = await load(); chrome.tabs.remove(tab.id).catch(() => {}); return data; } catch (e) { if (e.kind !== 'signin') break; }
  }
  await chrome.tabs.update(tab.id, {active: true}).catch(() => {});  // it needs the user after all
  return null;
}

// Watch the JobMaster page for the job that is opened, and tell it when one was applied to.
export async function follow(origin) {
  const script = {id: 'dashboard', matches: [origin + '/app*'], js: ['dashboard.js'], runAt: 'document_idle'};
  const old = await chrome.scripting.getRegisteredContentScripts({ids: ['dashboard']});
  await (old.length ? chrome.scripting.updateContentScripts([script]) : chrome.scripting.registerContentScripts([script]));
}
