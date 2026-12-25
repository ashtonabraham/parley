import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';
import { memo, useMemo, type MouseEvent } from 'react';
import { getState, openPanel, setState, shell } from './store.ts';

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function highlight(code: string, language: string | undefined): string {
  if (!language || !hljs.getLanguage(language)) return escape(code);
  try { return hljs.highlight(code, { language, ignoreIllegals: true }).value; } catch { return escape(code); }
}
export function languageOf(path: string): string | undefined {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return hljs.getLanguage(ext) ? ext : undefined;
}

const marked = new Marked({
  gfm: true, breaks: true,
  renderer: {
    code: ({ text, lang }) => {
      const language = lang?.split(/\s/)[0];
      return `<div class="code"><button type="button" class="code-copy" data-copy>Copy</button><pre><code>${highlight(text, language)}</code></pre></div>`;
    },
    // Remote images would tell a third party you opened the message. Show a link instead.
    image: ({ href, text }) => `<a href="${escape(href)}">${escape(text || href)}</a>`,
  },
});

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/;
export const isLocal = (url: string): boolean => LOCAL.test(url);

async function onClick(e: MouseEvent<HTMLDivElement>): Promise<void> {
  const target = e.target as HTMLElement;
  const copy = target.closest('[data-copy]');
  if (copy) {
    await navigator.clipboard.writeText(copy.parentElement!.querySelector('code')!.textContent ?? '');
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
    return;
  }
  const link = target.closest('a');
  if (!link) return;
  e.preventDefault();
  const url = link.getAttribute('href') ?? '';
  const { selected, servers } = getState();
  if (isLocal(url) && selected) { setState({ servers: { ...servers, [selected]: url } }); openPanel('preview'); }
  else if (/^https?:/i.test(url)) void shell.openExternal(url);
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false }), { FORBID_TAGS: ['style', 'form', 'iframe', 'img', 'video', 'audio'], FORBID_ATTR: ['style'] }), [text]);
  return <div className="md" onClick={(e) => void onClick(e)} dangerouslySetInnerHTML={{ __html: html }} />;
});
