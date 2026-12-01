'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');

test('model pickers use native select dropdowns', () => {
  assert.match(html, /<select id="setup-model"/);
  assert.match(html, /<select id="cfg-model"/);
  assert.match(html, /<select id="model-switch"/);
  assert.match(html, /<select id="chat-model"/);
  assert.doesNotMatch(html, /<datalist/);
});

test('chat controls expose new chat, model refresh and thinking stream', () => {
  assert.match(html, /id="new-chat-top"/);
  assert.match(html, /id="models-refresh"/);
  assert.match(app, /case 'reasoning':/);
  assert.match(app, /reasoning: meta\.reasoning/);
});

test('sidebar can be toggled from the top bar and stays in sync on narrow layouts', () => {
  assert.match(html, /id="toggle-sidebar"/);
  assert.match(app, /\$\('toggle-sidebar'\)\.addEventListener\('click', toggleSidebar\)/);
  assert.match(app, /document\.body\.classList\.toggle\('sidebar-off'\)/);
  assert.doesNotMatch(app, /sidebar-hidden/);
  assert.doesNotMatch(html, /sidebar-hidden/);
});

test('new chat sends a POST body so the backend does not treat it as a GET', () => {
  assert.match(app, /api\('\/api\/chat\/new', \{\}\)/);
});

test('delete chat refreshes with the session returned by the backend', () => {
  assert.match(app, /const data = await api\('\/api\/chat\/delete', \{ session: state\.session \}\);/);
  assert.match(app, /await refreshState\(data\.session \|\| ''\);/);
});

test('model warnings survive success banners', () => {
  assert.match(app, /function modelWarning/);
  assert.match(app, /Settings saved\. \$\{warning\}/);
  assert.match(app, /if \(warning\) banner\(warning, 'bad'\);/);
  assert.match(app, /else if \(modelData\) banner\('Refreshed\.'\);/);
});

test('setup probes the selected provider and endpoint', () => {
  assert.match(app, /const SETUP_BASE_URLS/);
  assert.match(app, /bridge\.setupInfo\(\{/);
  assert.match(app, /setup\.endpoint\?\.models\?\.length/);
  assert.match(html, /id="setup-base-url"/);
});
