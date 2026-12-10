'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
const styles = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');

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

test('development uses Echo branding and startup failures are recoverable', () => {
  assert.match(main, /app\.setName\('Echo'\)/);
  assert.match(main, /setAppUserModelId\('com\.echo\.agent\.desktop'\)/);
  assert.match(html, /id="boot-retry"/);
  assert.match(html, /id="boot-settings"/);
  assert.match(app, /\$\('boot-retry'\)\.addEventListener\('click'/);
});

test('streaming rendering is throttled and hidden panels render on demand', () => {
  assert.match(app, /stream\.draftTimer = setTimeout/);
  assert.match(app, /32 - elapsed/);
  assert.match(app, /stream\.renderedTraceVersion !== stream\.traceVersion/);
  assert.match(app, /if \(tab === 'docs'\) renderDocs\(\)/);
  assert.match(app, /if \(tab === 'memory'\) renderMemory\(\)/);
  assert.match(app, /if \(tab === 'outbox'\) renderOutbox\(\)/);
});

test('chat navigation cannot invalidate an active stream or another session rewind', () => {
  assert.match(app, /Stop the current reply before switching chats/);
  assert.match(app, /Stop the current reply before deleting this chat/);
  assert.match(app, /Stop the current reply before editing an earlier message/);
  assert.match(app, /const data = await api\('\/api\/chat\/select', \{ session: id \}\);\n    pendingRewind = null;/);
});

test('settings map backend booleans to enabled and disabled select values', () => {
  assert.match(app, /function boolOption\(value, fallback = true\)/);
  assert.match(app, /boolOption\(cfg\.auto_memory\)/);
  assert.match(app, /boolOption\(cfg\.browser_auto_install\)/);
});

test('settings reject invalid numeric values before writing the workspace config', () => {
  assert.match(app, /Number\.isFinite\(value\)/);
  assert.match(app, /Number\.isInteger\(value\)/);
  assert.match(app, /context_summary_chars >= payload\.context_chars/);
  assert.match(app, /Enter a valid http\(s\) model endpoint/);
});

test('visual polish retains keyboard and reduced-motion accessibility', () => {
  assert.match(styles, /radial-gradient\(1100px 700px/);
  assert.match(styles, /button:focus-visible/);
  assert.match(styles, /prefers-reduced-motion: reduce/);
  assert.match(styles, /color-scheme: dark/);
  assert.match(html, /aria-label="Send message"/);
});
