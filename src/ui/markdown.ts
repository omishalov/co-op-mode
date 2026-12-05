/**
 * A small, safe Markdown renderer for Claude's replies.
 * Every character of the input is HTML-escaped before any tag is added, so a reply can never inject markup.
 * It covers what chat replies use most: paragraphs, headings, lists, quotes, code, bold, italics and links.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inline(escaped: string): string {
  const codes: string[] = [];
  let s = escaped.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  const anchor = (url: string, label: string) => {
    codes.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return `\u0000${codes.length - 1}\u0000`;
  };
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => anchor(url, label));
  // A bare address becomes a link too. Trailing punctuation belongs to the sentence, not the address.
  s = s.replace(/https?:\/\/[^\s<]+/g, (raw: string) => {
    const tail = /(?:&quot;|&#39;|&gt;|[.,;:!?)\]])+$/.exec(raw)?.[0] ?? '';
    const url = raw.slice(0, raw.length - tail.length);
    return url.length > 8 ? anchor(url, url) + tail : raw;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\s][^*\n]*)\*(?!\w)/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? '');
}

export interface MarkdownOptions {
  /**
   * Renders a fenced block whose language is "visual": HTML that Claude wants shown, not read.
   * `index` counts the visual blocks in the text from 0. Without this, such a block is shown as code.
   */
  visual?: (code: string, index: number) => string;
  /** Renders a fenced block whose language is "tasks": changes Claude asked to make to the room's task list. Without this, it is shown as code. */
  tasks?: (text: string) => string;
}

/** The fenced "tasks" blocks of a reply, in order. */
export function taskBlocks(source: string): string[] {
  const found: string[] = [];
  renderMarkdown(source, { tasks: (text) => (found.push(text), '') });
  return found;
}

/** The fenced "visual" blocks of a reply, in order. The page and the app that serves them must agree on this list. */
export function visualBlocks(source: string): string[] {
  const found: string[] = [];
  renderMarkdown(source, { visual: (code) => (found.push(code), '') });
  return found;
}

export function renderMarkdown(source: string, opts: MarkdownOptions = {}): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | null = null;
  let quote: string[] = [];
  let table: string[] = [];
  let code: string[] | null = null;
  let codeLang = '';
  let visuals = 0;
  const endCode = () => {
    const text = code!.join('\n');
    if (codeLang === 'visual' && opts.visual) out.push(opts.visual(text, visuals++));
    else if (codeLang === 'tasks' && opts.tasks) out.push(opts.tasks(text));
    else out.push(`<pre><code>${escapeHtml(text)}</code></pre>`);
    code = null;
  };

  const flush = () => {
    if (paragraph.length) out.push(`<p>${paragraph.map((l) => inline(escapeHtml(l))).join('<br>')}</p>`);
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(escapeHtml(i))}</li>`).join('')}</${list.tag}>`);
    if (quote.length) out.push(`<blockquote>${quote.map((l) => inline(escapeHtml(l))).join('<br>')}</blockquote>`);
    if (table.length) out.push(`<pre class="table">${escapeHtml(table.join('\n'))}</pre>`);
    paragraph = [];
    list = null;
    quote = [];
    table = [];
  };

  for (const line of lines) {
    if (code) {
      if (/^\s*```/.test(line)) {
        endCode();
      } else {
        code.push(line);
      }
      continue;
    }
    const fence = /^\s*```\s*([\w-]*)/.exec(line);
    if (fence) {
      flush();
      code = [];
      codeLang = fence[1]!.toLowerCase();
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const quoted = /^>\s?(.*)$/.exec(line);

    if (!line.trim()) {
      flush();
    } else if (heading) {
      flush();
      const level = Math.min(heading[1]!.length + 2, 6);
      out.push(`<h${level}>${inline(escapeHtml(heading[2]!))}</h${level}>`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flush();
      out.push('<hr>');
    } else if (bullet || numbered) {
      const tag = bullet ? 'ul' : 'ol';
      if (!list || list.tag !== tag) {
        flush();
        list = { tag, items: [] };
      }
      list.items.push((bullet ?? numbered)![1]!);
    } else if (quoted) {
      if (!quote.length) flush();
      quote.push(quoted[1]!);
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      if (!table.length) flush();
      table.push(line.trim());
    } else if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += ` ${line.trim()}`;
    } else {
      if (list || quote.length || table.length) flush();
      paragraph.push(line);
    }
  }
  flush();
  // A reply that is still streaming may end inside an open code block.
  if (code) endCode();
  return out.join('');
}
