const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function element(dataset = {}) {
  return { dataset, innerHTML: '', textContent: '', tabIndex: 0, handlers: {}, attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(event, callback) { this.handlers[event] = callback; },
    querySelectorAll() { return []; }, focus() {} };
}
const ids = Object.fromEntries(['newsCount','newsList','newsFilters','newsEyebrow','newsTitle','newsLead','newsHeading','breadcrumbCurrent','newsUpdated','newsPolicy','currentYear'].map(id => [id, element()]));
const tabs = [element({tab: 'ai'}), element({tab: 'crypto'})];
const tabGroup = element();
const documentHandlers = {};
const windowHandlers = {};
const document = { hidden: false,
  getElementById: id => ids[id],
  querySelectorAll: selector => selector === '[data-tab]' ? tabs : [],
  querySelector: selector => selector === '.an-tabs' ? tabGroup : tabs.find(t => selector.includes(t.dataset.tab)),
  addEventListener: (event, callback) => { documentHandlers[event] = callback; }
};
const feed = title => ({updatedAt: '2026-12-09T05:00:00Z', items: [{id: 'test', date: '2026-12-09', title, summary: 'test', category: 'test', sourceName: 'test', sourceUrl: 'https://example.com/'}]});
const feeds = {'data/ai-news.json': feed('OLD AI TITLE'), 'data/crypto-news.json': feed('CRYPTO TITLE')};
const requests = [];
const context = {document, window: {addEventListener: (event, callback) => { windowHandlers[event] = callback; }},
  location: {search: '', hash: '', pathname: '/ai-news'}, history: {pushState() {}, replaceState() {}},
  URL, URLSearchParams, Intl, Date,
  fetch: async (url, options) => { requests.push({url, options}); return {ok: true, status: 200, json: async () => structuredClone(feeds[url])}; }
};
const settle = async () => { await new Promise(setImmediate); };
require('node:test')('refreshes on return to a news tab or the page and retains articles offline', async () => {
  vm.runInNewContext(fs.readFileSync(__dirname + '/../ai-news.js', 'utf8'), context);
  await settle();
  assert.match(ids.newsList.innerHTML, /OLD AI TITLE/);
  feeds['data/ai-news.json'] = feed('NEW CORRECTED AI TITLE');
  tabs[1].handlers.click(); await settle();
  assert.match(ids.newsList.innerHTML, /CRYPTO TITLE/);
  tabs[0].handlers.click(); await settle();
  assert.match(ids.newsList.innerHTML, /NEW CORRECTED AI TITLE/);
  assert.equal(requests.filter(r => r.url === 'data/ai-news.json').length, 2);
  assert.equal(requests[0].options.cache, 'no-cache');
  document.hidden = true;
  documentHandlers.visibilitychange();
  assert.equal(requests.length, 3);
  feeds['data/ai-news.json'] = feed('RESUMED AI TITLE');
  document.hidden = false;
  documentHandlers.visibilitychange(); await settle();
  assert.match(ids.newsList.innerHTML, /RESUMED AI TITLE/);
  context.fetch = async () => { throw Error('offline'); };
  documentHandlers.visibilitychange(); await settle();
  assert.match(ids.newsList.innerHTML, /RESUMED AI TITLE/);
  assert.match(ids.newsUpdated.textContent, /前回の記事/);
});
