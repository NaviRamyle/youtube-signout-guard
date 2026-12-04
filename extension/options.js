'use strict';

const box = document.getElementById('enabled');
const status = document.getElementById('status');

chrome.storage.sync.get({ enabled: true }, (v) => {
  box.checked = v.enabled !== false;
});

box.addEventListener('change', () => {
  chrome.storage.sync.set({ enabled: box.checked }, () => {
    status.textContent = box.checked ? 'On. Sign out will ask first.' : 'Off. Sign out works without asking.';
  });
});
