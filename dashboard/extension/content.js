// The form engine. Runs inside the application page (and inside its frames), reads the questions and fills in answers.
// It never presses Submit. The side panel calls these functions through chrome.scripting.
(() => {
  if (globalThis.jobmaster?.ad) return;  // an older version is replaced

  const sleep = ms => new Promise(done => setTimeout(done, ms));
  const tidy = text => (text || '').replace(/\s+/g, ' ').trim();
  const flat = text => (text || '').normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}+#%]/gu, '');
  const seen = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const host = location.hostname;
  const portal = /(^|\.)greenhouse\.io$/.test(host) ? 'Greenhouse' : /(^|\.)lever\.co$/.test(host) ? 'Lever'
    : /(^|\.)ashbyhq\.com$/.test(host) ? 'Ashby' : '';

  async function until(test, ms = 2000, step = 40) {
    const end = Date.now() + ms;
    for (let tries = 1; ; tries++) {
      const value = test();
      if (value) return value;
      if (Date.now() > end && tries > 5) return null;  // Chrome slows the clock down in tabs that are not in front
      await sleep(step);
    }
  }

  // ---------- finding the questions ----------

  const CONTROLS = 'input, textarea, select, [role=combobox], [data-option]';
  const SKIP = /captcha|csrf|token|honeypot/i;

  function usable(el) {
    if (el.disabled || el.closest('.iti__dropdown-content, [id^="iti-"], .grecaptcha-badge, [class*=captcha]') || SKIP.test(el.name + el.id)) return false;
    if (el.matches('[data-option]')) return seen(el);
    const type = el.type;
    if (['hidden', 'submit', 'button', 'image', 'reset', 'search', 'password'].includes(type) && !el.matches('[role=combobox]')) return false;
    if (type === 'file') return !el.closest('[class*=autofill]');
    if (type === 'radio' || type === 'checkbox') return !el.closest('[class*=yesno]') && (seen(el) || seen(el.labels?.[0]) || seen(el.parentElement));
    // Hidden text fields are traps for bots or helpers of a custom dropdown.
    return seen(el) && el.getAttribute('aria-hidden') !== 'true' && !(el.tabIndex < 0 && el.readOnly);
  }

  function findForm() {
    const good = [...document.forms].map(form => [form, [...form.querySelectorAll(CONTROLS)].filter(usable)])
      .filter(([form, list]) => list.length >= 3 && (form.querySelector('input[type=file]') || list.some(el => /mail/i.test(el.type + el.name + el.id))));
    if (good.length) return good.sort((a, b) => b[1].length - a[1].length)[0][0];
    const file = document.querySelector('input[type=file]'), list = [...document.querySelectorAll(CONTROLS)].filter(usable);
    return file && list.length >= 3 && list.some(el => /mail/i.test(el.type + el.name + el.id)) ? document.body : null;
  }

  // The largest box around these controls that holds no other question.
  function boxOf(controls, all, root) {
    let box = controls[0];
    while (box !== root && !controls.every(el => box.contains(el))) box = box.parentElement;
    const others = all.filter(el => !controls.includes(el));
    while (box.parentElement && box !== root && box.parentElement !== root && box.parentElement !== document.body && !others.some(el => box.parentElement.contains(el))) {
      box = box.parentElement;
    }
    return box;
  }

  const labelOf = el => tidy(el.labels?.[0]?.innerText || el.getAttribute('aria-label') || el.parentElement?.innerText || el.value);

  function describe(controls, box, options) {
    const first = controls[0], refs = (first.getAttribute('aria-labelledby') || first.closest('[role=group],[role=radiogroup]')?.getAttribute('aria-labelledby') || '').split(/\s+/);
    const lines = (box.innerText || '').split('\n').map(tidy).filter(Boolean);
    const known = new Set(options.map(flat));
    const heading = box.querySelector('.ashby-application-form-question-title, legend, .application-label, .upload-label, .select__label');
    const own = controls.length === 1 && !['radio', 'checkbox', 'file'].includes(first.type) ? first.labels?.[0] : null;
    const label = tidy(heading?.innerText) || tidy(own?.innerText) || refs.map(id => id && tidy(document.getElementById(id)?.innerText)).filter(Boolean).join(' ')
      || lines.find(line => !known.has(flat(line))) || tidy(first.getAttribute('aria-label') || first.placeholder);
    const noise = /^(select\.{3}|start typing.*|attach|dropbox|google drive|enter manually|accepted file types.*|upload file|or drag and drop here|type here.*|pick date.*|(please )?select|-+|0 ?\/ ?\d+)$/i;
    const help = lines.filter(line => !known.has(flat(line)) && !label.includes(line) && !line.includes(label) && !noise.test(line)).join(' ');
    const required = controls.some(el => el.required || el.getAttribute('aria-required') === 'true')
      || /[*✱]|\(required\)/.test(label) || lines.some(line => line.startsWith(label) && /^ ?[*✱]/.test(line.slice(label.length)))  // the star can stand next to the label
      || !!box.querySelector('[class*=_required_], .required, [aria-required=true]');
    return {nameless: !label, label: tidy((label || first.name).replace(/[*✱]|\(required\)/g, '')).replace(/ ?:$/, '').slice(0, 700), help: help.slice(0, 500), required};
  }

  // ---------- custom dropdowns ----------

  const comboBox = el => el.closest('.select__container, .select-shell, [class*=inputContainer], [class*=combobox]') || el.parentElement;
  const lists = () => [...document.querySelectorAll('[role=listbox], .select__menu')].filter(list => seen(list) && !list.closest('.iti__dropdown-content'));
  const appeared = new WeakMap();  // dropdown -> a list that is drawn elsewhere on the page
  function listOf(el) {
    const id = el.getAttribute('aria-controls') || el.getAttribute('aria-owns');
    return [id && document.getElementById(id), comboBox(el).querySelector('[role=listbox], .select__menu'), appeared.get(el)].find(list => list?.isConnected && seen(list)) || null;
  }
  const optionsIn = list => list ? [...list.querySelectorAll('[role=option], .select__option')].filter(seen) : [];
  const press = (el, ...types) => types.forEach(type => el.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, {bubbles: true, cancelable: true, button: 0, view: window})));

  async function openList(el) {
    if (listOf(el)) return listOf(el);
    const before = lists();  // a list that was already there belongs to another question
    const opened = () => {
      const fresh = listOf(el) || lists().find(list => !before.includes(list));
      if (fresh) appeared.set(el, fresh);
      return fresh;
    };
    el.focus();
    press(el.closest('.select__control') || el, 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click');
    let list = await until(opened, 300);
    if (!list) {
      const toggle = comboBox(el).querySelector('button');
      if (toggle) press(toggle, 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click');
      list = await until(opened, 400);
    }
    return list;
  }
  async function closeList(el) {
    if (listOf(el)) el.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true}));
    el.blur();
    el.dispatchEvent(new FocusEvent('focusout', {bubbles: true}));
    await until(() => !listOf(el), 500, 15);
  }
  const comboValue = el => tidy([...comboBox(el).querySelectorAll('.select__single-value, .select__multi-value__label')].map(x => x.innerText).join(', ')) || tidy(el.value || (el.tagName === 'BUTTON' ? el.innerText : ''));

  // ---------- reading ----------

  let fields = new Map(), root = null;

  function collect() {
    root = findForm();
    if (!root) return [];
    const all = [...root.querySelectorAll(CONTROLS)].filter(usable), taken = new Set(), out = [];
    for (const el of all) {
      if (taken.has(el)) continue;
      let controls = [el], type = 'text', options = [];
      if (el.matches('[data-option]')) {
        controls = [...el.parentElement.querySelectorAll('[data-option]')];
        type = 'choice';
        options = controls.map(button => tidy(button.innerText));
      } else if (el.type === 'radio' || el.type === 'checkbox') {
        const near = el.closest('fieldset, [role=group], [role=radiogroup], .application-question, [class*=fieldEntry]');
        controls = all.filter(other => other.type === el.type && (other === el || (el.name && other.name === el.name) || (el.type === 'checkbox' && near && near.contains(other))));
        options = controls.map(labelOf);
        type = el.type === 'radio' ? 'choice' : controls.length > 1 ? 'multi' : 'tick';
      } else if (el.type === 'file') type = 'file';
      else if (el.tagName === 'SELECT') {
        type = el.multiple ? 'multi' : 'choice';
        options = [...el.options].filter(o => o.value && !o.disabled && !/^(please )?select\b|^[-–—. ]*$/i.test(tidy(o.text))).map(o => tidy(o.text));
      } else if (el.matches('[role=combobox]')) type = 'combo';
      else if (el.type === 'date' || el.matches('[class*=input-date]')) type = 'date';
      else if (el.type === 'number') type = 'number';
      else if (el.tagName === 'TEXTAREA') type = 'long';
      controls.forEach(control => taken.add(control));
      const box = boxOf(controls, all, root);
      out.push({controls, el, box, type, options, ...describe(controls, box, options), max: el.maxLength > 0 ? el.maxLength : 0});
    }
    return out;
  }

  function valueOf(field) {
    const {el, controls, type} = field;
    if (type === 'file') return el.files.length ? el.files[0].name : '';
    if (el.matches('[data-option]')) return tidy(controls.find(b => b.getAttribute('aria-pressed') === 'true')?.innerText);
    if (el.type === 'radio' || el.type === 'checkbox') return controls.filter(c => c.checked).map(labelOf).join(', ');
    if (el.tagName === 'SELECT') return el.value ? tidy(el.selectedOptions[0]?.text) : '';
    return type === 'combo' ? comboValue(el) : (el.value || '').trim();
  }

  // Which plain detail a field asks for. These are filled in without AI.
  function kindOf({el, label, type}) {
    const id = `${el.name} ${el.id}`, text = label.toLowerCase();
    if (type === 'file') return /cover|anschreiben|motivation/i.test(id + text) ? 'letter_file' : /r[eé]sum[eé]|curriculum|cv|lebenslauf/i.test(id + ' ' + text) ? 'cv_file' : '';
    if (type === 'combo' && el.id === 'country' && /phone/i.test(boxText(el))) return 'phone_country';
    if (/^(_systemfield_)?location\b|location-input|candidate-location/i.test(el.id) || (/^(current |your )?(location|city)( \(city\))?$/.test(text)) || /where are you (currently )?(located|based)|which city/.test(text)) return 'location';
    if (!['text', 'long'].includes(type)) return type === 'combo' || type === 'choice' ? (/^country$|country (of residence|do you (currently )?(live|reside))|(current|your) country/.test(text) ? 'country' : '') : '';
    if (el.name === 'comments' || /^(cover letter|anschreiben)\b/.test(text)) return 'letter_text';
    if (text.length > 80) return '';
    if (/preferred.*name|name you.d prefer|goes? by|nickname/.test(text)) return 'preferred_name';
    if (/first.?name|given name|vorname/.test(text)) return 'first_name';
    if (/last.?name|surname|family name|nachname/.test(text)) return 'last_name';
    if (/^(full |legal |your |full legal )?name$/.test(text) || el.id === '_systemfield_name') return 'full_name';
    if (el.type === 'email' || /^e-?mail([ -]?(address|adresse))?( ?\/ ?(login|user ?name))?$/.test(text)) return 'email';
    if (el.type === 'tel' || /^(mobile |phone |telephone )?(phone|number|mobile|telephone)( number)?$/.test(text)) return 'phone';
    if (/linked.?in/.test(text)) return 'linkedin';
    if (/github/.test(text) && !/describe|experience/.test(text)) return 'github';
    if (/^(your |personal |other |a link to your )?(website|portfolio|blog)\b/.test(text) && !/twitter/.test(text)) return 'website';
    if (/^(current|present|most recent) (company|employer)( name)?$/.test(text)) return 'company';
    return /^country( of residence)?$|(current|your) country of residence|^which country do you (currently )?(live|reside)/.test(text) ? 'country' : '';
  }
  const boxText = el => el.closest('fieldset, .phone-input, [class*=phone]')?.innerText || '';

  async function scan() {
    fields = new Map();
    const out = [], x = scrollX, y = scrollY;
    for (const [i, field] of collect().entries()) {
      const id = 'f' + (i + 1);
      field.kind = kindOf(field);
      field.value = valueOf(field);
      if (field.nameless && !field.kind && !field.required) continue;  // nobody can tell what it asks for
      if (field.type === 'combo' && (!field.kind || field.kind === 'location') && !field.value) {
        const list = await openList(field.el);
        await until(() => !/loading/i.test(listOf(field.el)?.innerText || ''), 1500);
        field.options = optionsIn(listOf(field.el)).map(option => tidy(option.innerText)).filter(text => !/^no (options|results)/i.test(text));
        field.many = !!list?.matches('[aria-multiselectable=true]') || !!comboBox(field.el).querySelector('[class*=value-container--is-multi]');
        await closeList(field.el);
        // A fixed list of places is not a search for a city. Often it is simply every country.
        if (field.options.length) field.kind = ['Germany', 'France', 'India'].every(name => field.options.includes(name)) && field.kind ? 'country' : '';
      }
      fields.set(id, field);
      out.push({id, label: field.label, help: field.help, required: field.required, value: field.value, kind: field.kind, options: field.options, max: field.max,
        type: field.type === 'combo' ? (field.options.length ? (field.many ? 'multi' : 'choice') : 'lookup') : field.type});
    }
    scrollTo(x, y);
    return out;
  }

  // ---------- filling ----------

  function type(el, value) {
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, value);  // the way React and others notice
    el.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: value}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
  }
  function leave(el) {
    el.blur();
    el.dispatchEvent(new FocusEvent('blur'));
    el.dispatchEvent(new FocusEvent('focusout', {bubbles: true}));
  }

  function bestOption(options, wanted, texts = options.map(o => tidy(o.innerText))) {
    const want = flat(wanted), all = texts.map(flat);
    for (const test of [t => t === want, t => t.startsWith(want), t => want.length > 3 && t.includes(want)]) {
      const i = all.findIndex(test);
      if (i >= 0) return options[i];
    }
    return null;
  }

  async function pick(field, wanted, near) {
    const {el} = field;
    let list = await openList(el), option = bestOption(optionsIn(list), wanted);
    if (!option && el.tagName === 'INPUT') {  // long or online lists only show matches for what is typed
      type(el, wanted);
      await until(() => optionsIn(listOf(el)).some(o => !/loading|no (options|results)/i.test(o.innerText)), 4000);
      await sleep(250);
      const found = optionsIn(listOf(el)).filter(o => !/loading|no (options|results)/i.test(o.innerText));
      option = (near && found.find(o => flat(o.innerText).startsWith(flat(wanted)) && flat(o.innerText).includes(flat(near)))) || bestOption(found, wanted);
    }
    if (!option) {
      if (el.tagName === 'INPUT' && el.value) type(el, '');
      await closeList(el);
      return false;
    }
    const text = flat(option.innerText);
    option.scrollIntoView({block: 'nearest'});
    press(option, 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click');
    await until(() => comboValue(el), 600);
    if (!field.many) await closeList(el);
    const now = flat(comboValue(el));
    return !!now && (text.includes(now) || now.includes(text) || now.includes(flat(wanted)));
  }

  async function click(control) {
    (control.labels?.[0] && !seen(control) ? control.labels[0] : control).click();
    await sleep(30);
  }

  async function put(field, values, near) {
    const {el, controls} = field, value = values[0];
    if (el.matches('[data-option]')) {
      const button = bestOption(controls, value);
      if (button && button.getAttribute('aria-pressed') !== 'true') await click(button);
      return button?.getAttribute('aria-pressed') === 'true';
    }
    if (el.type === 'radio' || el.type === 'checkbox') {
      const want = values.map(flat);
      for (const control of controls) if (want.includes(flat(labelOf(control))) && !control.checked) await click(control);
      return controls.some(control => control.checked);
    }
    if (el.tagName === 'SELECT') {
      const option = bestOption([...el.options], value, [...el.options].map(o => tidy(o.text)));
      if (!option) return false;
      option.selected = true;
      el.dispatchEvent(new Event('input', {bubbles: true}));
      el.dispatchEvent(new Event('change', {bubbles: true}));
      return el.value === option.value;
    }
    if (field.type === 'combo') {
      let ok = true;
      for (const one of values) ok = await pick(field, one, near) && ok;
      if (field.many) await closeList(el);
      return ok;
    }
    if (field.type === 'date' && el.type !== 'date') {
      const [y, m, d] = value.split('-');
      type(el, d ? `${m}/${d}/${y}` : value);
      el.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true}));
      leave(el);
      return !!el.value;
    }
    type(el, value);
    if (field.kind === 'location') {
      el.dispatchEvent(new KeyboardEvent('keydown', {key: value.at(-1), bubbles: true}));  // Lever starts its search on a key press
      // Suggestions appear below the field, best match first.
      const rows = await until(() => {
        const found = [...(field.box.querySelectorAll('.dropdown-results > *, [role=option]'))].filter(seen);
        return found.length ? found : null;
      }, 2500);
      const row = rows?.find(r => near && flat(r.innerText).includes(flat(near))) || rows?.[0];
      if (row) press(row, 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click');
      await sleep(80);
    }
    leave(el);
    return flat(el.value).length > 0;
  }

  const mark = (field, state) => field.box.setAttribute('data-jobmaster', state);

  // answers: [{id, values, near, state}]. Returns the ids that did not take.
  async function fill(answers) {
    const failed = [], x = scrollX, y = scrollY;
    for (const {id, values, near, state} of answers) {
      const field = live(id);
      let ok = false;
      try { ok = !!field && await put(field, values, near); } catch { /* reported as not filled */ }
      if (field) mark(field, ok ? state || 'done' : 'need');
      if (!ok) failed.push(id);
      await sleep(15);
    }
    scrollTo(x, y);
    return failed;
  }

  // Pages redraw themselves, for example after a CV is attached. Find the same question again.
  function live(id) {
    const field = fields.get(id);
    if (!field || field.el.isConnected) return field;
    const again = collect().find(other => other.label === field.label && other.type === field.type);
    if (again) Object.assign(field, again, {kind: field.kind, many: field.many, options: field.options.length ? field.options : again.options});
    return again ? field : null;
  }

  async function attach(id, name, base64) {
    const field = live(id);
    if (!field) return false;
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const files = new DataTransfer();
    files.items.add(new File([bytes], name, {type: 'application/pdf'}));
    const {el, box} = field;
    el.files = files.files;
    el.dispatchEvent(new Event('input', {bubbles: true}));
    el.dispatchEvent(new Event('change', {bubbles: true}));
    // Lever reads the CV and writes its own guesses into the form, so wait until it is done.
    const shown = await until(() => (box.isConnected ? box : document.body).innerText.includes(name.slice(0, 18)) && !document.querySelector('.resume-upload-working[style*="block"]'), 9000, 120);
    if (portal === 'Lever') await sleep(1200);
    const after = live(id) || field, wrong = [...after.box.querySelectorAll('[class*=error], [role=alert]')].some(e => seen(e) && tidy(e.innerText));
    const ok = !wrong && !!(shown || el.files.length);
    mark(after, ok ? 'done' : 'need');
    return ok;
  }

  // ---------- the page itself ----------

  function about() {
    const h1 = tidy(document.querySelector('.job__title h1, h1.app-title, .posting-headline h2, h1')?.innerText), doc = tidy(document.title);
    let title = h1, company = tidy(document.querySelector('meta[property="og:site_name"]')?.content);
    let m;
    if (portal === 'Greenhouse' && (m = doc.match(/^Job Application for (.+) at (.+)$/))) [, title, company] = m;
    if (portal === 'Lever') { if ((m = doc.match(/^(.+?) [-–] (.+)$/))) [, company, title] = m; title = tidy(document.querySelector('.posting-headline h2, .posting-header h2')?.innerText) || title; }
    if (portal === 'Ashby' && (m = doc.match(/^(.+) @ (.+)$/))) [, title, company] = m;
    if (!portal) title = title.replace(/\s*[-–|:]\s*(application|apply( now)?|bewerbung|jetzt bewerben)$/i, '');
    const slug = portal === 'Greenhouse' ? (new URLSearchParams(location.search).get('for') || location.pathname.split('/')[1]) : portal ? location.pathname.split('/')[1] : host.replace(/^(www|careers|jobs)\./, '').split('.')[0];
    const place = tidy(document.querySelector('.job__location, .posting-headline .location, .posting-categories .location')?.innerText);
    return {title: title.slice(0, 200), company: company.slice(0, 200), location: place.slice(0, 200), slug: decodeURIComponent(slug || ''), key: pageKey()};
  }

  const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/;
  const ghId = () => { const q = new URLSearchParams(location.search); return q.get('token') || q.get('gh_jid') || (portal === 'Greenhouse' && location.pathname.match(/\/jobs\/(\d+)/)?.[1]) || ''; };
  // The same for the ad and the form of one job, wherever they are shown.
  function pageKey() {
    const q = new URLSearchParams(location.search), id = portal === 'Lever' || portal === 'Ashby' ? location.pathname.match(UUID)?.[0] : portal ? '' : q.get('ashby_jid');
    if (id) return (portal || 'Ashby').toLowerCase() + ':' + id;
    if (/^\d+$/.test(ghId())) return 'greenhouse:' + ghId();
    for (const name of [...q.keys()]) if (/^(utm_|gh_|ref|src|source|lever-)/i.test(name)) q.delete(name);
    return (host + location.pathname.replace(/\/$/, '') + (q.size ? '?' + q : '')).slice(0, 300);
  }

  // ---------- the job ad ----------

  function plain(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script, style').forEach(el => el.remove());
    doc.querySelectorAll('li').forEach(el => el.prepend('- '));
    doc.querySelectorAll('br, p, div, li, ul, ol, h1, h2, h3, h4, h5, h6, tr').forEach(el => el.after('\n'));
    return doc.body.textContent.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  // Most job pages carry the whole ad for search engines, as schema.org/JobPosting.
  function posting(doc) {
    for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try { data = JSON.parse(script.textContent); } catch { continue; }
      const job = [data, data?.['@graph']].flat(2).find(x => [x?.['@type']].flat().includes('JobPosting'));
      if (!job?.description) continue;
      const at = [job.jobLocation].flat()[0]?.address, org = job.hiringOrganization;
      // Some sites escape the HTML once more.
      const text = plain(/<\w/.test(job.description) ? job.description : plain(job.description));
      return {text, title: tidy(job.title), company: tidy(typeof org === 'string' ? org : org?.name),
        location: [at?.addressLocality, at?.addressCountry?.name || at?.addressCountry].filter(x => typeof x === 'string' && x).join(', ')};
    }
    return null;
  }
  const AD_WORDS = /\b(experience|requirements?|qualifications?|responsibilit\w+|skills|you will|you['’]ll|we offer|benefits|your (role|profile|tasks)|about (the role|you|us)|erfahrung|aufgaben|anforderungen|kenntnisse|(dein|ihr) profil|wir bieten)\b/gi;

  const BOARDS = /^(join|linkedin|indeed|xing|stepstone|glassdoor|arbeitnow|remotive|google|monster|reed|totaljobs|personio|recruitee|smartrecruiters|teamtailor|workable|workday|myworkdayjobs|bamboohr|softgarden|umantis|successfactors|icims|taleo|apply|work|jobs?|careers?)$/i;

  // {text, title, company, location}, or null if this page has no ad that can be recognised for sure.
  async function ad() {
    const get = url => fetch(url, {signal: AbortSignal.timeout(6000)}).then(res => { if (!res.ok) throw new Error(res.status); return res; });
    let found = null;
    try {
      if (portal === 'Greenhouse') {
        const text = document.querySelector('.job__description')?.innerText.trim() || '', {slug} = about();
        if (text.length > 400) found = {text};
        else if (ghId()) {  // an embedded form has no ad
          const job = await (await get(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(ghId())}`)).json();
          found = {text: plain(plain(job.content)), title: tidy(job.title), company: tidy(job.company_name), location: tidy(job.location?.name)};
        }
      } else if (portal) {  // the ad's own page has it, also when this one only shows the form
        const path = location.pathname.match(new RegExp('^/[^/]+/' + UUID.source))?.[0];
        if (path) found = posting(new DOMParser().parseFromString(await (await get(location.origin + path)).text(), 'text/html'));
      } else {
        const page = document.body.innerText, form = findForm();
        found = posting(document);
        // A site that changes jobs without loading a new page can leave the previous ad behind.
        if (found && !flat(page + document.title).includes(flat(found.title))) found = null;
        if (!found) {
          let text = (document.querySelector('main') || document.body).innerText;
          if (form && form !== document.body) text = text.replace(form.innerText, '');
          if (text.length > 800 && new Set((text.match(AD_WORDS) || []).map(word => word.toLowerCase())).size > 2) found = {text: text.trim()};
        }
        // The site's own name, as the ad writes it. Job boards and portals are not the employer.
        const {slug, company} = about(), name = slug.replace(/[^a-z0-9]/gi, '');
        if (found && !found.company && !company && name.length > 2 && !BOARDS.test(name)) {
          const said = found.text.match(new RegExp(`\\b${name}\\b`, 'gi'))?.filter(word => /^\p{Lu}/u.test(word)) || [];
          if (said.length > 1) found.company = said[0];
        }
      }
    } catch { /* the panel asks for the ad instead */ }
    return found?.text.length >= 200 ? {title: '', company: '', location: '', ...found, text: found.text.slice(0, 20000)} : null;
  }

  // The address of the form when this page only shows the ad.
  function formUrl() {
    const parts = location.pathname.split('/').filter(Boolean), last = parts.at(-1), base = location.origin + '/' + parts.join('/');
    if (portal === 'Lever' && parts.length === 2) return base + '/apply' + location.search;
    if (portal === 'Ashby' && parts.length === 2 && /^[0-9a-f-]{36}$/.test(last)) return base + '/application' + location.search;
    return '';
  }

  function status() {
    const form = findForm();
    return {portal, form: !!form, count: form ? [...form.querySelectorAll(CONTROLS)].filter(usable).length : 0, formUrl: form ? '' : formUrl(), sent: isSent(), ...about()};
  }

  const THANKS = /thank(s| you) for (applying|your (application|interest|submission))|application (has been |was )?(successfully )?(submitted|received|sent)|successfully submitted/i;
  let submitting = false;
  function isSent() {
    if (portal === 'Greenhouse' && /\/confirmation\b/.test(location.pathname)) return true;
    if (portal === 'Lever' && /\/thanks\b/.test(location.pathname)) return true;
    if (document.querySelector('.ashby-application-form-success-container')) return true;
    return submitting && !findForm() && THANKS.test(document.body.innerText);
  }

  const values = () => Object.fromEntries([...fields.keys()].map(id => { const f = live(id); return [id, f ? valueOf(f) : '']; }));

  function show(id) {
    const field = live(id);
    if (!field) return;
    field.box.scrollIntoView({block: 'center', behavior: 'smooth'});
    field.box.animate?.([{boxShadow: '0 0 0 0 #6d5cff88'}, {boxShadow: '0 0 0 14px #6d5cff00'}], {duration: 900});
    if (!['file'].includes(field.type) && field.type !== 'combo') field.el.focus({preventScroll: true});
  }
  function setState(id, state) { const field = live(id); if (field) mark(field, state); }

  function style() {
    if (document.getElementById('jobmaster-style')) return;
    const css = document.createElement('style');
    css.id = 'jobmaster-style';
    css.textContent = `[data-jobmaster]{outline:2px solid transparent!important;outline-offset:5px!important;border-radius:6px;transition:outline-color .3s}
      [data-jobmaster=done]{outline-color:#22a06b66!important}[data-jobmaster=check]{outline-color:#e2a100!important}[data-jobmaster=need]{outline-color:#e5484d!important}`;
    document.documentElement.append(css);
  }

  globalThis.jobmaster = {status, ad, scan, fill, attach, values, show, setState, style};

  // ---------- the button on the page, and noticing that the application went out ----------

  if (!portal || !chrome.runtime?.id) return;
  const tell = message => { try { return chrome.runtime.sendMessage(message)?.catch?.(() => {}); } catch { /* the extension was updated; reload the page */ } };
  let told = false, pill;
  document.addEventListener('click', event => {
    const button = event.target.closest?.('button, input[type=submit], a');
    if (button && /submit|apply|send|absenden|bewerb/i.test(tidy(button.innerText || button.value)) && findForm()) submitting = true;
  }, true);

  function drawPill() {
    const wanted = !isSent() && !document.querySelector('[data-jobmaster]') && (findForm() || formUrl());
    if (!wanted) { pill?.remove(); pill = null; return; }
    if (pill?.isConnected) return;
    pill = document.createElement('div');
    const framed = window !== top;
    pill.style.cssText = `all:initial;position:${framed ? 'absolute;top:12px' : 'fixed;bottom:22px'};right:22px;z-index:2147483646`;
    const shadow = pill.attachShadow({mode: 'closed'});
    shadow.innerHTML = `<style>button{all:unset;box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:10px;padding:9px 18px 9px 10px;border-radius:999px;color:#fff;
      font:650 14.5px/1.2 Inter,system-ui,sans-serif;background:linear-gradient(120deg,#7a5cff,#4b3be0);box-shadow:0 8px 26px #3b2ac059,inset 0 0 0 1px #ffffff2e;transition:transform .15s,box-shadow .15s}
      button:hover{transform:translateY(-2px);box-shadow:0 12px 32px #3b2ac073,inset 0 0 0 1px #ffffff40}button:focus-visible{outline:3px solid #b7aaff;outline-offset:3px}
      img{width:28px;height:28px;border-radius:8px;display:block}@media(prefers-reduced-motion:reduce){button{transition:none}}</style>
      <button type="button"><img alt=""><span>Fill with JobMaster</span></button>`;
    shadow.querySelector('img').src = chrome.runtime.getURL('icons/48.png');
    shadow.querySelector('button').onclick = () => tell({type: 'open'});
    document.body.append(pill);
  }
  function watch() {
    if (!document.body) return;
    drawPill();
    if (!told && isSent()) { told = true; tell({type: 'sent'}); }
  }
  setInterval(watch, 900);
  watch();
})();
