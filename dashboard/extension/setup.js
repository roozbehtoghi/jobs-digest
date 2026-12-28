import {base, load, post, renew, toBase64} from './api.js';

const $ = id => document.getElementById(id);
const make = (tag, props = {}, ...kids) => { const el = Object.assign(document.createElement(tag), props); el.append(...kids); return el; };

const GROUPS = [
  ['About you', [['first_name', 'First name'], ['last_name', 'Last name'], ['preferred_name', 'Name you like to be called', 'Only if it differs'], ['email', 'Email'], ['phone', 'Phone, with country code', '+49 170 1234567'],
    ['city', 'City'], ['country', 'Country', 'In English, such as Germany'], ['company', 'Current employer'], ['linkedin', 'LinkedIn'], ['github', 'GitHub'], ['website', 'Website']]],
  ['Only you know these', [['work_countries', 'Where may you work without a visa?', 'For example: all EU countries as an EU citizen. For the UK I need sponsorship.', 1], ['nationality', 'Nationality'], ['pronouns', 'Pronouns', 'Such as he/him, she/her or they/them. Empty: never answered'], ['salary', 'Salary expectation', 'For example: 85,000 EUR gross a year'],
    ['notice', 'Notice period or earliest start', 'For example: 3 months to the end of a month'], ['relocate', 'Would you relocate?', 'For example: no, remote only'], ['office', 'Office days', 'For example: up to 2 days a month in Berlin'],
    ['travel', 'Travel', 'For example: 2 to 4 trips a year'], ['on_call', 'On-call', 'For example: yes, in a fair rotation']]]];
const PRIVACY = ['privacy', 'Always agree to privacy notices'];  // the one switch among the answers

function connect(host, note) {
  const box = $('connect');
  if (host) {
    const again = make('button', {type: 'button', textContent: note ? 'Sign in' : 'Open'});
    again.onclick = async () => note ? (await renew()) && start() : chrome.tabs.create({url: await base() + '/app'});
    box.replaceChildren(make('div', {className: 'on' + (note ? ' off' : '')}, make('i'), make('span', {}, make('b', {textContent: note || 'Connected'}), make('div', {className: 'muted small', textContent: host})), again));
    return;
  }
  box.replaceChildren(make('h2', {textContent: 'Connect your JobMaster'}), make('p', {className: 'muted', textContent: 'Takes ten seconds, and only once.'}),
    make('ol', {}, make('li', {textContent: 'Open your own JobMaster in a tab and sign in as usual.'}),
      make('li', {textContent: 'On that page, click the JobMaster icon next to the address bar. (Hidden? It is behind the puzzle piece. Pin it.)'}),
      make('li', {textContent: 'Press Connect in the panel that opens.'})));
}

function form(data) {
  $('grid').replaceChildren(...GROUPS.flatMap(([title, rows]) => [make('h3', {textContent: title}), ...rows.map(([key, label, placeholder = '', full]) =>
    make('div', {className: full ? 'full' : ''}, make('label', {htmlFor: key, textContent: label}), make('input', {id: key, name: key, value: data.me[key] || '', placeholder, maxLength: 500})))]),
    make('label', {className: 'switch full'}, make('input', {type: 'checkbox', id: PRIVACY[0], checked: !!data.me.privacy}), make('span', {}, make('b', {textContent: PRIVACY[1]}),
      make('span', {className: 'muted small', textContent: 'Ticks "I have read the privacy notice" and "you may process my data for this application" for you, also when the employer may contact you about its other jobs. Not covered: certifying that everything is true, recordings, marketing or passing your data on.'}))));
  $('answers').onsubmit = async event => {
    event.preventDefault();
    const all = {...Object.fromEntries(new FormData($('answers'))), privacy: $('privacy').checked ? 'yes' : ''};
    // Details that still match the CV are not stored, so a new CV keeps updating them.
    const changed = Object.fromEntries(Object.entries(all).filter(([key, value]) => value.trim() !== (data.me[key] || '') || data.saved[key]));
    $('saved').textContent = 'Saving…';
    try { await post('autofill/answers', changed); $('saved').textContent = 'Saved'; data = await load(); } catch (e) { $('saved').textContent = e.message; }
  };
}

function memory(data) {
  $('memory').hidden = !data.memory.length;
  $('notes').replaceChildren(...data.memory.map(note => {
    const drop = make('button', {type: 'button', className: 'link', textContent: 'Forget'});
    drop.onclick = async () => { drop.disabled = true; try { await post('autofill/remember', {q: note.q, a: ''}); memory(await load()); } catch (e) { drop.textContent = e.message; } };
    return make('div', {className: 'memo'}, make('b', {textContent: note.q}), drop, make('p', {textContent: note.a}));
  }));
}

async function file() {
  const {cv} = await chrome.storage.local.get('cv');
  $('file-name').textContent = cv ? cv.name : '';
  $('file-remove').hidden = !cv;
}
$('choose').onclick = () => $('file-input').click();
$('file-input').onchange = async () => {
  const [picked] = $('file-input').files;
  if (!picked) return;
  if (picked.size > 5e6 || !/\.pdf$/i.test(picked.name)) { $('file-name').textContent = 'Choose a PDF of at most 5 MB.'; return; }
  await chrome.storage.local.set({cv: {name: picked.name, data: toBase64(await picked.arrayBuffer())}});
  file();
};
$('file-remove').onclick = async () => { await chrome.storage.local.remove('cv'); file(); };

async function start() {
  const origin = await base(), host = origin && new URL(origin).host;
  let data = null, note = '';
  try { data = await load(); } catch (e) { note = e.message; if (e.kind === 'connect') { connect(''); return; } }
  connect(host, note);
  for (const id of ['answers', 'file']) $(id).hidden = !data;
  if (data) { form(data); memory(data); }
}
file();
start();
chrome.storage.onChanged.addListener(changes => { if (changes.base) start(); });
