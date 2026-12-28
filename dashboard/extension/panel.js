import {base, follow, get, load, pdf, post, renew} from './api.js';

const view = document.getElementById('view');
const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) key === 'style' ? el.setAttribute('style', value) : el[key] = value;
  el.append(...kids.flat().filter(kid => kid !== null && kid !== undefined && kid !== false));
  return el;
};
const button = (textContent, onclick, className = '') => h('button', {type: 'button', textContent, onclick, className});
const session = chrome.storage.session;
const flat = text => (text || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

let data = null;      // what JobMaster knows: details, jobs, finished applications
let now = null;       // {tab, frame, page, job, sure}. frame is null if the page can't be read
let round = 0;        // a newer look at the page cancels an older one
const results = new Map();  // tab id -> what was filled in there
const ads = new Map();      // page key -> the ad found or pasted there: {title, company, location, text}
let working = false, timer;

// ---------- the page ----------

const run = async (method, ...args) => (await chrome.scripting.executeScript({target: {tabId: now.tab, frameIds: [now.frame]},
  func: (m, a) => globalThis.jobmaster[m](...a), args: [method, args]}))[0].result;

async function look(tabId) {
  let target = {tabId, allFrames: true}, found;
  const ask = () => chrome.scripting.executeScript({target, func: () => globalThis.jobmaster?.status()});
  try { found = await ask(); } catch (error) {  // a form embedded in a company's own page, which the extension may not read
    const frame = (await session.get('frame:' + tabId))['frame:' + tabId];
    if (!frame) throw error;
    target = {tabId, frameIds: [frame]};
    found = await ask();
  }
  if (found.some(f => !f.result?.key)) {  // the tab was open before the extension or its last update, or it is a company's own career page
    await chrome.scripting.executeScript({target, files: ['content.js']});
    found = await ask();
  }
  const pages = found.filter(f => f.result?.key), top = pages.find(f => f.frameId === 0)?.result;
  const best = pages.filter(f => f.result.form).sort((a, b) => b.result.count - a.result.count)[0] || pages.find(f => f.result.sent) || pages.find(f => f.result.formUrl) || pages[0];
  if (!best) return null;
  // An embedded form often lacks the job's name, which is then on the page around it.
  return {frame: best.frameId, page: {...best.result, title: best.result.title || top?.title || '', company: best.result.company || (best.frameId ? top?.company : '') || ''}};
}

// ---------- which job is this? ----------

const words = text => new Set((text || '').toLowerCase().replace(/\([^)]*\)/g, ' ').match(/[\p{L}\p{N}+#]+/gu) || []);
function alike(a, b) {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  x.forEach(word => y.has(word) && both++);
  return 2 * both / (x.size + y.size);
}
// Jobs from the list, then the ones tailored to an ad from somewhere else.
const allJobs = () => [...data.jobs, ...(data.others || []).map(app => ({...app, id: 'app:' + app.id, application: app.id, has_ad: true, own: true, folder: ''}))];
const POSTING = /^(greenhouse|lever|ashby):/;
function match(job, page) {
  const name = flat(job.company), names = [page.company, page.slug].map(flat).filter(n => n.length > 2);
  const company = name.length > 2 && names.some(n => n.includes(name) || name.includes(n)) ? 1 : alike(job.company, page.company);
  return 0.45 * company + 0.55 * alike(job.title, page.title);
}
async function findJob(tabId, page) {
  // Another posting on the same portal is another job, however similar it sounds.
  const jobs = allJobs().filter(job => !(job.own && job.page !== page.key && POSTING.test(job.page) && POSTING.test(page.key))), [chosen, said] = await Promise.all(['job:', 'said:'].map(async key => (await session.get(key + tabId))[key + tabId]));
  if (said && page.key && said.key === page.key) return {job: jobs.find(job => job.id === said.job) || null, sure: true};
  const opened = jobs.find(job => job.id === chosen), same = page.key && jobs.find(job => job.page === page.key);
  if (opened && !same && (!page.title || alike(opened.title, page.title) >= 0.5)) return {job: opened, sure: true};
  if (same) return {job: same, sure: true};
  const best = jobs.map(job => [match(job, page), job]).sort((a, b) => b[0] - a[0])[0];
  if (best && best[0] >= 0.78 && !best[1].own && alike(best[1].title, page.title) > 0.95) return {job: best[1], sure: true};
  if (opened) return {job: opened, sure: false};
  return best && best[0] >= 0.6 ? {job: best[1], sure: false} : {job: null, sure: true};
}

// ---------- screens ----------

const show = (...kids) => { clearInterval(timer); view.replaceChildren(...kids.flat().filter(Boolean)); };
const message = (icon, title, text, ...more) => h('div', {className: 'card state'}, h('div', {className: 'art' + (icon === '✓' ? ' ok' : ''), textContent: icon}), h('h2', {textContent: title}),
  text && h('p', {className: 'muted', textContent: text}), more.length ? h('div', {className: 'stack'}, ...more) : null);

function problem(error) {
  if (error.kind === 'connect') return show(message('⌁', 'Connect your JobMaster', 'Open your JobMaster in a tab, sign in, and click the JobMaster icon there.'));
  if (error.kind === 'signin') return show(message('⚿', 'Sign in to JobMaster', 'Your login has run out. Sign in once and come back to this form.', button('Sign in', async event => {
    event.target.disabled = true;
    event.target.textContent = 'Signing in…';
    data = await renew();
    if (data) refresh();
    else event.target.replaceWith(button('I am signed in', refresh, 'primary wide'));
  }, 'primary wide')));
  return show(message('!', error.kind === 'update' ? 'Your JobMaster needs an update' : 'That did not work', error.message || String(error), button('Try again', refresh, 'wide')));
}

function connectCard(origin) {
  return message('⌁', 'Connect this JobMaster?', new URL(origin).host + ' will provide your CV, answers and jobs. Your normal login is used, no password is stored.', button('Connect', async () => {
    if (!await chrome.permissions.request({origins: [origin + '/*']})) return;
    await chrome.storage.local.set({base: origin});
    await follow(origin).catch(() => {});
    data = null;
    try { data = await load(); } catch (e) { return problem(e); }
    show(message('✓', 'Connected', data.has_cv ? 'Now fill in your standard answers once, such as notice period and salary. Every form uses them.' : 'Upload your CV in JobMaster under CV & applications. Then fill in your standard answers.',
      button('Set up my answers', () => chrome.runtime.openOptionsPage(), 'primary wide')));
  }, 'primary wide'));
}

function jobCard() {
  const {job, page} = now, card = h('section', {className: 'card job'});
  card.append(h('div', {className: 'top'}, h('span', {className: 'muted small', textContent: job ? job.company : page.company || 'Not in your list'}), button('Change', () => picker(card), 'link small')),
    h('h2', {textContent: job ? job.title : page.title || (now.frame === null ? 'Tailor to any job' : 'This job')}));
  return card;
}
async function choose(job) {
  await (job ? session.set({['job:' + now.tab]: job.id}) : session.remove('job:' + now.tab));
  await session.set({['said:' + now.tab]: {key: now.page.key, job: job?.id || ''}});
  Object.assign(now, {job, sure: true});
  results.delete(now.tab);
  ready();
}
function picker(card) {
  if (card.querySelector('.picker')) return card.querySelector('.pick').remove();
  const list = h('div', {className: 'picker'}), search = h('input', {type: 'search', placeholder: 'Search your jobs'});
  search.setAttribute('aria-label', 'Search your jobs');
  const draw = () => list.replaceChildren(...allJobs().filter(job => (job.title + ' ' + job.company).toLowerCase().includes(search.value.toLowerCase())).map(job => [search.value ? 0 : match(job, now.page), job])
    .sort((a, b) => b[0] - a[0]).slice(0, 25).map(([, job]) => h('button', {type: 'button', onclick: () => choose(job)}, h('b', {textContent: job.title}), h('span', {className: 'muted', textContent: job.company}))),
    h('button', {type: 'button', textContent: 'It is not in this list', onclick: () => choose(null)}));
  search.oninput = draw;
  draw();
  card.append(h('div', {className: 'pick', style: 'margin-top:12px'}, search, list));
  search.focus();
}

const newer = (a, b) => a.split('.').map(Number).reduce((found, n, i) => found || Math.sign(n - (Number(b.split('.')[i]) || 0)), 0) > 0;
function updateNote() {
  if (!data?.extension || !newer(data.extension, chrome.runtime.getManifest().version)) return null;
  return h('p', {className: 'muted small', style: 'text-align:center'}, `Version ${data.extension} of this extension is out. `, button('Get it', async () => chrome.tabs.create({url: await base() + '/app#applications'}), 'link'));
}

const pageAd = () => ads.get(now.page.key) || {title: now.page.title, company: now.page.company, location: now.page.location || '', text: ''};
const canTailor = () => now.job?.has_ad || pageAd().text.trim().length >= 200 && (now.job || pageAd().title.trim());

// The ad to tailor to: found on the page, or pasted.
function adBox(changed) {
  const {job, page} = now, ad = pageAd(), found = canTailor(), box = h('div', {className: 'ad'});
  const keep = (key, value) => { ads.set(page.key, Object.assign(ad, {[key]: value})); if (!job) page[key] = ad[key]; changed(); };
  const input = (key, name) => { const el = h('input', {value: ad[key], placeholder: name, maxLength: 200, oninput: () => keep(key, el.value)}); el.setAttribute('aria-label', name); return el; };
  const area = h('textarea', {value: ad.text, rows: 8, placeholder: 'Paste the whole job ad here', oninput: () => keep('text', area.value)});
  area.setAttribute('aria-label', 'Job ad');
  const edit = h('div', {className: 'stack', hidden: found}, !job && input('title', 'Job title'), !job && input('company', 'Company'), area);
  box.append(found ? h('div', {className: 'file'}, h('span', {textContent: '📋'}), h('b', {textContent: 'Job ad'}), h('span', {className: 'muted', textContent: `${ad.text.trim().split(/\s+/).length} words`}),
    button('Check', () => { edit.hidden = !edit.hidden; }, 'link')) : h('p', {className: 'small', textContent: ad.text ? 'Add the job title.' : 'The full ad was not found here. Copy it from the posting and paste it below.'}), edit);
  return box;
}

function ready() {
  const {job, page, sure} = now, card = jobCard(), tailored = job?.application, actions = h('div', {className: 'stack', style: 'margin-top:14px'});
  if (tailored) card.append(h('div', {className: 'files'}, ...[['cv', 'Tailored CV'], ['letter', 'Cover letter']].map(([which, name]) => h('div', {className: 'file'}, h('span', {textContent: '📄'}), h('b', {textContent: name}),
    button('Open', () => openPdf(tailored, which), 'link'), button('Download', () => openPdf(tailored, which, '?download'), 'link')))));
  if (tailored) { if (page.form) actions.append(button('Fill in this form', () => fill(), 'primary wide')); }
  else if (!data.has_cv) actions.append(h('p', {className: 'small', textContent: 'Upload your CV in JobMaster once. Every job is then tailored from it.'}), button('Upload my CV', async () => chrome.tabs.create({url: await base() + '/app#applications'}), 'primary wide'));
  else {
    const go = button(page.form ? 'Tailor CV and letter, then fill' : 'Tailor CV and letter', () => page.form ? fill({tailor: true}) : tailorOnly(), 'primary wide'), check = () => { go.disabled = !canTailor(); };
    if (!job?.has_ad) card.append(adBox(check));
    check();
    actions.append(go);
    if (page.form) actions.append(button('Fill with my CV as it is', () => fill(), 'wide'));
  }
  if (!page.form && page.formUrl) actions.append(button('Go to the application form', openForm, tailored ? 'primary wide' : 'wide'));
  if (!tailored && data.has_cv) actions.append(h('p', {className: 'muted small', textContent: 'Tailoring takes about half a minute and a few cents.'}));
  card.append(actions);
  const hint = now.frame === null ? tailored ? 'Download both and attach them to your application.' : 'This page can\'t be read. Click the JobMaster icon on it to try again, or paste the ad here.' : !page.form && !page.formUrl ? 'No application form on this page yet. The panel notices it by itself.' : page.form ? 'Your application only goes out when you press Submit yourself.' : '';
  show(job && !sure && h('div', {className: 'note'}, h('div', {textContent: `This page says "${page.title}"${page.company ? ', ' + page.company : ''}. Is it this job from your list?`}),
      h('div', {className: 'tools'}, button('Yes', () => choose(job), 'link'), button('No, another job', () => choose(null), 'link'))),
    job?.folder === 'applied' && h('div', {className: 'note', textContent: 'You already applied to this job, according to your JobMaster.'}), card,
    hint && h('p', {className: 'muted small', style: 'text-align:center', textContent: hint}), updateNote());
  if (now.frame !== null && !page.form && !page.formUrl) waitForForm();
}
const openPdf = async (application, which, query = '') => chrome.tabs.create({url: `${await base()}/app/applications/${application}/${which}.pdf${query}`});
async function openForm() {
  await session.set({['go:' + now.tab]: Date.now()});
  chrome.tabs.update(now.tab, {url: now.page.formUrl}).catch(() => {});
}

// ---------- filling ----------

function progress(names) {
  const rows = names.map(name => h('li', {}, h('span', {className: 'dot'}), h('span', {textContent: name})));
  show(jobCard(), h('div', {className: 'card'}, h('ul', {className: 'steps'}, rows)));
  return index => rows.forEach((row, i) => { row.className = i < index ? 'ok' : i === index ? 'on' : ''; row.firstChild.textContent = i < index ? '✓' : ''; });
}

const TAILORING = ['Tailoring your CV and letter', 'Checking every line against your CV'];
async function tailor(step) {
  const {tab, job, page} = now, ad = pageAd(), form = job ? {job: job.id} : {title: ad.title, company: ad.company, page: page.key};
  if (!job?.has_ad) form.ad = ad.text;
  const {id} = await post('applications/new', form);
  await post(`applications/${id}/write`);
  step(1);
  await post(`applications/${id}/check`);
  data = await load();
  now.job = allJobs().find(j => j.application === id) || job;
  if (now.frame === null) ads.delete(page.key);  // pasted, and used
  if (!job && now.job) await session.set({['job:' + tab]: now.job.id, ...(page.key ? {['said:' + tab]: {key: page.key, job: now.job.id}} : {})});
  return id;
}

async function tailorOnly() {
  if (working) return;
  working = true;
  const mine = now, step = progress(TAILORING);
  let error;
  try { step(0); await tailor(step); } catch (e) { error = e; }
  working = false;
  if (now !== mine) refresh();
  else error ? problem(error) : ready();
}

const letterText = app => [app.greeting, ...app.draft.letter.paragraphs.map(lines => lines.map(line => line.text).join(' ')), 'Kind regards,\n' + app.name].join('\n\n');
const jobForm = () => ({job: now.job?.own ? '' : now.job?.id || '', application: now.job?.own ? now.job.application : '', title: now.page.title, company: now.page.company, location: now.page.location || pageAd().location, ad: now.job?.has_ad ? '' : pageAd().text});

async function fill({tailor: first = false} = {}) {
  if (working) return;
  working = true;
  const mine = now, names = [...(first ? TAILORING : []), 'Reading the questions', 'Attaching your files and details', 'Answering the other questions'];
  const step = progress(names), at = names.length - 3;
  try {
    step(0);
    const application = first ? await tailor(step) : now.job?.application;
    step(at);
    await run('style');
    const fields = await run('scan'), me = data.me;
    if (!fields.length) throw new Error('No form was found on this page.');
    const app = application ? await get('applications/' + application) : null;
    const letter = app?.draft?.letter.paragraphs.length ? letterText(app) : '';
    const details = {...me, full_name: [me.first_name, me.last_name].filter(Boolean).join(' '), preferred_name: me.preferred_name || me.first_name, location: me.city, phone_country: me.country, letter_text: letter};
    // Without a city, the country answers "Location", but not a question that asks for the city.
    const noCity = f => f.kind === 'location' && !me.city, detail = f => noCity(f) && !/city|town/i.test(f.label) ? me.country : details[f.kind];
    const kept = f => f.value && f.kind !== 'phone_country', plain = fields.filter(f => f.type !== 'file' && detail(f) && !kept(f));
    const open = fields.filter(f => f.type !== 'file' && !kept(f) && !plain.includes(f) && !(f.kind in details));
    const rows = new Map(fields.map(f => [f.id, {...f, state: kept(f) ? 'done' : f.required ? 'need' : 'skip', why: kept(f) ? 'Was already filled in.' : noCity(f) ? 'Add your city once in the settings.' : ''}]));
    const set = (id, change) => Object.assign(rows.get(id), change);

    step(at + 1);
    // The AI starts while the files are attached. A failure must not stop the rest.
    const asking = open.length ? post('autofill/suggest', {...jobForm(), fields: JSON.stringify(open)}).catch(error => ({error})) : Promise.resolve({answers: {}, left: {}});
    for (const f of fields.filter(f => f.type === 'file' && !f.value)) {
      const which = {cv_file: 'cv', letter_file: 'letter'}[f.kind];
      const file = !which ? null : application && (which === 'cv' || letter) ? await pdf(application, which) : which === 'cv' && data.has_cv ? await pdf('', 'cv').catch(() => null) : null;
      if (file && await run('attach', f.id, file.name, file.data)) set(f.id, {state: 'done', why: file.name});
      else if (f.required) set(f.id, {why: which === 'cv' ? 'Attach your CV here.' : 'Attach a file here.'});
    }
    const failed = new Set(await run('fill', plain.map(f => ({id: f.id, values: [detail(f)], near: f.kind === 'location' ? me.country : '', state: f.kind === 'letter_text' || noCity(f) ? 'check' : 'done'}))));
    for (const f of plain) set(f.id, failed.has(f.id) ? {state: 'need', why: `Could not enter "${detail(f).slice(0, 60)}".`} : noCity(f) ? {state: 'check', why: 'Only your country is known. Add your city once in the settings.'} : {state: f.kind === 'letter_text' ? 'check' : 'done', why: f.kind === 'letter_text' ? 'Your tailored letter.' : 'Your details'});

    step(at + 2);
    const reply = await asking, answers = reply.answers || {}, left = reply.left || {};
    const wrote = open.filter(f => answers[f.id]).map(f => ({id: f.id, values: answers[f.id].values, near: '', state: answers[f.id].basis === 'written' || answers[f.id].check ? 'check' : 'done'}));
    const missed = new Set(wrote.length ? await run('fill', wrote) : []);
    for (const f of open) {
      const a = answers[f.id];
      if (a && !missed.has(f.id)) set(f.id, {state: a.basis === 'written' || a.check ? 'check' : 'done', why: a.check || {written: 'AI draft from your CV. Read it.', cv: 'From your CV', saved: 'From your saved answers', agreed: 'Agreed, as you chose in the settings.'}[a.basis], basis: a.basis, sources: a.sources, text: a.values.join(', ')});
      else if (a) set(f.id, {state: 'need', why: `Could not enter "${a.values.join(', ').slice(0, 90)}". Please do it by hand.`});
      else if (left[f.id] === 'private') set(f.id, {why: 'Personal question. Yours to answer or skip.', left: true});
      else if (left[f.id] === 'consent') set(f.id, {why: 'Read this and decide yourself.', left: true});
      else set(f.id, {why: reply.error ? 'Not answered.' : f.required ? 'Needs your own answer.' : ''});
    }
    for (const row of rows.values()) if (row.state === 'need') run('setState', row.id, 'need');
    const result = {rows: [...rows.values()], error: reply.error?.message || '', ownWords: !!reply.own_words, cost: reply.cost || 0, page: mine.page};
    results.set(mine.tab, result);
    await (now.job && !now.job.own ? session.set({['filled:' + mine.tab]: now.job.id}) : session.remove('filled:' + mine.tab));
    if (now.tab === mine.tab) done();
  } catch (error) {
    results.delete(mine.tab);
    problem(error);
  } finally {
    working = false;
    if (now !== mine) refresh();
  }
}

// ---------- the result ----------

function done() {
  const result = results.get(now.tab), open = new Set();
  let drawn = '';
  const ring = h('div', {className: 'ring'}), title = h('h2'), sub = h('p', {className: 'muted small'}), body = h('div', {className: 'stack'}), last = h('div', {className: 'last', textContent: 'Read through the form once, then press Submit there.'});

  function card(row, value) {
    const el = h('div', {className: `field ${row.state}${open.has(row.id) ? ' open' : ''}`}, h('button', {type: 'button', className: 'q', title: 'Show it on the form', textContent: row.label.length > 170 ? row.label.slice(0, 160) + '…' : row.label, onclick: () => run('show', row.id)}));
    const text = row.type === 'file' ? '' : value;
    if (row.why && row.why !== text && !(row.why === 'Your details' && text)) el.append(h('p', {className: row.state === 'check' ? 'why' : 'muted', textContent: row.why}));
    if (text && row.state !== 'need') el.append(h('p', {className: 'text', textContent: text}));
    const tools = h('div', {className: 'tools'});
    if (row.state === 'check') tools.append(button('Looks good', () => { row.state = 'done'; run('setState', row.id, 'done'); draw(); }, 'link'));
    if (row.basis === 'written') for (const [name, wish] of [['Shorter', 'Make it about half as long. Keep the strongest point.'], ['Try again', 'Write a clearly different version, with another example from the CV if there is one.']])
      tools.append(button(name, event => rewrite(row, wish, event.target), 'link'));
    if (row.sources?.length) tools.append(button(open.has(row.id) ? 'Less' : 'Proof', () => { open.has(row.id) ? open.delete(row.id) : open.add(row.id); draw(); }, 'link'));
    if (!row.left && !row.kind && row.type !== 'file' && text && (row.filledByYou || row.basis === 'written') && row.state === 'done' && !row.kept) tools.append(button('Remember this answer', async event => {
      event.target.disabled = true;
      try { await post('autofill/remember', {q: row.label, a: value}); row.kept = true; draw(); } catch (e) { event.target.textContent = e.message; }
    }, 'link'));
    if (row.kept) tools.append(h('span', {className: 'muted', textContent: 'Remembered'}));
    if (tools.children.length) el.append(tools);
    if (open.has(row.id)) el.append(h('ul', {className: 'src'}, row.sources.map(source => h('li', {textContent: source}))));
    return el;
  }

  async function rewrite(row, wish, target) {
    target.disabled = true;
    target.textContent = 'Writing…';
    try {
      const {answers, cost} = await post('autofill/suggest', {...jobForm(), fields: JSON.stringify([row]), wish: `${wish} The current text: ${result.values[row.id]}`});
      const a = answers[row.id];
      if (!a) throw new Error('No better version came back.');
      await run('fill', [{id: row.id, values: a.values, near: '', state: 'check'}]);
      Object.assign(row, {state: 'check', why: a.check || 'New draft. Read it.', sources: a.sources, kept: false});
      result.cost += cost;
      drawn = '';
      await poll();
    } catch (e) { target.textContent = e.message; }
  }

  function draw() {
    const v = result.values, group = (name, state) => {
      const rows = result.rows.filter(row => row.state === state);
      return rows.length ? h('section', {className: 'group'}, h('h3', {textContent: `${name} (${rows.length})`}), rows.map(row => card(row, v[row.id]))) : null;
    };
    const fold = (name, state) => { const g = group(name, state); if (!g) return null; g.firstChild.remove(); const was = body.querySelector(`[data-fold=${state}]`)?.open; const el = h('details', {open: !!was}, h('summary', {textContent: `${name} (${g.children.length})`}), g); el.dataset.fold = state; return el; };
    const count = state => result.rows.filter(row => row.state === state).length, need = count('need'), check = count('check'), ok = count('done'), all = need + check + ok || 1;
    ring.textContent = `${ok}/${all}`;
    ring.setAttribute('style', `--p:${100 * ok / all}`);
    title.textContent = need ? `${need} ${need === 1 ? 'question needs' : 'questions need'} you` : check ? `${check} ${check === 1 ? 'answer' : 'answers'} to read` : 'Ready to send';
    sub.textContent = need || check ? 'Click a question to jump to it on the form.' : 'Everything that is required has an answer.';
    last.hidden = !!(need || check);
    body.replaceChildren(...[result.error && h('div', {className: 'note err', textContent: 'The other questions were not answered: ' + result.error}),
      result.ownWords && h('div', {className: 'note', textContent: 'This employer wants answers in your own words or without AI, so no texts were written for you.'}),
      group('Needs you', 'need'), group('Read these', 'check'), fold('Filled in', 'done'), fold('Optional, left empty', 'skip')].filter(Boolean));
  }

  async function poll() {
    let values;
    try { values = await run('values'); } catch { return; }  // the page is gone; the next look at it takes over
    if (!values || !Object.keys(values).length || results.get(now?.tab) !== result) return;
    for (const row of result.rows) {
      const filled = !!values[row.id];
      if (row.state === 'need' && filled) { Object.assign(row, {state: 'done', why: row.left ? row.why : 'Your answer', filledByYou: true}); run('setState', row.id, 'done'); }
      else if (row.state === 'done' && row.required && !filled && row.type !== 'file') { Object.assign(row, {state: 'need', why: 'This is empty again.'}); run('setState', row.id, 'need'); }
      else if (row.state === 'skip' && filled) Object.assign(row, {state: 'done', filledByYou: true});
    }
    result.values = values;
    const picture = JSON.stringify([values, result.rows.map(row => row.state)]);
    if (picture !== drawn) { drawn = picture; draw(); }
  }

  result.values ||= {};
  show(jobCard(), h('section', {className: 'card score'}, ring, h('div', {}, title, sub)), body, last,
    h('div', {className: 'tools', style: 'justify-content:center'}, button('Fill again', () => { results.delete(now.tab); ready(); }, 'link'), result.cost ? h('span', {className: 'muted', textContent: `AI cost: $${result.cost.toFixed(4)}`}) : null));
  poll();
  timer = setInterval(poll, 1300);
}

function sent(state) {
  const job = data?.jobs.find(j => j.id === state.job);
  results.delete(now.tab);
  show(message('✓', 'Application sent', job ? `${job.title}, ${job.company}` : now.page?.title || '', h('p', {className: state.ok ? 'muted' : 'note', textContent: state.ok ? 'Moved to Applied in your JobMaster.' : state.job ? 'Could not update JobMaster. Move the job to Applied there.' : 'This job is not in your JobMaster.'})));
}

// ---------- following the open tab ----------

// Some forms appear a while after the page, or only after Apply is pressed there.
function waitForForm() {
  timer = setInterval(async () => { if ((await look(now.tab).catch(() => null))?.page.form) { clearInterval(timer); refresh(); } }, 1000);
}

async function refresh() {
  if (working) { now = {...now}; return; }  // looked at again when the form is finished
  const mine = ++round;
  const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
  const tabId = Number(new URLSearchParams(location.search).get('tab')) || tab?.id;
  if (!tabId) return;
  try {
    const origin = await base();
    let here = null, found = null;
    try {
      here = (await chrome.scripting.executeScript({target: {tabId}, func: () => ({jobmaster: !!document.querySelector('meta[name=jobmaster]'), origin: location.origin})}))[0].result;
    } catch { /* a page the extension may not read */ }
    if (mine !== round) return;
    if (here?.jobmaster && here.origin !== origin) return show(connectCard(here.origin));
    if (!origin) throw Object.assign(new Error(), {kind: 'connect'});
    if (!data) {
      show(h('div', {className: 'card state'}, h('p', {className: 'muted', textContent: 'Loading…'})));
      data = await load();
    }
    if (mine !== round) return;
    if (here?.jobmaster) return show(message('✓', 'JobMaster is connected', 'Press Open ad on a job and click through to the application form. Then press "Fill with JobMaster" there.', button('My answers', () => chrome.runtime.openOptionsPage(), 'wide')));
    found = await look(tabId).catch(() => null);
    if (mine !== round) return;
    found ||= {frame: null, page: {title: '', company: '', key: ''}};
    const {page} = found, ad = !found.page.sent && found.frame !== null && !ads.has(page.key) && await chrome.scripting.executeScript({target: {tabId, frameIds: [found.frame]}, func: () => globalThis.jobmaster.ad()}).then(got => got[0].result, () => null);
    if (mine !== round) return;
    if (ad) ads.set(page.key, {...ad, title: ad.title || page.title, company: ad.company || page.company, location: ad.location || page.location});
    if (ads.has(page.key)) Object.assign(page, {title: ads.get(page.key).title, company: ads.get(page.key).company});
    const before = results.get(tabId), which = await findJob(tabId, page);
    if (mine !== round) return;
    now = {tab: tabId, ...found, ...which};
    if (found.frame === null) return ready();
    const [state, go] = await Promise.all(['sent:', 'go:'].map(async key => (await session.get(key + tabId))[key + tabId]));
    if (mine !== round) return;
    if (found.page.sent) return sent(state || {job: ''});
    if (!found.page.form && found.page.formUrl) {
      const open = () => chrome.tabs.update(tabId, {url: found.page.formUrl}).catch(() => {});
      if (go && Date.now() - go < 15000) return open();
      return ready();
    }
    if (!found.page.form) return ready();
    if (before && Object.keys(await run('values') || {}).length) return done();
    results.delete(tabId);
    if (go) await session.remove('go:' + tabId);
    if (go && Date.now() - go < 30000 && now.job?.application && now.sure) return fill();
    return ready();
  } catch (error) {
    if (mine === round) problem(error);
  }
}

document.getElementById('settings').onclick = () => chrome.runtime.openOptionsPage();
chrome.tabs.onActivated.addListener(() => refresh());
let soon;
chrome.tabs.onUpdated.addListener((id, info, tab) => { if ((tab.active || id === now?.tab) && (info.status === 'complete' || info.url)) { clearTimeout(soon); soon = setTimeout(refresh, 350); } });
session.onChanged.addListener(changes => {
  const mine = key => now && changes[key + now.tab]?.newValue;
  if (mine('go:') || mine('open:')) refresh();
  else if (mine('sent:')) sent(mine('sent:'));
});
// Coming back from the settings page or from tailoring in JobMaster.
document.addEventListener('visibilitychange', () => { if (!document.hidden && !working) { data = null; refresh(); } });
chrome.tabs.onActivated.addListener(() => { if (!working) load().then(fresh => { data = fresh; }).catch(() => {}); });
refresh();
