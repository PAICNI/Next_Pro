'use strict';

const nextProToken = location.hash.slice(1);
history.replaceState(null, '', '/');
window.nextPro = {
  async call(action, payload) {
    const response = await fetch('/bridge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + nextProToken },
      body: JSON.stringify({ action, payload })
    });
    return response.json();
  }
};
