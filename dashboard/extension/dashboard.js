// Runs on the user's own JobMaster page only.
(() => {
  if (globalThis.jobmasterLink) return;
  globalThis.jobmasterLink = true;
  document.documentElement.dataset.extension = chrome.runtime.getManifest().version;
  document.dispatchEvent(new CustomEvent('extension-here'));
  const opened = event => {
    const link = event.target.closest?.('#open-ad');
    if (link?.dataset.job && event.button < 2) chrome.runtime.sendMessage({type: 'opening', job: link.dataset.job}).catch(() => {});
  };
  document.addEventListener('pointerdown', opened, true);  // before the new tab exists
  document.addEventListener('click', opened, true);  // for the keyboard
  chrome.runtime.onMessage.addListener(message => {
    if (message.type === 'applied') document.dispatchEvent(new CustomEvent('job-applied', {detail: message.job}));
  });
})();
