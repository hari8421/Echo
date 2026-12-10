(() => {
  'use strict';

  const bridge = window.echo;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const TITLES = {
    chat: ['Chat', 'Your documents, memory and tools in one local conversation.'],
    docs: ['Documents', 'Plain Markdown files in the workspace you own.'],
    ask: ['Ask docs', 'Grounded answers with real sources from your library.'],
    browser: ['Browser', 'Optional Playwright control for agent actions.'],
    memory: ['Memory', 'Durable facts the agent can recall in future chats.'],
    outbox: ['Outbox', 'Review drafts before posting anything yourself.'],
    settings: ['Settings', 'Model connection, agent behavior and diagnostics.'],
  };

  const MODES = {
    chat: { label: 'Chat', hint: 'General conversation and tool use' },
    plan: { label: 'Plan', hint: 'Read-only investigation and a visible plan' },
    research: { label: 'Research', hint: 'Web research with citations' },
    write: { label: 'Write', hint: 'Polished long-form writing' },
  };

  const SETUP_BASE_URLS = {
    openai: 'http://127.0.0.1:1234/v1',
    ollama: 'http://127.0.0.1:11434',
  };

  const SUGGESTIONS = [
    {
      icon: 'i-plan',
      title: 'Plan something ambitious',
      desc: 'Turn a fuzzy goal into a visible, ordered plan.',
      prompt: 'Help me plan a focused two-week launch. Ask me only what you genuinely need, then produce a concrete plan with owners, risks and first steps.',
    },
    {
      icon: 'i-search',
      title: 'Research with receipts',
      desc: 'Search the web, cite primary sources, flag uncertainty.',
      prompt: 'Research the current state of local-first AI tools. Prefer primary sources, compare the strongest options, and cite every important claim.',
    },
    {
      icon: 'i-edit',
      title: 'Write something polished',
      desc: 'Draft, tighten and format it for the audience.',
      prompt: 'Write a concise product update for this week. Use a confident, specific tone and end with three decisions I need to make.',
    },
    {
      icon: 'i-brain',
      title: 'Make sense of my notes',
      desc: 'Read the library, find themes, propose structure.',
      prompt: 'Look through my documents, find the main themes and contradictions, and propose a cleaner structure. Do not edit anything yet.',
    },
  ];

  const state = {
    config: {},
    docs: [],
    memories: [],
    drafts: [],
    sessions: [],
    messages: [],
    session: '',
    mode: 'chat',
    plan: [],
    counts: {},
    usage: {},
    context: {},
    attachments: [],
  };

  let tab = 'chat';
  let currentDoc = null;
  let askHistory = [];
  let busyAsk = false;
  let appInfo = { home: '~/.echo', platform: 'darwin' };
  let sessionQuery = '';
  let sessionSearchTimer = null;
  let pendingRewind = null;
  let activeStream = null;
  let creatingChat = false;
  let paletteItems = [];
  let paletteIndex = 0;
  let paletteSearchTimer = null;
  let paletteSessions = [];
  let promptResolver = null;
  let renderedChatKey = '';

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const icon = (id) => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#${id}`);
    svg.append(use);
    return svg;
  };
  const clear = (node) => node.replaceChildren();
  const when = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  };
  const clock = (value) => {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };
  const debounce = (fn, wait) => {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  };
  const trimText = (value, limit) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
  };

  function showScreen(name) {
    for (const id of ['boot', 'setup', 'app']) $(id).classList.toggle('hidden', id !== name);
  }

  function banner(text, kind = '') {
    const node = $('banner');
    if (!text) {
      node.classList.add('hidden');
      return;
    }
    node.textContent = text;
    node.classList.toggle('bad', kind === 'bad');
    node.classList.remove('hidden');
    clearTimeout(banner.timer);
    banner.timer = setTimeout(() => node.classList.add('hidden'), 7000);
  }

  async function api(apiPath, body) {
    const response = await bridge.api(apiPath, body);
    if (!response.ok) {
      throw new Error(response.data?.error || `Request failed (${response.status})`);
    }
    return response.data;
  }

  async function attempt(fn, fallback = 'Request failed') {
    try {
      return await fn();
    } catch (error) {
      banner(`${fallback}: ${error.message}`, 'bad');
      return null;
    }
  }

  // -- Markdown ------------------------------------------------------------

  const KEYWORDS = {
    js: new Set('as async await break case catch class const continue debugger default delete do else export extends finally for from function get if implements import in instanceof interface let new of package private protected public return set static super switch this throw try typeof var void while with yield true false null undefined'.split(' ')),
    ts: new Set('as async await break case catch class const continue declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface keyof let namespace never new null number object of package private protected public readonly return set static string super switch symbol this throw try type typeof undefined unique unknown var void while yield true false'.split(' ')),
    python: new Set('and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield True False None self'.split(' ')),
    bash: new Set('case do done elif else esac fi for function if in select then time until while export local return echo cd ls cat grep sed awk'.split(' ')),
    json: new Set('true false null'.split(' ')),
    html: new Set('html head body div span script style link meta title main section article header footer nav button input form label a img svg path'.split(' ')),
    css: new Set('color background border margin padding display position flex grid width height font transition transform animation gap align justify overflow opacity'.split(' ')),
  };

  const LANG_ALIASES = {
    javascript: 'js', jsx: 'js', mjs: 'js', cjs: 'js',
    typescript: 'ts', tsx: 'ts',
    py: 'python', python3: 'python',
    sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
    yml: 'yaml', md: 'markdown',
  };

  const HASH_COMMENT = new Set(['python', 'bash', 'yaml', 'toml', 'ruby', 'r', 'perl']);
  const HTML_COMMENT = new Set(['html', 'xml', 'svg']);

  function languageKey(lang) {
    const key = String(lang || '').toLowerCase().trim();
    return LANG_ALIASES[key] || key;
  }

  function highlightCode(code, lang) {
    const key = languageKey(lang);
    const keywords = KEYWORDS[key] || KEYWORDS.js;
    let comment = '\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/';
    if (HASH_COMMENT.has(key)) comment = '#[^\\n]*';
    if (HTML_COMMENT.has(key)) comment = '<!--[\\s\\S]*?-->';
    const pattern = new RegExp(
      `(${comment})|("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`)|\\b(\\d+(?:\\.\\d+)?)\\b|([A-Za-z_$][\\w$]*)`,
      'g'
    );
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const match of code.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (index > last) frag.append(document.createTextNode(code.slice(last, index)));
      const text = match[0];
      let cls = '';
      if (match[1]) cls = 'tok-comment';
      else if (match[2]) {
        const after = code.slice(index + text.length);
        cls = key === 'json' && /^\s*:/.test(after) ? 'tok-key' : 'tok-string';
      } else if (match[3]) cls = 'tok-number';
      else if (match[4]) {
        const word = match[4];
        if (keywords.has(word)) cls = 'tok-keyword';
        else if (/^\s*\(/.test(code.slice(index + word.length))) cls = 'tok-fn';
        else if (/^[A-Z]/.test(word) && key !== 'json') cls = 'tok-type';
      }
      if (cls) {
        const span = el('span', cls, text);
        frag.append(span);
      } else {
        frag.append(document.createTextNode(text));
      }
      last = index + text.length;
    }
    if (last < code.length) frag.append(document.createTextNode(code.slice(last)));
    return frag;
  }

  function codeBlock(code, lang) {
    const wrap = el('div', 'code-block');
    const head = el('div', 'code-head');
    head.append(el('span', 'code-lang', lang || 'text'));
    const copy = el('button', 'code-copy');
    copy.type = 'button';
    copy.setAttribute('aria-label', `Copy ${lang || 'code'} block`);
    copy.append(icon('i-copy'), document.createTextNode('Copy'));
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code);
        copy.lastChild.textContent = 'Copied';
        setTimeout(() => { copy.lastChild.textContent = 'Copy'; }, 1400);
      } catch (_) {
        banner('Could not copy to the clipboard.', 'bad');
      }
    });
    head.append(copy);
    const pre = el('pre');
    const node = el('code');
    node.append(highlightCode(code, lang));
    pre.append(node);
    wrap.append(head, pre);
    return wrap;
  }

  const INLINE_RE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(\*[^*\n]+\*)|(_[^_\n]+_)|(~~[^~\n]+~~)|(!?\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<]+)/g;

  async function openExternal(url) {
    if (!/^https?:/i.test(url)) return;
    try {
      await bridge.openExternal(url);
    } catch (error) {
      banner(`Could not open the link: ${error.message}`, 'bad');
    }
  }

  function appendInline(parent, text) {
    const value = String(text ?? '');
    let last = 0;
    for (const match of value.matchAll(INLINE_RE)) {
      const index = match.index ?? 0;
      if (index > last) parent.append(document.createTextNode(value.slice(last, index)));
      const token = match[0];
      if (match[1]) {
        parent.append(el('code', '', token.slice(1, -1)));
      } else if (match[2] || match[3]) {
        const strong = el('strong');
        appendInline(strong, token.slice(2, -2));
        parent.append(strong);
      } else if (match[4] || match[5]) {
        const em = el('em');
        appendInline(em, token.slice(1, -1));
        parent.append(em);
      } else if (match[6]) {
        const strike = el('del');
        appendInline(strike, token.slice(2, -2));
        parent.append(strike);
      } else if (match[7]) {
        const link = token.match(/^!?\[([^\]]+)\]\(([^)\s]+)\)$/);
        if (link && /^https?:/i.test(link[2])) {
          const a = el('a', '', '');
          appendInline(a, link[1]);
          a.href = link[2];
          a.title = link[2];
          a.addEventListener('click', (event) => {
            event.preventDefault();
            openExternal(link[2]);
          });
          parent.append(a);
        } else {
          parent.append(document.createTextNode(token));
        }
      } else if (match[8]) {
        const trailing = token.match(/[.,;:!?)]+$/);
        const url = trailing ? token.slice(0, -trailing[0].length) : token;
        if (/^https?:\/\//i.test(url)) {
          const a = el('a', '', url);
          a.href = url;
          a.addEventListener('click', (event) => {
            event.preventDefault();
            openExternal(url);
          });
          parent.append(a);
          if (trailing) parent.append(document.createTextNode(trailing[0]));
        } else {
          parent.append(document.createTextNode(token));
        }
      }
      last = index + token.length;
    }
    if (last < value.length) parent.append(document.createTextNode(value.slice(last)));
  }

  function isTableStart(lines, index) {
    if (index + 1 >= lines.length) return false;
    if (!lines[index].includes('|')) return false;
    const separator = lines[index + 1];
    return /^[\s|:-]+$/.test(separator) && separator.includes('-') && separator.includes('|');
  }

  function tableNode(lines, start) {
    const table = el('table');
    const headerCells = splitRow(lines[start]);
    const thead = el('thead');
    const headRow = el('tr');
    for (const cell of headerCells) {
      const th = el('th');
      appendInline(th, cell);
      headRow.append(th);
    }
    thead.append(headRow);
    table.append(thead);
    const tbody = el('tbody');
    let i = start + 2;
    while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
      const row = el('tr');
      const cells = splitRow(lines[i]);
      for (let c = 0; c < headerCells.length; c += 1) {
        const td = el('td');
        appendInline(td, cells[c] || '');
        row.append(td);
      }
      tbody.append(row);
      i += 1;
    }
    table.append(tbody);
    return { node: table, next: i };
  }

  function splitRow(line) {
    let text = line.trim();
    if (text.startsWith('|')) text = text.slice(1);
    if (text.endsWith('|')) text = text.slice(0, -1);
    return text.split('|').map((cell) => cell.trim());
  }

  function listNode(lines, start) {
    const ordered = /^\s*\d+\.\s+/.test(lines[start]);
    const root = el(ordered ? 'ol' : 'ul');
    let i = start;
    while (i < lines.length) {
      const match = lines[i].match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
      if (!match) break;
      const indent = match[1].length;
      const item = el('li');
      appendInline(item, match[3]);
      if (indent >= 2 && root.lastElementChild) {
        let sub = root.lastElementChild.querySelector(':scope > ul, :scope > ol');
        if (!sub) {
          sub = el(/^\s*\d+\./.test(match[2]) ? 'ol' : 'ul');
          root.lastElementChild.append(sub);
        }
        sub.append(item);
      } else {
        root.append(item);
      }
      i += 1;
    }
    return { node: root, next: i };
  }

  function isBlockStart(lines, index) {
    const line = lines[index];
    if (!line.trim()) return true;
    if (/^\s*```/.test(line)) return true;
    if (/^\s{0,3}#{1,4}\s+/.test(line)) return true;
    if (/^\s{0,3}>\s?/.test(line)) return true;
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) return true;
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
    return isTableStart(lines, index);
  }

  function renderMarkdown(text) {
    const frag = document.createDocumentFragment();
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }
      const fence = line.match(/^\s*```\s*([\w+#.-]*)\s*$/);
      if (fence) {
        const lang = fence[1] || '';
        const body = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          body.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        frag.append(codeBlock(body.join('\n'), lang));
        continue;
      }
      const heading = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        const node = el(`h${level}`);
        appendInline(node, heading[2]);
        frag.append(node);
        i += 1;
        continue;
      }
      if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        frag.append(el('hr'));
        i += 1;
        continue;
      }
      if (/^\s{0,3}>\s?/.test(line)) {
        const quote = el('blockquote');
        const body = [];
        while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
          body.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
          i += 1;
        }
        quote.append(renderMarkdown(body.join('\n')));
        frag.append(quote);
        continue;
      }
      if (isTableStart(lines, i)) {
        const table = tableNode(lines, i);
        frag.append(table.node);
        i = table.next;
        continue;
      }
      if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
        const list = listNode(lines, i);
        frag.append(list.node);
        i = list.next;
        continue;
      }
      const body = [line];
      i += 1;
      while (i < lines.length && !isBlockStart(lines, i)) {
        body.push(lines[i]);
        i += 1;
      }
      const paragraph = el('p');
      appendInline(paragraph, body.join(' '));
      frag.append(paragraph);
    }
    return frag;
  }

  // -- Messages ------------------------------------------------------------

  function reasoningBlock(text, live = false) {
    const details = el('details', `thinking-block${live ? ' live' : ''}`);
    details.open = live;
    details.append(el('summary', '', `${live ? 'Thinking' : 'Reasoning'} · ${String(text || '').length.toLocaleString()} chars${live ? ' · streaming' : ''}`));
    details.append(el('div', '', text || ''));
    return details;
  }

  function toolCard(entry) {
    const status = entry.status || 'running';
    const card = el('details', `tool-card ${status}`);
    const summary = el('summary');
    summary.append(el('span', 'tool-status'), el('span', 'tool-name', entry.name || 'tool'));
    const args = entry.arguments && typeof entry.arguments === 'object' ? entry.arguments : {};
    const first = Object.entries(args)[0];
    if (first) {
      summary.append(el('span', 'tool-arg', `${first[0]}: ${trimText(first[1], 90)}`));
    }
    if (entry.duration_ms !== undefined && entry.duration_ms !== null) {
      summary.append(el('span', 'tool-time', `${entry.duration_ms} ms`));
    } else if (status === 'running') {
      summary.append(el('span', 'tool-time', 'running'));
    }
    card.append(summary);
    const body = el('div', 'tool-body');
    body.append(el('span', 'tool-label', 'Arguments'));
    body.append(el('pre', '', JSON.stringify(args, null, 2)));
    if (entry.preview) {
      body.append(el('span', 'tool-label', 'Result'));
      body.append(el('pre', '', entry.preview));
    }
    card.append(body);
    if (status === 'error') card.open = true;
    return card;
  }

  function traceNode(trace) {
    const box = el('div', 'trace');
    for (const entry of trace || []) box.append(toolCard(entry));
    return box;
  }

  function messageNode(role, content, extras = {}) {
    const wrap = el('article', `msg ${role} ${extras.error ? 'error' : ''} ${extras.streaming ? 'streaming' : ''} ${extras.thinking ? 'thinking' : ''}`);
    const head = el('div', 'msg-head');
    head.append(el('span', 'avatar', role === 'user' ? 'You' : 'E'));
    head.append(el('span', 'who', extras.label || (role === 'user' ? 'You' : 'Echo')));
    if (extras.stamp) head.append(el('span', 'stamp', clock(extras.stamp)));

    const actions = el('div', 'msg-actions');
    const copy = el('button', '', '');
    copy.type = 'button';
    copy.title = 'Copy message';
    copy.setAttribute('aria-label', 'Copy message');
    copy.append(icon('i-copy'));
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(content || '');
        banner('Copied to the clipboard.');
      } catch (_) {
        banner('Could not copy to the clipboard.', 'bad');
      }
    });
    actions.append(copy);

    if (role === 'user' && extras.id) {
      const edit = el('button', '', '');
      edit.type = 'button';
      edit.title = 'Edit and resend from here';
      edit.setAttribute('aria-label', 'Edit and resend from here');
      edit.append(icon('i-edit'));
      edit.addEventListener('click', () => startEdit(extras.id, content || ''));
      actions.append(edit);
    }

    if (role === 'assistant' && extras.isLast && !extras.streaming) {
      const retry = el('button', '', '');
      retry.type = 'button';
      retry.title = 'Regenerate this reply';
      retry.setAttribute('aria-label', 'Regenerate this reply');
      retry.append(icon('i-retry'));
      retry.addEventListener('click', () => attempt(retryChat, 'Cannot regenerate'));
      actions.append(retry);
    }

    head.append(actions);
    wrap.append(head);

    const bubble = el('div', 'bubble markdown');
    if (extras.reasoning) bubble.append(reasoningBlock(extras.reasoning));
    bubble.append(renderMarkdown(content || ''));
    wrap.append(bubble);

    const traceBox = traceNode(extras.trace || []);
    if (!extras.trace || !extras.trace.length) traceBox.classList.add('hidden');
    wrap.append(traceBox);

    if (extras.sources?.length) {
      const sources = el('div', 'sources');
      for (const source of extras.sources) {
        sources.append(el('span', 'source', source.title || source.id || 'source'));
      }
      wrap.append(sources);
    }

    const footer = el('div', 'msg-footer');
    if (extras.status === 'stopped') footer.append(el('span', 'meta-chip', 'stopped'));
    if (extras.trace?.length) {
      const errors = extras.trace.filter((item) => item.status === 'error').length;
      footer.append(el('span', 'meta-chip', `${extras.trace.length} tool${extras.trace.length === 1 ? '' : 's'}${errors ? ` · ${errors} error${errors === 1 ? '' : 's'}` : ''}`));
    }
    if (extras.usage?.total_tokens) {
      footer.append(el('span', 'meta-chip', `${Number(extras.usage.total_tokens).toLocaleString()} tokens`));
    }
    if (extras.extraMeta) footer.append(el('span', 'meta-chip', extras.extraMeta));
    if (footer.childElementCount) wrap.append(footer);

    wrap._bubble = bubble;
    wrap._traceBox = traceBox;
    wrap._footer = footer;
    return wrap;
  }

  function scrollToEnd(node, force = false) {
    if (!node) return;
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 180;
    if (force || nearBottom) {
      requestAnimationFrame(() => { node.scrollTop = node.scrollHeight; });
    }
  }

  function emptyState() {
    const box = el('div', 'empty-state');
    const mark = el('div', 'empty-mark');
    mark.append(icon('i-echo'));
    box.append(mark);
    box.append(el('h2', '', 'What should we make?'));
    box.append(el('p', '', 'Echo runs entirely on this machine. Ask for work that needs tools, documents, memory or the web — it will show every step.'));
    const grid = el('div', 'suggestions');
    for (const suggestion of SUGGESTIONS) {
      const button = el('button', 'suggestion');
      button.type = 'button';
      const iconBox = el('span', 's-icon');
      iconBox.append(icon(suggestion.icon));
      const text = el('span');
      text.append(el('span', 's-title', suggestion.title));
      text.append(el('span', 's-desc', suggestion.desc));
      button.append(iconBox, text);
      button.addEventListener('click', () => {
        $('chat-input').value = suggestion.prompt;
        resizeInput();
        $('chat-input').focus();
        banner('Prompt loaded. Add context or send it as-is.');
      });
      grid.append(button);
    }
    box.append(grid);
    return box;
  }

  function renderChat() {
    // State refreshes also update documents, memory and settings. Avoid
    // reparsing Markdown and rebuilding every message when the chat is unchanged.
    const key = JSON.stringify([state.session, state.messages]);
    if (key === renderedChatKey) {
      updateChatHeader();
      return;
    }
    renderedChatKey = key;
    const box = $('chat-messages');
    clear(box);
    if (!state.messages.length) {
      box.append(emptyState());
      updateContext({ percent: 0 });
      updateUsage({});
      updateChatHeader();
      return;
    }
    state.messages.forEach((message, index) => {
      const meta = message.meta && typeof message.meta === 'object' ? message.meta : {};
      const lastAssistant = index === state.messages.length - 1 && message.role === 'assistant';
      box.append(messageNode(message.role, message.content, {
        id: message.id,
        stamp: message.created_at,
        trace: meta.trace || [],
        usage: meta.usage || {},
        status: meta.status || '',
        reasoning: meta.reasoning || '',
        isLast: lastAssistant,
      }));
    });
    const last = [...state.messages].reverse().find((message) => message.role === 'assistant');
    if (last?.meta?.context) updateContext(last.meta.context);
    if (last?.meta?.usage) updateUsage(last.meta.usage);
    scrollToEnd(box, true);
    updateChatHeader();
  }

  function renderAsk() {
    const box = $('ask-messages');
    clear(box);
    if (!askHistory.length) {
      box.append(el('div', 'empty', 'Ask a question about your documents. Echo cites the excerpts it used.'));
      return;
    }
    for (const item of askHistory) {
      box.append(messageNode(item.role, item.content, { sources: item.sources, error: item.error }));
    }
    scrollToEnd(box);
  }

  // -- Sessions and navigation --------------------------------------------

  function renderSessions() {
    const box = $('sessions');
    clear(box);
    if (!state.sessions.length) {
      box.append(el('div', 'empty', sessionQuery ? 'No chats match that search.' : 'No sessions yet.'));
      return;
    }
    for (const session of state.sessions) {
      const button = el('button', `session ${session.id === state.session ? 'active' : ''}`);
      button.append(el('span', 't', session.title || 'Untitled chat'));
      button.append(el('span', 'm', when(session.updated_at || session.created_at)));
      if (session.mode && session.mode !== 'chat') {
        button.append(el('span', `mode-dot ${session.mode}`));
      }
      button.title = session.title || 'Untitled chat';
      button.addEventListener('click', () => attempt(() => selectSession(session.id), 'Cannot open session'));
      box.append(button);
    }
  }

  function renderCounters() {
    $('count-chat').textContent = state.counts.sessions ?? state.sessions.length;
    $('count-docs').textContent = state.counts.docs ?? state.docs.length;
    $('count-memory').textContent = state.counts.memories ?? state.memories.length;
    $('count-outbox').textContent = state.counts.drafts ?? state.drafts.length;
  }

  function renderDocs() {
    const list = $('doc-list');
    clear(list);
    if (!state.docs.length) {
      list.append(el('div', 'empty', 'No documents yet. Create your first one.'));
      return;
    }
    for (const doc of state.docs) {
      const button = el('button', `list-item ${currentDoc?.id === doc.id ? 'active' : ''}`);
      button.append(el('span', 't', doc.title || doc.id));
      button.append(el('span', 's', `${doc.tags?.length ? doc.tags.join(', ') + ' · ' : ''}${doc.words ?? 0} words`));
      button.addEventListener('click', () => attempt(() => selectDoc(doc.id), 'Cannot open document'));
      list.append(button);
    }
  }

  function fillDoc(doc) {
    currentDoc = doc || null;
    $('doc-title').value = doc?.title || '';
    $('doc-tags').value = doc?.tags?.join(', ') || '';
    $('doc-body').value = doc?.body || '';
    $('doc-status').textContent = doc ? `${doc.words} words · ${when(doc.updated_at)}` : 'New document';
    renderDocs();
  }

  function renderMemory() {
    const box = $('mem-list');
    clear(box);
    if (!state.memories.length) {
      box.append(el('div', 'empty', 'No memories stored yet.'));
      return;
    }
    for (const item of state.memories) {
      const card = el('div', 'memory-card');
      const left = el('div');
      const text = el('div', 'text');
      text.append(el('span', 'kind', item.kind));
      text.append(document.createTextNode(item.text));
      left.append(text);
      left.append(el('div', 'meta', `${item.tags?.length ? item.tags.join(', ') + ' · ' : ''}${when(item.created_at)}`));
      card.append(left);
      const forget = el('button', 'btn ghost sm danger', 'Forget');
      forget.addEventListener('click', () => attempt(async () => {
        await api('/api/memory/forget', { id: item.id });
        await refreshState(state.session);
        banner('Memory removed.');
      }, 'Cannot forget memory'));
      card.append(forget);
      box.append(card);
    }
  }

  function renderOutbox() {
    const box = $('outbox-list');
    clear(box);
    if (!state.drafts.length) {
      box.append(el('div', 'empty', 'The outbox is empty. Ask Echo to draft a social post.'));
      return;
    }
    for (const draft of state.drafts) {
      const card = el('div', 'card');
      const head = el('div', 'detail-head');
      head.append(el('h2', '', draft.platform || draft.name || 'Draft'));
      head.append(el('span', 'muted', `${draft.status || 'draft'} · ${draft.name || ''}`));
      card.append(head);
      if (draft.title) card.append(el('p', 'muted', draft.title));
      const output = el('pre', 'output', '');
      output.classList.add('hidden');
      const show = el('button', 'btn ghost sm', 'Show draft');
      show.addEventListener('click', () => attempt(async () => {
        const data = await api('/api/outbox/show', { name: draft.name });
        output.textContent = data.draft?.body || JSON.stringify(data.draft, null, 2);
        output.classList.remove('hidden');
      }, 'Cannot read draft'));
      const approve = el('button', 'btn sm', 'Approve');
      approve.addEventListener('click', () => attempt(async () => {
        await api('/api/outbox/approve', { name: draft.name });
        await refreshState(state.session);
        banner('Draft approved. Nothing was published.');
      }, 'Cannot approve draft'));
      const row = el('div', 'row');
      row.append(show, approve);
      card.append(row, output);
      box.append(card);
    }
  }

  function boolOption(value, fallback = true) {
    if (value === undefined || value === null || value === '') return fallback ? '1' : '0';
    return value === true || value === 1 || value === '1' || value === 'true' ? '1' : '0';
  }

  function renderSettings() {
    const cfg = state.config || {};
    $('cfg-provider').value = cfg.provider || 'openai';
    setSelectValue('cfg-model', cfg.model || '');
    $('cfg-base-url').value = cfg.base_url || '';
    $('cfg-embed').value = cfg.embed_model || '';
    $('cfg-temperature').value = cfg.temperature ?? 0.3;
    $('cfg-max-steps').value = cfg.max_tool_steps ?? 12;
    $('cfg-retries').value = cfg.llm_retries ?? 2;
    $('cfg-retry-delay').value = cfg.llm_retry_delay ?? 1;
    $('cfg-context').value = cfg.context_chars ?? 14000;
    $('cfg-context-summary').value = cfg.context_summary_chars ?? 1800;
    $('cfg-auto-memory').value = boolOption(cfg.auto_memory);
    $('cfg-browser-auto').value = boolOption(cfg.browser_auto_install);
    $('cfg-system-prompt').value = cfg.system_prompt || '';
    $('cfg-home').textContent = cfg.home || appInfo.home;
    $('settings-home').textContent = `${cfg.home || appInfo.home}/.env`;
    for (const id of ['model-switch', 'chat-model']) {
      setSelectValue(id, cfg.model || '');
      $(id).title = cfg.model ? `Switch model · ${cfg.model}` : 'Choose a model';
    }
    $('workspace-path').textContent = cfg.home || appInfo.home;
  }

  function renderAll() {
    renderCounters();
    renderSessions();
    renderChat();
    // Hidden panels do not need fresh DOM. setTab renders them on demand.
    if (tab === 'docs') renderDocs();
    if (tab === 'memory') renderMemory();
    if (tab === 'outbox') renderOutbox();
    updateModeUI();
    renderPlan();
    if (tab === 'settings') renderSettings();
    if (tab === 'browser') attempt(renderBrowserStatus, 'Browser status unavailable');
  }

  async function refreshState(session = '') {
    const query = session ? `?session=${encodeURIComponent(session)}` : '';
    const data = await api(`/api/state${query}`);
    Object.assign(state, data);
    renderAll();
    if (sessionQuery) refreshSessionSearch();
  }

  async function refreshSessionSearch() {
    const query = sessionQuery;
    const data = await api(`/api/sessions?q=${encodeURIComponent(query)}`);
    if (query !== sessionQuery) return;
    state.sessions = data.sessions || [];
    renderSessions();
  }

  function updateChatHeader() {
    if (tab !== 'chat') return;
    if (!state.messages.length) {
      $('view-title').textContent = 'Chat';
      $('view-subtitle').textContent = TITLES.chat[1];
      return;
    }
    const current = state.sessions.find((session) => session.id === state.session);
    $('view-title').textContent = current?.title || 'Chat';
    const mode = MODES[state.mode] || MODES.chat;
    $('view-subtitle').textContent = `${mode.label} mode · ${state.messages.length} message${state.messages.length === 1 ? '' : 's'} · every tool step is visible`;
    document.title = `Echo — ${current?.title || 'Chat'}`;
  }

  function setTab(name) {
    if (!TITLES[name]) return;
    tab = name;
    for (const button of document.querySelectorAll('#nav button')) {
      button.classList.toggle('active', button.dataset.tab === name);
    }
    for (const panel of document.querySelectorAll('.panel')) {
      panel.classList.toggle('active', panel.id === `panel-${name}`);
    }
    for (const id of ['rename-chat', 'delete-chat', 'context-meter']) {
      $(id).classList.toggle('hidden', name !== 'chat');
    }
    $('view-title').textContent = TITLES[name][0];
    $('view-subtitle').textContent = TITLES[name][1];
    document.title = `Echo — ${TITLES[name][0]}`;
    if (name === 'chat') updateChatHeader();
    if (name === 'settings') {
      attempt(async () => {
        await loadConfig();
        renderSettings();
        await loadModels();
        await renderHealth();
        await renderLog();
      }, 'Cannot load settings');
    }
    if (name === 'browser') attempt(renderBrowserStatus, 'Browser status unavailable');
    if (name === 'docs') renderDocs();
    if (name === 'memory') renderMemory();
    if (name === 'outbox') renderOutbox();
  }

  async function selectSession(id) {
    if (activeStream) {
      banner('Stop the current reply before switching chats.');
      return;
    }
    const data = await api('/api/chat/select', { session: id });
    pendingRewind = null;
    renderEditBanner();
    await refreshState(data.session);
    setTab('chat');
    state.attachments = [];
    renderAttachments();
  }

  async function newChat() {
    if (creatingChat || activeStream) return;
    if (!state.messages.length && !state.attachments.length) {
      setTab('chat');
      $('chat-input').focus();
      return;
    }
    creatingChat = true;
    $('new-chat').disabled = true;
    $('new-chat-top').disabled = true;
    $('chat-send').disabled = true;
    try {
      const data = await api('/api/chat/new', {});
      state.session = data.session;
      state.messages = [];
      state.plan = [];
      state.usage = {};
      state.context = {};
      state.attachments = [];
      pendingRewind = null;
      renderAttachments();
      renderEditBanner();
      setTab('chat');
      renderChat();
      await refreshState(data.session);
    } finally {
      creatingChat = false;
      $('new-chat').disabled = false;
      $('new-chat-top').disabled = false;
      $('chat-send').disabled = Boolean(activeStream);
      $('chat-input').focus();
    }
  }

  async function deleteChat() {
    if (!state.session) return;
    if (activeStream) {
      banner('Stop the current reply before deleting this chat.');
      return;
    }
    if (!window.confirm('Delete this chat? Your documents are not affected.')) return;
    const data = await api('/api/chat/delete', { session: state.session });
    pendingRewind = null;
    renderEditBanner();
    await refreshState(data.session || '');
    banner('Chat deleted. Your documents are unchanged.');
  }

  async function renameChat() {
    if (!state.session) return;
    if (activeStream) {
      banner('Stop the current reply before renaming this chat.');
      return;
    }
    const current = state.sessions.find((session) => session.id === state.session);
    const title = await showPrompt({
      title: 'Rename chat',
      label: 'Chat title',
      value: current?.title || 'New chat',
      placeholder: 'A short, useful title',
    });
    if (!title) return;
    await api('/api/chat/rename', { session: state.session, title });
    await refreshState(state.session);
    banner('Chat renamed.');
  }

  // -- Attachments ---------------------------------------------------------

  const TEXT_EXTENSIONS = new Set([
    'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'yml', 'yaml', 'toml', 'ini', 'cfg',
    'py', 'js', 'ts', 'jsx', 'tsx', 'css', 'html', 'xml', 'sh', 'bash', 'zsh', 'sql', 'rs', 'go',
    'java', 'c', 'h', 'cpp', 'hpp', 'rb', 'php', 'swift', 'kt', 'lua', 'r', 'env', 'gitignore',
  ]);

  function renderAttachments() {
    const box = $('attachment-chips');
    clear(box);
    box.classList.toggle('hidden', state.attachments.length === 0);
    state.attachments.forEach((file, index) => {
      const chip = el('span', 'chip', file.name);
      chip.title = file.name;
      const remove = el('button', 'chip-x', '×');
      remove.type = 'button';
      remove.title = 'Remove ' + file.name;
      remove.addEventListener('click', () => {
        state.attachments.splice(index, 1);
        renderAttachments();
      });
      chip.append(remove);
      box.append(chip);
    });
  }

  async function pickAttachments() {
    const files = await bridge.pickFiles();
    const errors = [];
    for (const file of files) {
      if (file.error) {
        errors.push(`${file.name}: ${file.error}`);
      } else if (state.attachments.length >= 12) {
        errors.push('Maximum 12 attachments per question.');
        break;
      } else {
        state.attachments.push({ name: file.name, content: file.content });
      }
    }
    renderAttachments();
    if (errors.length) banner(errors.join(' · '), 'bad');
    else if (files.length) banner(`Attached ${files.length} file${files.length === 1 ? '' : 's'}.`);
    $('chat-input').focus();
  }

  async function addDroppedFiles(fileList) {
    const files = Array.from(fileList || []);
    const errors = [];
    for (const file of files) {
      const extension = (file.name.split('.').pop() || '').toLowerCase();
      if (!TEXT_EXTENSIONS.has(extension) && !(file.type || '').startsWith('text/')) {
        errors.push(`${file.name}: only text files can be attached`);
        continue;
      }
      if (file.size > 2 * 1024 * 1024) {
        errors.push(`${file.name}: larger than 2 MB`);
        continue;
      }
      if (state.attachments.length >= 12) {
        errors.push('Maximum 12 attachments per question.');
        break;
      }
      try {
        state.attachments.push({ name: file.name, content: await file.text() });
      } catch (_) {
        errors.push(`${file.name}: could not read`);
      }
    }
    renderAttachments();
    if (errors.length) banner(errors.join(' · '), 'bad');
    else if (files.length) banner(`Attached ${files.length} file${files.length === 1 ? '' : 's'}.`);
  }

  // -- Plan, context and modes --------------------------------------------

  function renderPlan() {
    const strip = $('plan-strip');
    const stepsBox = $('plan-steps');
    const plan = Array.isArray(state.plan) ? state.plan : [];
    if (!plan.length) {
      strip.classList.add('hidden');
      return;
    }
    strip.classList.remove('hidden');
    const done = plan.filter((step) => step.status === 'done').length;
    $('plan-progress').textContent = `${done}/${plan.length}`;
    clear(stepsBox);
    for (const step of plan) {
      const status = ['pending', 'in_progress', 'done'].includes(step.status) ? step.status : 'pending';
      const row = el('div', `plan-step ${status}`);
      const marker = el('span', 'marker');
      if (status === 'done') marker.append(icon('i-check'));
      row.append(marker, el('span', 'label', step.title || ''));
      stepsBox.append(row);
    }
  }

  function updateModeUI() {
    const mode = MODES[state.mode] ? state.mode : 'chat';
    for (const button of document.querySelectorAll('#mode-row .mode')) {
      button.classList.toggle('active', button.dataset.mode === mode);
      button.disabled = Boolean(activeStream);
    }
  }

  async function setMode(mode) {
    if (!MODES[mode] || activeStream) return;
    state.mode = mode;
    updateModeUI();
    updateChatHeader();
    try {
      await api('/api/chat/mode', { session: state.session, mode });
    } catch (error) {
      banner(`Cannot switch mode: ${error.message}`, 'bad');
    }
  }

  function updateContext(context) {
    const percent = Math.max(0, Math.min(100, Number(context?.percent || 0)));
    const fill = $('context-fill');
    fill.style.width = `${percent}%`;
    fill.classList.toggle('warn', percent >= 70 && percent < 90);
    fill.classList.toggle('bad', percent >= 90);
    $('context-label').textContent = context?.compacted ? `context ${percent}% · compacted` : `context ${percent}%`;
  }

  function updateUsage(usage, context) {
    if (usage && typeof usage === 'object') state.usage = usage;
    const total = Number(state.usage?.total_tokens || 0);
    const prompt = Number(state.usage?.prompt_tokens || 0);
    const completion = Number(state.usage?.completion_tokens || 0);
    if (total) {
      $('token-meter').textContent = `${total.toLocaleString()} tokens · ${prompt.toLocaleString()} in / ${completion.toLocaleString()} out`;
    } else {
      $('token-meter').textContent = '';
    }
    if (context) updateContext(context);
  }

  // -- Streaming -----------------------------------------------------------

  function setBusy(busy) {
    $('chat-send').classList.toggle('hidden', busy);
    $('chat-stop').classList.toggle('hidden', !busy);
    $('stream-status').classList.toggle('hidden', !busy);
    $('chat-send').disabled = busy;
    $('new-chat').disabled = busy;
    $('new-chat-top').disabled = busy;
    $('chat-input').setAttribute('aria-busy', busy ? 'true' : 'false');
    updateModeUI();
    if (!busy) setStreamStatus('');
  }

  function setStreamStatus(text) {
    const next = text || 'Working…';
    const node = $('stream-status-text');
    if (node.textContent !== next) node.textContent = next;
  }

  function renderEditBanner() {
    $('edit-banner').classList.toggle('hidden', pendingRewind === null);
  }

  function startEdit(id, content) {
    if (activeStream) {
      banner('Stop the current reply before editing an earlier message.');
      return;
    }
    pendingRewind = id;
    $('chat-input').value = content;
    resizeInput();
    renderEditBanner();
    $('chat-input').focus();
    banner('Edit the message, then send. Everything after it will be replaced.');
  }

  function cancelEdit() {
    pendingRewind = null;
    renderEditBanner();
    $('chat-input').focus();
  }

  function draftNode() {
    const node = messageNode('assistant', '', { streaming: true });
    node.classList.add('streaming');
    return node;
  }

  function updateDraft(stream) {
    if (!stream || stream.finalized) return;
    const bubble = stream.node._bubble;
    bubble.replaceChildren();
    if (stream.reasoning) bubble.append(reasoningBlock(stream.reasoning, !stream.done));
    bubble.append(renderMarkdown(stream.content || ''));
    if (stream.renderedTraceVersion !== stream.traceVersion) {
      const traceBox = stream.node._traceBox;
      clear(traceBox);
      traceBox.classList.toggle('hidden', !stream.trace.length);
      for (const entry of stream.trace) traceBox.append(toolCard(entry));
      stream.renderedTraceVersion = stream.traceVersion;
    }
    stream.lastPaint = performance.now();
    scrollToEnd($('chat-messages'));
  }

  function scheduleDraft(stream) {
    if (stream.raf || stream.draftTimer) return;
    // Token deltas can arrive hundreds of times per second. Cap Markdown and
    // syntax highlighting work at roughly 30 fps instead of once per frame.
    const elapsed = performance.now() - (stream.lastPaint || 0);
    stream.draftTimer = setTimeout(() => {
      stream.draftTimer = null;
      stream.raf = requestAnimationFrame(() => {
        stream.raf = null;
        updateDraft(stream);
      });
    }, Math.max(0, 32 - elapsed));
  }

  function handleStreamEvent(event) {
    const stream = activeStream;
    if (!stream || !event || stream.id !== event.streamId) return;
    switch (event.type) {
      case 'start':
        state.session = event.session || state.session;
        state.mode = MODES[event.mode] ? event.mode : state.mode;
        state.plan = Array.isArray(event.plan) ? event.plan : [];
        renderPlan();
        updateModeUI();
        setStreamStatus('Thinking…');
        break;
      case 'status':
        setStreamStatus(`${event.text || 'Working…'}${event.step ? ` · step ${event.step}` : ''}`);
        if (event.context) updateContext(event.context);
        break;
      case 'token':
        stream.content += event.text || '';
        if (stream.reasoning) setStreamStatus('Writing…');
        scheduleDraft(stream);
        break;
      case 'reasoning':
        stream.reasoning += event.text || '';
        setStreamStatus(`Thinking · ${stream.reasoning.length.toLocaleString()} chars`);
        scheduleDraft(stream);
        break;
      case 'tool_start':
        stream.traceVersion += 1;
        stream.trace.push({
          id: event.id,
          name: event.name,
          arguments: event.arguments,
          status: event.status || 'running',
          duration_ms: event.duration_ms,
          preview: event.preview,
        });
        setStreamStatus(`Running ${event.name || 'tool'}…`);
        scheduleDraft(stream);
        break;
      case 'tool_end': {
        stream.traceVersion += 1;
        const index = stream.trace.findIndex((entry) => entry.id === event.id);
        const next = {
          id: event.id,
          name: event.name,
          arguments: event.arguments,
          status: event.status || 'ok',
          duration_ms: event.duration_ms,
          preview: event.preview,
        };
        if (index >= 0) stream.trace[index] = next;
        else stream.trace.push(next);
        setStreamStatus('Working…');
        scheduleDraft(stream);
        break;
      }
      case 'plan':
        state.plan = Array.isArray(event.plan) ? event.plan : [];
        renderPlan();
        break;
      case 'usage':
        updateUsage(event.usage, event.context);
        break;
      case 'done':
        stream.done = true;
        stream.answer = event.answer || stream.content;
        stream.content = event.answer || stream.content;
        stream.reasoning = event.reasoning || stream.reasoning;
        if (Array.isArray(event.trace)) {
          stream.trace = event.trace;
          stream.traceVersion += 1;
        }
        stream.status = event.status || 'done';
        state.session = event.session || state.session;
        state.plan = Array.isArray(event.plan) ? event.plan : state.plan;
        updateUsage(event.usage, event.context);
        updateDraft(stream);
        finalizeStream(stream);
        break;
      case 'error':
        stream.error = event.message || 'The model request failed.';
        finalizeStream(stream);
        break;
      case 'cancelled':
        stream.cancelled = true;
        break;
      default:
        break;
    }
  }

  async function finalizeStream(stream = activeStream) {
    if (!stream || stream.finalized) return;
    stream.finalized = true;
    if (activeStream === stream) activeStream = null;
    if (stream.raf) cancelAnimationFrame(stream.raf);
    if (stream.draftTimer) clearTimeout(stream.draftTimer);
    if (stream.stopTimer) clearTimeout(stream.stopTimer);
    stream.raf = null;
    stream.draftTimer = null;
    setBusy(false);
    stream.node.classList.remove('streaming');
    if (stream.cancelled) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    try {
      await refreshState(state.session);
    } catch (error) {
      banner(`Could not refresh the chat: ${error.message}`, 'bad');
    }
    if (stream.error) {
      const box = $('chat-messages');
      box.append(messageNode('assistant', stream.error, { error: true, label: 'Error' }));
      scrollToEnd(box, true);
    }
    if (stream.done && !document.hasFocus()) {
      bridge.notify({
        title: stream.status === 'stopped' ? 'Echo stopped' : 'Echo finished',
        body: trimText(stream.answer || 'Your reply is ready.', 140),
      });
    }
    bridge.badge('');
    $('chat-input').focus();
  }

  async function sendChat(options = {}) {
    if (activeStream || creatingChat) return;
    const retry = Boolean(options.retry);
    const text = $('chat-input').value.trim();
    const attachments = retry ? [] : state.attachments.slice();
    if (!retry && !text && !attachments.length) return;
    const question = text || 'Please review the attached files and tell me what matters.';
    const names = attachments.map((file) => file.name);
    const label = names.length ? `${question}\n\n[Attached: ${names.join(', ')}]` : question;
    const rewind = pendingRewind;

    if (retry) {
      while (state.messages.length && state.messages[state.messages.length - 1].role === 'assistant') {
        state.messages.pop();
      }
    } else {
      if (rewind !== null) {
        state.messages = state.messages.filter((message) => Number(message.id) < Number(rewind));
      }
      state.messages.push({ role: 'user', content: label, id: null, meta: {} });
    }

    $('chat-input').value = '';
    resizeInput();
    state.attachments = [];
    renderAttachments();
    pendingRewind = null;
    renderEditBanner();
    renderChat();

    const streamId = `stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const node = draftNode();
    $('chat-messages').append(node);
    scrollToEnd($('chat-messages'), true);
    const stream = {
      id: streamId,
      content: '',
      reasoning: '',
      trace: [],
      traceVersion: 0,
      renderedTraceVersion: -1,
      node,
      done: false,
      finalized: false,
      raf: null,
      draftTimer: null,
      lastPaint: 0,
    };
    activeStream = stream;
    setBusy(true);
    setStreamStatus('Thinking…');
    bridge.badge('•');

    const payload = { session: state.session, mode: state.mode, stream_id: streamId };
    if (retry) payload.retry = true;
    else {
      payload.message = question;
      if (attachments.length) payload.attachments = attachments;
      if (rewind !== null) payload.rewind = rewind;
    }

    const off = bridge.onStream((message) => {
      if (!message || message.id !== streamId) return;
      handleStreamEvent({ ...message.payload, streamId });
    });

    try {
      await bridge.stream(streamId, '/api/chat/stream', payload);
    } catch (error) {
      if (!stream.finalized) {
        stream.error = error.message || String(error);
      }
    } finally {
      off();
      await finalizeStream(stream);
    }
  }

  async function retryChat() {
    if (activeStream) return;
    await sendChat({ retry: true });
  }

  function stopStream() {
    const stream = activeStream;
    if (!stream || stream.stopping) return;
    stream.stopping = true;
    stream.cancelled = true;
    setStreamStatus('Stopping…');
    api('/api/chat/stop', { stream: stream.id }).catch(() => {});
    stream.stopTimer = setTimeout(() => {
      if (activeStream === stream) bridge.cancelStream(stream.id);
    }, 1200);
  }

  async function sendAsk() {
    if (busyAsk) return;
    const question = $('ask-input').value.trim();
    if (!question) return;
    busyAsk = true;
    $('ask-send').disabled = true;
    $('ask-input').value = '';
    askHistory.push({ role: 'user', content: question });
    renderAsk();
    try {
      const data = await api('/api/ask', { question });
      askHistory.push({ role: 'assistant', content: data.answer, sources: data.sources || [] });
    } catch (error) {
      askHistory.push({ role: 'assistant', content: error.message, error: true });
    } finally {
      busyAsk = false;
      $('ask-send').disabled = false;
      renderAsk();
    }
  }

  // -- Documents and memory ------------------------------------------------

  async function selectDoc(id) {
    const data = await api(`/api/doc?id=${encodeURIComponent(id)}`);
    fillDoc(data.doc);
  }

  function newDoc() {
    fillDoc(null);
    $('doc-title').focus();
  }

  async function saveDoc() {
    const payload = {
      id: currentDoc?.id || '',
      title: $('doc-title').value,
      tags: $('doc-tags').value,
      body: $('doc-body').value,
    };
    const data = await api('/api/doc/save', payload);
    fillDoc(data.doc);
    await refreshState(state.session);
    banner('Document saved.');
  }

  async function archiveDoc() {
    if (!currentDoc) return;
    await api('/api/doc/delete', { id: currentDoc.id });
    fillDoc(null);
    await refreshState(state.session);
    banner('Document archived (nothing was deleted).');
  }

  async function addMemory() {
    const text = $('mem-text').value.trim();
    if (!text) return;
    await api('/api/memory', { text, kind: $('mem-kind').value });
    $('mem-text').value = '';
    await refreshState(state.session);
    banner('Memory saved.');
  }

  // -- Browser -------------------------------------------------------------

  function showBrowserUnavailable(message) {
    $('browser-status').textContent = 'Browser unavailable';
    $('browser-detail').textContent = message;
    $('browser-install').disabled = false;
    $('count-browser').textContent = 'off';
  }

  async function renderBrowserStatus() {
    let status;
    try {
      status = await api('/api/browser/status');
    } catch (error) {
      showBrowserUnavailable(error.message);
      return null;
    }
    const running = Boolean(status.open || status.running);
    const install = status.install || {};
    const installLabel = {
      installing: 'Installing Chromium…',
      installed: 'Chromium ready',
      failed: 'Chromium install failed',
      skipped: 'Browser install disabled',
      'not-installed': 'Chromium missing',
    }[install.status] || (status.installed ? 'Chromium ready' : 'Chromium missing');
    $('browser-status').textContent = running ? `Running · ${installLabel}` : installLabel;
    $('browser-detail').textContent = install.message || (status.chromium_path || 'No browser path reported.');
    $('browser-install').disabled = install.status === 'installing';
    $('count-browser').textContent = running ? 'on' : 'off';
    return status;
  }

  async function browserOp(apiPath, body, label) {
    try {
      const data = await api(apiPath, body);
      $('browser-out').textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
      await renderBrowserStatus();
    } catch (error) {
      banner(`${label}: ${error.message}`, 'bad');
      $('browser-out').textContent = error.message;
      await renderBrowserStatus();
    }
  }

  async function captureBrowser() {
    try {
      const data = await api('/api/browser/screenshot', {});
      const wrap = $('browser-shot-wrap');
      clear(wrap);
      const img = el('img');
      img.src = data.data_url;
      img.alt = data.title || 'Browser view';
      wrap.append(img);
      $('browser-status').textContent = data.title ? `Running · ${trimText(data.title, 60)}` : 'Running';
    } catch (error) {
      banner(`Cannot capture browser: ${error.message}`, 'bad');
    }
  }

  // -- Settings ------------------------------------------------------------

  async function loadConfig() {
    state.config = await api('/api/config');
  }

  async function fetchModels() {
    const data = await api('/api/models');
    const models = data.models || [];
    fillModelSelect('cfg-model', models, (state.config || {}).model || $('cfg-model').value);
    const current = data.model || (state.config || {}).model || '';
    for (const id of ['model-switch', 'chat-model']) {
      fillModelSelect(id, models, current);
      $(id).title = current ? `Switch model · ${current}` : 'Choose a model';
    }
    if (!data.model_present && data.model) banner(modelWarning(data), 'bad');
    return data;
  }

  function modelWarning(data) {
    if (data && data.model && data.model_present === false) {
      if (!data.models || !data.models.length) {
        return 'The model endpoint returned no models. Load a model, then refresh.';
      }
      return `Model ${data.model} is not loaded in ${data.provider}. Pick one from the model list in Settings.`;
    }
    return '';
  }

  async function loadModels(retries = 2) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fetchModels();
      } catch (_) {
        if (attempt === retries) {
          for (const id of ['model-switch', 'chat-model']) {
            setSelectValue(id, (state.config || {}).model || '');
            $(id).title = 'Model list unavailable — click to retry';
          }
          return null;
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    return null;
  }

  async function saveConfig() {
    const payload = {
      provider: $('cfg-provider').value,
      model: $('cfg-model').value.trim(),
      base_url: $('cfg-base-url').value.trim(),
      embed_model: $('cfg-embed').value.trim(),
      auto_memory: $('cfg-auto-memory').value === '1',
      browser_auto_install: $('cfg-browser-auto').value === '1',
      system_prompt: $('cfg-system-prompt').value,
    };
    if (!payload.model) throw new Error('Choose a model before saving.');
    if (!/^https?:\/\//i.test(payload.base_url)) {
      throw new Error('Enter a valid http(s) model endpoint.');
    }
    const numericFields = [
      ['temperature', 'cfg-temperature', 'Temperature', 0, 2, false],
      ['max_tool_steps', 'cfg-max-steps', 'Max tool steps', 1, 50, true],
      ['llm_retries', 'cfg-retries', 'LLM retries', 0, 10, true],
      ['llm_retry_delay', 'cfg-retry-delay', 'Retry delay', 0, 60, false],
      ['context_chars', 'cfg-context', 'Context budget', 2000, 200000, true],
      ['context_summary_chars', 'cfg-context-summary', 'Compact summary length', 200, 20000, true],
    ];
    for (const [key, id, label, min, max, integer] of numericFields) {
      const value = Number($(id).value);
      if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
        throw new Error(`${label} must be ${integer ? 'a whole number' : 'a number'} between ${min} and ${max}.`);
      }
      payload[key] = value;
    }
    if (payload.context_summary_chars >= payload.context_chars) {
      throw new Error('Compact summary length must be smaller than the context budget.');
    }
    const apiKey = $('cfg-api-key').value;
    if (apiKey) payload.api_key = apiKey;
    await api('/api/config', payload);
    $('cfg-api-key').value = '';
    await loadConfig();
    renderSettings();
    const modelData = await loadModels();
    const warning = modelWarning(modelData);
    banner(
      warning ? `Settings saved. ${warning}` : 'Settings saved to your workspace.',
      warning ? 'bad' : ''
    );
  }

  async function testModel() {
    const data = await fetchModels();
    const models = (data.models || []).slice(0, 20);
    $('diag').textContent = [
      `Provider: ${data.provider}`,
      `Model: ${data.model}`,
      `Model present: ${data.model_present}`,
      models.length ? `Available models:\n${models.join('\n')}` : 'No models reported by the endpoint.',
    ].join('\n');
    $('cfg-status').textContent = data.model_present ? 'Connected.' : 'Endpoint reachable, model missing.';
  }

  async function renderHealth() {
    const data = await api('/api/health');
    const problems = data.problems || [];
    $('health-status').textContent = problems.length ? `${problems.length} issue(s)` : 'Workspace OK';
    if (problems.length) banner(`Workspace check: ${problems.join(' · ')}`, 'bad');
  }

  async function renderLog() {
    const text = await bridge.log();
    $('log-tail').textContent = text || 'No backend log yet.';
    $('log-tail').scrollTop = $('log-tail').scrollHeight;
  }

  async function refreshAll() {
    if (activeStream) {
      banner('The workspace will refresh when the current reply finishes.');
      return;
    }
    await refreshState(state.session);
    if (currentDoc) await attempt(() => selectDoc(currentDoc.id), 'Cannot reload document');
    const modelData = await attempt(loadModels, 'Cannot load models');
    await attempt(renderHealth, 'Cannot check workspace');
    await attempt(renderLog, 'Cannot read log');
    const warning = modelWarning(modelData);
    if (warning) banner(warning, 'bad');
    else if (modelData) banner('Refreshed.');
  }

  function fillModelSelect(id, models, current = '') {
    const select = $(id);
    clear(select);
    const placeholder = el('option', '', 'Choose a model');
    placeholder.value = '';
    select.append(placeholder);
    const values = [...(models || [])];
    if (current && !values.includes(current)) values.unshift(current);
    for (const name of values) {
      const option = el('option', '', name);
      option.value = name;
      if (name === current) option.selected = true;
      select.append(option);
    }
    select.value = current || '';
  }

  function setSelectValue(id, value) {
    const select = $(id);
    if (value && ![...select.options].some((option) => option.value === value)) {
      const option = el('option', '', value);
      option.value = value;
      select.append(option);
    }
    select.value = value || '';
  }

  async function switchModel(model) {
    const chosen = String(model || '').trim();
    if (!chosen || chosen === (state.config || {}).model) return;
    await api('/api/config', { model: chosen });
    state.config = { ...(state.config || {}), model: chosen };
    for (const id of ['cfg-model', 'model-switch', 'chat-model']) setSelectValue(id, chosen);
    for (const id of ['model-switch', 'chat-model']) $(id).title = `Switch model · ${chosen}`;
    if (tab === 'settings') renderSettings();
    banner(`Model switched to ${chosen}.`);
  }

  // -- Theme, focus and sidebar -------------------------------------------

  function applyTheme(theme) {
    const value = theme === 'light' ? 'light' : 'dark';
    document.body.dataset.theme = value;
    const use = $('theme-btn').querySelector('use');
    if (use) use.setAttribute('href', value === 'light' ? '#i-moon' : '#i-sun');
    localStorage.setItem('echo.theme', value);
  }

  function toggleTheme() {
    applyTheme(document.body.dataset.theme === 'light' ? 'dark' : 'light');
  }

  function toggleFocus() {
    document.body.classList.toggle('focus-mode');
    localStorage.setItem('echo.focus', document.body.classList.contains('focus-mode') ? '1' : '0');
  }

  function toggleSidebar() {
    document.body.classList.toggle('sidebar-off');
    localStorage.setItem('echo.sidebar', document.body.classList.contains('sidebar-off') ? '1' : '0');
  }

  // -- Prompt modal --------------------------------------------------------

  function showPrompt({ title, label, value = '', placeholder = '' }) {
    $('prompt-title').textContent = title;
    $('prompt-label').firstChild.textContent = label;
    $('prompt-input').value = value;
    $('prompt-input').placeholder = placeholder;
    $('prompt-error').textContent = '';
    $('prompt-modal').classList.remove('hidden');
    setTimeout(() => {
      $('prompt-input').focus();
      $('prompt-input').select();
    }, 0);
    return new Promise((resolve) => { promptResolver = resolve; });
  }

  function closePrompt(value = null) {
    $('prompt-modal').classList.add('hidden');
    const resolve = promptResolver;
    promptResolver = null;
    if (resolve) resolve(value);
  }

  // -- Command palette -----------------------------------------------------

  function commandList() {
    const commands = [
      { id: 'new-chat', title: 'New chat', desc: 'Start a fresh conversation', icon: 'i-plus', run: () => attempt(newChat, 'Cannot create chat') },
      { id: 'rename-chat', title: 'Rename current chat', desc: 'Give this conversation a useful title', icon: 'i-edit', run: () => attempt(renameChat, 'Cannot rename chat') },
      { id: 'retry', title: 'Regenerate last reply', desc: 'Ask the model to try the last answer again', icon: 'i-retry', run: () => attempt(retryChat, 'Cannot regenerate') },
      { id: 'copy-last', title: 'Copy last reply', desc: 'Put the latest answer on the clipboard', icon: 'i-copy', run: copyLastReply },
      { id: 'stop', title: 'Stop generating', desc: 'Cancel the current run', icon: 'i-stop', run: stopStream },
      { id: 'theme', title: 'Toggle theme', desc: 'Switch between dark and light', icon: 'i-sun', run: toggleTheme },
      { id: 'focus', title: 'Toggle focus mode', desc: 'Hide the sidebar and widen the conversation', icon: 'i-focus', run: toggleFocus },
      { id: 'sidebar', title: 'Toggle sidebar', desc: 'Show or hide the navigation rail', icon: 'i-sidebar', run: toggleSidebar },
      { id: 'shortcuts', title: 'Keyboard shortcuts', desc: 'See everything you can do from the keyboard', icon: 'i-command', run: showShortcuts },
      { id: 'refresh', title: 'Refresh workspace', desc: 'Reload state, models and diagnostics', icon: 'i-refresh', run: () => attempt(refreshAll, 'Cannot refresh') },
      { id: 'workspace', title: 'Open workspace folder', desc: 'Reveal documents and settings in Finder/Explorer', icon: 'i-folder', run: () => bridge.openFolder(state.config.home || appInfo.home) },
      { id: 'tab-docs', title: 'Open Documents', desc: 'Browse and edit Markdown files', icon: 'i-docs', run: () => setTab('docs') },
      { id: 'tab-ask', title: 'Ask your documents', desc: 'Grounded answers with sources', icon: 'i-ask', run: () => setTab('ask') },
      { id: 'tab-browser', title: 'Open Browser', desc: 'Control Chromium with the agent', icon: 'i-browser', run: () => setTab('browser') },
      { id: 'tab-memory', title: 'Open Memory', desc: 'Review durable facts and preferences', icon: 'i-memory', run: () => setTab('memory') },
      { id: 'tab-outbox', title: 'Open Outbox', desc: 'Review social drafts', icon: 'i-outbox', run: () => setTab('outbox') },
      { id: 'tab-settings', title: 'Open Settings', desc: 'Model, context and diagnostics', icon: 'i-settings', run: () => setTab('settings') },
    ];
    return commands;
  }

  function copyLastReply() {
    const last = [...state.messages].reverse().find((message) => message.role === 'assistant');
    if (!last) {
      banner('There is no reply to copy yet.', 'bad');
      return;
    }
    navigator.clipboard.writeText(last.content || '').then(
      () => banner('Last reply copied.'),
      () => banner('Could not copy to the clipboard.', 'bad')
    );
  }

  function openPalette() {
    $('palette').classList.remove('hidden');
    $('palette-input').value = '';
    paletteSessions = [];
    paletteIndex = 0;
    renderPalette('');
    setTimeout(() => $('palette-input').focus(), 0);
  }

  function closePalette() {
    $('palette').classList.add('hidden');
    $('palette-input').value = '';
    paletteItems = [];
    paletteSessions = [];
  }

  function renderPalette(query) {
    const needle = String(query || '').trim().toLowerCase();
    const commands = commandList().filter((command) => {
      if (!needle) return true;
      return `${command.title} ${command.desc}`.toLowerCase().includes(needle);
    });
    const sessions = needle
      ? paletteSessions
      : state.sessions.slice(0, 6);
    paletteItems = [
      ...commands.map((command) => ({ ...command, kind: 'command' })),
      ...sessions.map((session) => ({
        id: `session-${session.id}`,
        title: session.title || 'Untitled chat',
        desc: session.mode && session.mode !== 'chat' ? `${session.mode} mode · ${when(session.updated_at)}` : when(session.updated_at),
        icon: 'i-chat',
        kind: 'chat',
        run: () => attempt(() => selectSession(session.id), 'Cannot open session'),
      })),
    ];
    if (paletteIndex >= paletteItems.length) paletteIndex = Math.max(0, paletteItems.length - 1);
    const list = $('palette-list');
    clear(list);
    if (!paletteItems.length) {
      list.append(el('div', 'palette-empty', 'No matching commands or chats.'));
      $('palette-hint').textContent = 'No results';
      return;
    }
    paletteItems.forEach((item, index) => {
      const button = el('button', `palette-item ${index === paletteIndex ? 'active' : ''}`);
      button.type = 'button';
      const iconBox = el('span', 'p-icon');
      iconBox.append(icon(item.icon));
      const text = el('span', 'p-text');
      text.append(el('span', 'p-title', item.title));
      text.append(el('span', 'p-desc', item.desc || ''));
      button.append(iconBox, text, el('span', 'p-kind', item.kind === 'chat' ? 'chat' : 'command'));
      button.addEventListener('mouseenter', () => { paletteIndex = index; renderPalette($('palette-input').value); });
      button.addEventListener('click', () => runPaletteItem(item));
      list.append(button);
    });
    $('palette-hint').textContent = needle ? `${paletteItems.length} result${paletteItems.length === 1 ? '' : 's'}` : 'Commands';
    const active = list.querySelector('.palette-item.active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function runPaletteItem(item) {
    if (!item) return;
    closePalette();
    item.run();
  }

  const searchPaletteSessions = debounce(async (query) => {
    if (!$('palette').classList.contains('hidden') && $('palette-input').value.trim() === query) {
      try {
        const data = await api(`/api/sessions?q=${encodeURIComponent(query)}`);
        paletteSessions = (data.sessions || []).slice(0, 8);
      } catch (_) {
        paletteSessions = [];
      }
      if (!$('palette').classList.contains('hidden') && $('palette-input').value.trim() === query) {
        renderPalette(query);
      }
    }
  }, 160);

  function showShortcuts() {
    $('shortcuts').classList.remove('hidden');
  }

  // -- Boot ----------------------------------------------------------------

  async function boot() {
    applyTheme(localStorage.getItem('echo.theme') || 'dark');
    if (localStorage.getItem('echo.focus') === '1') document.body.classList.add('focus-mode');
    if (localStorage.getItem('echo.sidebar') === '1') document.body.classList.add('sidebar-off');
    if (!bridge) {
      $('boot-status').textContent = 'This page must be opened inside the Echo desktop app.';
      return;
    }
    document.body.dataset.platform = bridge.platform;
    appInfo = await bridge.info();
    $('setup-home').textContent = `${appInfo.home}/.env`;

    const setup = await refreshSetupInfo();
    if (setup.firstRun) showScreen('setup');
    else await startApp();
  }

  async function refreshSetupInfo() {
    const button = $('setup-refresh');
    button.disabled = true;
    try {
      const setup = await bridge.setupInfo({
        provider: $('setup-provider').value,
        baseUrl: $('setup-base-url').value.trim(),
      });
      const endpoint = setup.endpoint || { models: [], baseUrl: setup.baseUrl, label: 'Endpoint' };
      const models = endpoint.models || [];
      if (!$('setup-base-url').value.trim()) {
        $('setup-base-url').value = endpoint.baseUrl || setup.baseUrl || '';
      }
      const current = $('setup-model').value;
      fillModelSelect('setup-model', models, models.includes(current) ? current : (models[0] || ''));
      $('setup-detected').classList.toggle('off', !models.length);
      if (models.length) {
        $('setup-detected').textContent = `${endpoint.label || 'Endpoint'} detected · ${models.length} model${models.length === 1 ? '' : 's'} available.`;
      } else {
        const label = endpoint.label === 'Endpoint' ? 'The endpoint' : (endpoint.label || 'The endpoint');
        $('setup-detected').textContent = `${label} was not detected. Check the endpoint, start the server, then refresh.`;
      }
      return setup;
    } finally {
      button.disabled = false;
    }
  }

  async function startApp() {
    showScreen('boot');
    $('boot-status').textContent = 'Starting Echo backend…';
    $('boot-error').classList.add('hidden');
    $('boot-actions').classList.add('hidden');
    try {
      await bridge.startBackend();
      $('status-dot').classList.add('ok');
      $('status-text').textContent = 'Local backend running';
      $('boot-status').textContent = 'Loading your workspace…';
      await refreshState();
      showScreen('app');
      setTab('chat');
      attempt(loadModels, 'Cannot load models');
      attempt(renderHealth, 'Cannot check workspace');
      attempt(renderLog, 'Cannot read log');
    } catch (error) {
      $('boot-status').textContent = 'Echo could not start.';
      $('status-dot').classList.add('bad');
      $('status-text').textContent = 'Backend unavailable';
      $('boot-error').textContent = error.message;
      $('boot-error').classList.remove('hidden');
      $('boot-actions').classList.remove('hidden');
    }
  }

  // -- Wiring --------------------------------------------------------------

  function resizeInput() {
    const input = $('chat-input');
    input.style.height = 'auto';
    input.style.height = `${Math.min(200, Math.max(40, input.scrollHeight))}px`;
  }

  function wire() {
    $('boot-retry').addEventListener('click', () => attempt(startApp, 'Cannot start Echo'));
    $('boot-settings').addEventListener('click', () => {
      showScreen('setup');
      attempt(refreshSetupInfo, 'Cannot load connection settings');
    });

    $('setup-refresh').addEventListener('click', () => attempt(async () => {
      const setup = await refreshSetupInfo();
      if (setup.endpoint?.models?.length) banner('Model list refreshed.');
    }, 'Cannot refresh models'));

    $('setup-provider').addEventListener('change', () => attempt(async () => {
      const provider = $('setup-provider').value;
      const other = provider === 'ollama' ? 'openai' : 'ollama';
      const current = $('setup-base-url').value.trim();
      if (!current || current === SETUP_BASE_URLS[other]) {
        $('setup-base-url').value = SETUP_BASE_URLS[provider] || '';
      }
      await refreshSetupInfo();
    }, 'Cannot refresh models'));

    $('setup-base-url').addEventListener('change', () => attempt(refreshSetupInfo, 'Cannot reach endpoint'));

    $('setup-connect').addEventListener('click', () => attempt(async () => {
      if (!$('setup-base-url').value.trim()) {
        throw new Error('Enter the model endpoint.');
      }
      const provider = $('setup-provider').value;
      const model = $('setup-model').value.trim();
      if (!model) throw new Error('Choose the model to use.');
      await bridge.saveSetup({
        provider,
        baseUrl: $('setup-base-url').value,
        model,
        apiKey: $('setup-api-key').value,
      });
      await startApp();
    }, 'Cannot save connection'));

    for (const id of ['model-switch', 'chat-model']) {
      $(id).addEventListener('change', () => attempt(async () => {
        try {
          await switchModel($(id).value);
        } catch (error) {
          for (const target of ['cfg-model', 'model-switch', 'chat-model']) {
            setSelectValue(target, (state.config || {}).model || '');
          }
          throw error;
        }
      }, 'Cannot switch model'));
    }

    for (const id of ['new-chat', 'new-chat-top']) {
      $(id).addEventListener('click', () => attempt(newChat, 'Cannot create chat'));
    }
    $('models-refresh').addEventListener('click', () => attempt(async () => {
      const data = await loadModels(0);
      if (!data) throw new Error('The model endpoint is unreachable.');
      const warning = modelWarning(data);
      if (warning) banner(warning, 'bad');
      else banner('Model list refreshed.');
    }, 'Cannot refresh models'));
    for (const id of ['model-switch', 'chat-model']) {
      $(id).addEventListener('click', () => {
        if ($(id).options.length <= 2) attempt(loadModels(0), 'Cannot load models');
      });
    }
    $('delete-chat').addEventListener('click', () => attempt(deleteChat, 'Cannot delete chat'));
    $('rename-chat').addEventListener('click', () => attempt(renameChat, 'Cannot rename chat'));
    $('refresh').addEventListener('click', () => attempt(refreshAll, 'Cannot refresh'));
    $('open-workspace').addEventListener('click', () => bridge.openFolder(state.config.home || appInfo.home));
    for (const button of document.querySelectorAll('#nav button')) {
      button.addEventListener('click', () => setTab(button.dataset.tab));
    }

    $('chat-attach').addEventListener('click', () => attempt(pickAttachments, 'Cannot attach files'));
    $('chat-send').addEventListener('click', () => attempt(sendChat, 'Cannot send message'));
    $('chat-stop').addEventListener('click', stopStream);
    $('chat-input').addEventListener('input', resizeInput);
    $('edit-cancel').addEventListener('click', cancelEdit);
    for (const button of document.querySelectorAll('#mode-row .mode')) {
      button.addEventListener('click', () => setMode(button.dataset.mode));
    }

    $('ask-send').addEventListener('click', () => attempt(sendAsk, 'Cannot ask'));
    for (const [input, button] of [['chat-input', 'chat-send'], ['ask-input', 'ask-send']]) {
      $(input).addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          if (button === 'chat-send' && activeStream) return;
          $(button).click();
        }
      });
    }

    $('new-doc').addEventListener('click', newDoc);
    $('save-doc').addEventListener('click', () => attempt(saveDoc, 'Cannot save document'));
    $('archive-doc').addEventListener('click', () => attempt(archiveDoc, 'Cannot archive document'));
    $('mem-add').addEventListener('click', () => attempt(addMemory, 'Cannot save memory'));

    $('browser-install').addEventListener('click', () => browserOp('/api/browser/install', {}, 'Cannot install browser'));
    $('browser-start').addEventListener('click', () => browserOp('/api/browser/start', {
      profile_dir: $('browser-profile').value,
      headless: $('browser-headless').checked,
    }, 'Cannot start browser'));
    $('browser-stop').addEventListener('click', () => browserOp('/api/browser/stop', {}, 'Cannot stop browser'));
    $('browser-goto').addEventListener('click', () => browserOp('/api/browser/goto', { url: $('browser-url').value }, 'Cannot navigate'));
    $('browser-snap').addEventListener('click', () => browserOp('/api/browser/snapshot', { limit: 120 }, 'Cannot snapshot'));
    $('browser-click').addEventListener('click', () => browserOp('/api/browser/click', { ref: $('browser-ref').value }, 'Cannot click'));
    $('browser-fill').addEventListener('click', () => browserOp('/api/browser/fill', {
      ref: $('browser-ref').value, text: $('browser-text').value,
    }, 'Cannot fill'));
    $('browser-press').addEventListener('click', () => browserOp('/api/browser/press', { key: $('browser-text').value }, 'Cannot press key'));
    $('browser-shot-btn').addEventListener('click', () => attempt(captureBrowser, 'Cannot capture browser'));

    $('save-cfg').addEventListener('click', () => attempt(saveConfig, 'Cannot save settings'));
    $('test-model').addEventListener('click', () => attempt(testModel, 'Cannot reach model'));

    $('theme-btn').addEventListener('click', toggleTheme);
    $('toggle-sidebar').addEventListener('click', toggleSidebar);
    $('palette-btn').addEventListener('click', openPalette);
    $('brand-palette').addEventListener('click', openPalette);
    $('plan-toggle').addEventListener('click', () => {
      const strip = $('plan-strip');
      strip.classList.toggle('collapsed');
      $('plan-toggle').setAttribute('aria-expanded', strip.classList.contains('collapsed') ? 'false' : 'true');
    });

    $('session-search-toggle').addEventListener('click', () => {
      const wrap = $('session-search-wrap');
      wrap.classList.toggle('hidden');
      if (!wrap.classList.contains('hidden')) $('session-search').focus();
      else {
        $('session-search').value = '';
        sessionQuery = '';
        $('session-search-clear').classList.add('hidden');
        refreshSessionSearch().catch(() => {});
      }
    });
    $('session-search').addEventListener('input', (event) => {
      sessionQuery = event.target.value.trim();
      $('session-search-clear').classList.toggle('hidden', !sessionQuery);
      clearTimeout(sessionSearchTimer);
      sessionSearchTimer = setTimeout(() => {
        refreshSessionSearch().catch((error) => banner(`Cannot search chats: ${error.message}`, 'bad'));
      }, 180);
    });
    $('session-search-clear').addEventListener('click', () => {
      $('session-search').value = '';
      sessionQuery = '';
      $('session-search-clear').classList.add('hidden');
      refreshSessionSearch().catch(() => {});
      $('session-search').focus();
    });

    $('shortcuts-close').addEventListener('click', () => $('shortcuts').classList.add('hidden'));
    $('shortcuts').addEventListener('click', (event) => {
      if (event.target === $('shortcuts')) $('shortcuts').classList.add('hidden');
    });
    $('palette').addEventListener('click', (event) => {
      if (event.target === $('palette')) closePalette();
    });
    $('prompt-close').addEventListener('click', () => closePrompt(null));
    $('prompt-cancel').addEventListener('click', () => closePrompt(null));
    $('prompt-modal').addEventListener('click', (event) => {
      if (event.target === $('prompt-modal')) closePrompt(null);
    });
    $('prompt-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const value = $('prompt-input').value.trim();
      if (!value) {
        $('prompt-error').textContent = 'A title is required.';
        return;
      }
      closePrompt(value);
    });

    $('palette-input').addEventListener('input', (event) => {
      paletteIndex = 0;
      const query = event.target.value.trim();
      renderPalette(query);
      if (query) searchPaletteSessions(query);
      else paletteSessions = [];
    });
    $('palette-input').addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        paletteIndex = Math.min(paletteItems.length - 1, paletteIndex + 1);
        renderPalette($('palette-input').value);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        paletteIndex = Math.max(0, paletteIndex - 1);
        renderPalette($('palette-input').value);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        runPaletteItem(paletteItems[paletteIndex]);
      } else if (event.key === 'Escape') {
        closePalette();
      }
    });

    document.addEventListener('keydown', (event) => {
      const meta = event.metaKey || event.ctrlKey;
      if (event.key === 'Escape') {
        if (!$('palette').classList.contains('hidden')) closePalette();
        else if (!$('shortcuts').classList.contains('hidden')) $('shortcuts').classList.add('hidden');
        else if (!$('prompt-modal').classList.contains('hidden')) closePrompt(null);
        else if (activeStream) stopStream();
        return;
      }
      if (meta && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if ($('palette').classList.contains('hidden')) openPalette();
        else closePalette();
      } else if (meta && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        attempt(newChat, 'Cannot create chat');
      } else if (meta && event.shiftKey && event.key.toLowerCase() === 'l') {
        event.preventDefault();
        toggleTheme();
      } else if (meta && event.shiftKey && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        toggleFocus();
      } else if (meta && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        toggleSidebar();
      } else if (meta && event.key === ',') {
        event.preventDefault();
        setTab('settings');
      } else if (meta && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setTab('chat');
        $('session-search-wrap').classList.remove('hidden');
        $('session-search').focus();
      } else if (meta && event.key === '.') {
        event.preventDefault();
        stopStream();
      }
    });

    document.addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types?.includes('Files')) {
        event.preventDefault();
        $('chat-input').closest('.composer-shell')?.classList.add('drag');
      }
    });
    document.addEventListener('dragleave', (event) => {
      if (event.target === document.documentElement) {
        $('chat-input').closest('.composer-shell')?.classList.remove('drag');
      }
    });
    document.addEventListener('drop', (event) => {
      if (!event.dataTransfer?.files?.length) return;
      event.preventDefault();
      $('chat-input').closest('.composer-shell')?.classList.remove('drag');
      setTab('chat');
      attempt(() => addDroppedFiles(event.dataTransfer.files), 'Cannot attach dropped files');
    });

    bridge.onAction((action) => {
      if (action.startsWith('tab:')) {
        setTab(action.slice(4));
      } else if (action === 'new-chat') {
        attempt(newChat, 'Cannot create chat');
      } else if (action === 'new-doc') {
        setTab('docs');
        newDoc();
      } else if (action === 'open-workspace') {
        bridge.openFolder(state.config.home || appInfo.home);
      } else if (action === 'refresh') {
        attempt(refreshAll, 'Cannot refresh');
      } else if (action === 'palette') {
        openPalette();
      } else if (action === 'shortcuts') {
        showShortcuts();
      } else if (action === 'toggle-theme') {
        toggleTheme();
      } else if (action === 'toggle-focus') {
        toggleFocus();
      }
    });
  }

  wire();
  boot().catch((error) => {
    $('boot-status').textContent = 'Echo could not start.';
    $('boot-error').textContent = error.message;
    $('boot-error').classList.remove('hidden');
    $('boot-actions').classList.remove('hidden');
    showScreen('boot');
  });
})();
