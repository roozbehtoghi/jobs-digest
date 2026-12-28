import {base, follow, load, post} from './api.js';

const session = chrome.storage.session;
const read = async key => (await session.get(key))[key];

chrome.runtime.onInstalled.addListener(async ({reason}) => {
  const origin = await base();
  if (origin) await follow(origin).catch(() => {});
  await chrome.storage.local.remove('cv');  // older versions kept a second CV here
  if (reason === 'install') chrome.runtime.openOptionsPage();
});

// Clicking the icon also lets the extension read this one tab, which is how it works on companies' own career pages.
chrome.action.onClicked.addListener(tab => {
  chrome.sidePanel.open({tabId: tab.id});
  session.set({['open:' + tab.id]: Date.now()});
});

// Which JobMaster job a tab belongs to: set when Open ad is pressed, then handed on through LinkedIn, Indeed or Arbeitnow to the form.
chrome.tabs.onCreated.addListener(async tab => {
  if (tab.openerTabId === undefined) return;
  await new Promise(done => setTimeout(done, 150));  // the page's message about the click may still be on its way
  const opening = await read('opening');
  const job = opening && opening.tab === tab.openerTabId && Date.now() - opening.at < 8000 ? opening.job : await read('job:' + tab.openerTabId);
  if (job) await session.set({['job:' + tab.id]: job});
});
chrome.tabs.onRemoved.addListener(id => session.remove(['job:' + id, 'said:' + id, 'go:' + id, 'frame:' + id, 'open:' + id, 'filled:' + id]));

chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || !sender.tab) return;
  const tab = sender.tab.id;
  if (message.type === 'open') {
    chrome.sidePanel.open({tabId: tab});  // must come first: it only works straight after the click
    session.set({['frame:' + tab]: sender.frameId, ['go:' + tab]: Date.now()});
  } else if (message.type === 'opening') {
    session.set({opening: {job: String(message.job), tab, at: Date.now()}});
  } else if (message.type === 'sent') sent(tab);
});

async function sent(tab) {
  const job = await read('filled:' + tab);
  if (!job) return;  // not filled in with this extension, or not a job from JobMaster
  await session.remove('filled:' + tab);
  let ok = false;
  try {
    for (let i = 0; i < 2 && !ok; i++) {
      const row = (await load()).jobs.find(j => j.id === job);
      if (!row) break;
      if (row.folder !== 'applied') await post('inbox', {id: job, previous: row.folder, folder: 'applied'}).catch(e => { if (i) throw e; });
      ok = (await load()).jobs.find(j => j.id === job)?.folder === 'applied';
    }
  } catch { /* the panel says so */ }
  await session.set({['sent:' + tab]: {job, ok}});
  if (!ok) return;
  chrome.action.setBadgeBackgroundColor({color: '#22a06b'});
  chrome.action.setBadgeText({tabId: tab, text: '✓'});
  const origin = await base();
  for (const page of await chrome.tabs.query({url: origin + '/app*'})) chrome.tabs.sendMessage(page.id, {type: 'applied', job}).catch(() => {});
}
