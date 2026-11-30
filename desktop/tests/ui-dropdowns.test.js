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
