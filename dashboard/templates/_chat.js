  /* ---- a chat about the job on screen; the AI sees the CV and this ad ---- */
  (function () {
    const grid = $('.review-grid'), panel = $('#chat'), log = $('#chat-log'), form = $('#chat-form'), box = $('#chat-text');
    const pick = $('#chat-model'), send = $('#chat-send'), clear = $('#chat-clear'), toggle = $('#chat-job');
    const chats = {};  // {job id: {messages, answering, error}}
    const names = Object.fromEntries([...pick.options].map(o => [o.value, o.textContent]));
    const IDEAS = ['How well do I fit, honestly?', 'Where do I need to catch up first?', 'What will they ask me in the interview?', 'What should I say about my gaps?'];
    let current = ($('.job-row[aria-current=true]') || {dataset: {}}).dataset.id || '';
    try { const saved = localStorage.getItem('chat-model'); if (names[saved]) pick.value = saved; } catch (e) {}
    pick.onchange = () => { try { localStorage.setItem('chat-model', pick.value); } catch (e) {} };

    function node(tag, className, ...kids) {
      const n = document.createElement(tag);
      n.className = className;
      n.append(...kids);
      return n;
    }
    // Paragraphs, lists and **bold**, built from text nodes: an answer can never bring its own HTML.
    function inline(text) {
      return text.split(/\*\*(.+?)\*\*/).map((part, i) => i % 2 ? node('b', '', part) : part.replace(/`([^`]+)`/g, '$1'));
    }
    function prose(text) {
      const out = node('div', 'chat-prose');
      let list = null, para = null;
      for (const raw of text.split('\n')) {
        const line = raw.trim(), item = line.match(/^([-*•]|\d+[.)])\s+(.*)/);
        if (!line) { para = null; continue; }
        if (item) {
          const tag = /\d/.test(item[1]) ? 'ol' : 'ul';
          if (!list || list.localName !== tag) {
            list = node(tag, '');
            if (tag === 'ol') list.start = parseInt(item[1], 10);
            out.append(list);
          }
          list.append(node('li', '', ...inline(item[2])));
          para = null;
          continue;
        }
        list = null;
        const heading = line.match(/^#+\s+(.*)/);
        if (heading) { out.append(node('p', '', node('b', '', heading[1].replaceAll('**', '')))); para = null; continue; }
        if (para) para.append(' ', ...inline(line)); else out.append(para = node('p', '', ...inline(line)));
      }
      return out;
    }

    function draw(follow) {
      const chat = chats[current], atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
      const row = current && $('.job-row[data-id="' + current + '"]');
      $('#chat-about').textContent = row ? $('strong', row).textContent + ' · ' + $('.company', row).textContent : '';
      const busy = !!(chat && chat.answering);
      send.disabled = busy || !chat || !chat.messages;
      clear.hidden = busy || !(chat && chat.messages && chat.messages.length);
      if (!chat || !chat.messages) {
        log.replaceChildren(node('p', 'muted', chat && chat.error || 'Loading…'));
        return;
      }
      const parts = chat.messages.map(m => m.role === 'user' ? node('div', 'chat-me', m.text)
        : node('div', 'chat-ai', prose(m.text), node('small', 'muted', (names[m.model] || m.model) + (m.cost ? ' · $' + m.cost.toFixed(4) : ''))));
      if (busy) parts.push(node('div', 'chat-ai', chat.partial ? prose(chat.partial) : node('div', 'busy', 'Thinking…')));
      if (chat.error) parts.push(node('p', 'chat-error', chat.error));
      if (!parts.length) {
        parts.push(node('p', 'muted', 'Ask anything about this job. The AI knows your CV and ' + (row.dataset.ad === '1' ? 'the full ad.'
          : 'a short summary only, because the job board gave no full ad. Paste the ad here for better answers.')));
        parts.push(node('div', 'chat-ideas', ...IDEAS.map(text => {
          const idea = node('button', '', text);
          idea.type = 'button';
          idea.onclick = () => ask(text);
          return idea;
        })));
      }
      log.replaceChildren(...parts);
      if (follow || atEnd) log.scrollTop = log.scrollHeight;
    }

    async function load(id) {
      if (!id || (chats[id] && !(chats[id].error && !chats[id].messages))) return draw(true);
      chats[id] = {};
      draw();
      try {
        const res = await fetch('/app/applications/chat/' + id, {redirect: 'error'});
        if (!res.ok) throw new Error();
        chats[id].messages = (await res.json()).messages;
      } catch (e) { chats[id].error = 'Could not load this chat. Reload the page.'; }
      if (id === current) draw(true);
    }
    function post(id, path, fields) {
      return fetch('/app/applications/chat/' + id + path, {method: 'POST', redirect: 'error', body: new URLSearchParams({csrf: {{ csrf|tojson }}, ...fields})});
    }

    async function ask(text) {
      const id = current, chat = chats[id];
      text = text.trim();
      if (!text || !chat || !chat.messages || chat.answering) return;
      const question = {role: 'user', text};
      Object.assign(chat, {answering: true, partial: '', error: ''});
      chat.messages.push(question);
      box.value = '';
      size();
      const show = follow => { if (id === current && !panel.hidden) draw(follow); };
      show(true);
      try {
        let res;
        try { res = await post(id, '', {text, model: pick.value}); } catch (e) { throw new Error('No connection, or you were signed out. Reload the page.'); }
        if (!(res.headers.get('content-type') || '').includes('event-stream')) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || 'Something went wrong (' + res.status + '). Reload and try again.');
        }
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let rest = '', done = null, waiting = false;
        for (;;) {
          const chunk = await reader.read().catch(() => ({done: true}));
          if (chunk.done) break;
          const events = (rest + chunk.value).split('\n\n');
          rest = events.pop();
          for (const event of events) {
            if (!event.startsWith('data: ')) continue;
            const data = JSON.parse(event.slice(6));
            if (data.error) throw new Error(data.error);
            if (data.done) done = data.done;
            if (data.text) chat.partial += data.text;
          }
          if (!waiting) { waiting = true; requestAnimationFrame(() => { waiting = false; if (chat.answering) show(); }); }
        }
        if (!done) throw new Error('The connection broke before the answer was finished. Try again.');
        chat.messages.push(done);
      } catch (e) {
        chat.messages.splice(chat.messages.indexOf(question), 1);  // it was not saved, so give it back
        chat.error = e.message;
        if (id === current && !box.value) { box.value = text; size(); }
      }
      chat.answering = false;
      show();
    }

    function size() {
      box.style.height = 'auto';
      box.style.height = Math.min(box.scrollHeight + 2, 180) + 'px';
    }
    function open(on) {
      panel.hidden = !on;
      grid.classList.toggle('chatting', on);
      toggle.setAttribute('aria-expanded', on);
      if (on) { load(current); if (matchMedia('(min-width:761px)').matches) box.focus(); }
      else {
        const row = $('.job-row[aria-current=true]');  // the list was hidden or narrower
        if (row) row.scrollIntoView({block: 'nearest', inline: 'nearest'});
        toggle.focus({preventScroll: true});
      }
    }
    document.addEventListener('job-shown', e => {
      current = e.detail;
      if (panel.hidden) return;
      if (current) load(current); else open(false);
    });
    toggle.onclick = () => open(panel.hidden);
    $('#chat-close').onclick = () => open(false);
    panel.addEventListener('keydown', e => { if (e.key === 'Escape') open(false); });
    box.oninput = size;
    box.onkeydown = e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(box.value); }
    };
    form.onsubmit = e => { e.preventDefault(); ask(box.value); };
    clear.onclick = async () => {
      const id = current;
      if (!confirm('Delete this conversation?')) return;
      try {
        if (!(await post(id, '/clear', {})).ok) throw new Error();
        chats[id] = {messages: []};
      } catch (e) { chats[id].error = 'Could not delete it. Try again.'; }
      if (id === current) draw();
    };
  })();
