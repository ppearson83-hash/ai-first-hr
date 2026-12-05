// The frame every public page shares: one header menu, an "on this page" list of the page's sections, and a footer
// that leads on to the next page. No script (the pages' CSP refuses it), so the menu and section list are plain links:
// the section list sits in a sticky column on wide screens and becomes a scrolling strip under the header on narrow ones.

export const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The site's pages, in reading order: the menu, and the footer's "next" link, follow this list. */
export const SITE_PAGES = [
  { path: '/', label: 'Demo Co', blurb: 'Who is in the demo and how to connect Claude to it' },
  { path: '/architecture', label: 'How it is built', blurb: 'The platform, the modules and how they fit together' },
] as const;

export type SitePath = (typeof SITE_PAGES)[number]['path'];

export interface Section {
  id: string;
  label: string;
}

export interface SitePageOptions {
  title: string;
  current: SitePath;
  sections: readonly Section[];
  /** The page's content: a hero and then one `<section id>` per entry in `sections`. */
  body: string;
  /** Styles for this page's own content, added after the shared ones. */
  css?: string;
}

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#0d0e18);--ink:light-dark(#14110f,#ece9e4);--mute:light-dark(#5b5753,#a29d97);--line:light-dark(#d9d6d2,#2c2d3a);--accent:light-dark(#1d2bd8,#8a93ff);--on-accent:light-dark(#fff,#0d0e18);--card:light-dark(#faf9f7,#151624);--soft:light-dark(#eef0ff,#1b1d36);--warm:light-dark(#fff5e8,#2a2216);--ok:light-dark(#e9f7ef,#14281d);--head:56px}
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:calc(var(--head) + 16px)}
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,sans-serif}
a{color:var(--accent)}a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:4px}
code{font-family:ui-monospace,monospace;font-size:14px}.copy code{word-break:break-all}
.skip{position:absolute;left:-999px;top:8px;z-index:20;background:var(--accent);color:var(--on-accent);padding:8px 12px;border-radius:6px}.skip:focus{left:8px}
.top{position:sticky;top:0;z-index:10;height:var(--head);background:color-mix(in srgb,var(--bg) 92%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.top .in{max-width:72rem;height:100%;margin:0 auto;padding:0 16px;display:flex;align-items:center;gap:20px}
.brand{font-weight:700;color:var(--ink);text-decoration:none;white-space:nowrap}.brand span{color:var(--mute);font-weight:500}
.top nav{flex:1;min-width:0}.menu{display:flex;gap:4px;margin:0;padding:0;list-style:none;overflow-x:auto}
.menu a{display:block;padding:6px 10px;border-radius:6px;color:var(--mute);text-decoration:none;white-space:nowrap;font-weight:500}
.menu a:hover{color:var(--ink);background:var(--card)}.menu a[aria-current=page]{color:var(--ink);background:var(--soft)}
.cta{display:inline-block;padding:7px 14px;border-radius:8px;background:var(--accent);color:var(--on-accent);text-decoration:none;font-weight:600;white-space:nowrap}
.cta.ghost{background:transparent;color:var(--accent);border:1px solid var(--line)}
.wrap{max-width:72rem;margin:0 auto;padding:0 16px;display:grid;grid-template-columns:13rem minmax(0,1fr);gap:48px}
.toc{position:sticky;top:calc(var(--head) + 24px);align-self:start;margin-top:40px;font-size:14px}
.toc b{display:block;color:var(--mute);font-size:12px;letter-spacing:.06em;text-transform:uppercase;margin-bottom:8px}
.toc ol{list-style:none;margin:0;padding:0;border-left:1px solid var(--line)}
.toc a{display:block;padding:4px 0 4px 12px;margin-left:-1px;border-left:2px solid transparent;color:var(--mute);text-decoration:none}
.toc a:hover{color:var(--ink);border-left-color:var(--line)}
main{padding:40px 0 48px;min-width:0}
h1{font-size:34px;line-height:1.1;margin:0 0 10px}h2{font-size:22px;margin:0 0 12px}h3{margin:0 0 4px;font-size:17px}
p{margin:0 0 12px;max-width:46rem}.lede{color:var(--mute);font-size:18px}.t{color:var(--mute);margin-bottom:6px;font-size:15px}
.hero{padding-bottom:8px}.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
main>section{padding-top:36px;margin-top:36px;border-top:1px solid var(--line)}
main>section:target>h2{color:var(--accent)}
.next{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-top:48px;padding-top:24px;border-top:1px solid var(--line)}
.next a.go{display:block;border:1px solid var(--line);border-radius:10px;padding:12px 16px;text-decoration:none;background:var(--card)}
.next a.go small{display:block;color:var(--mute)}.next a.go b{color:var(--accent)}
@media (max-width:860px){
 .wrap{grid-template-columns:1fr;gap:0}
 .toc{top:var(--head);margin:0 -16px;padding:8px 16px;background:var(--bg);border-bottom:1px solid var(--line);z-index:5;overflow-x:auto}
 .toc b{display:none}.toc ol{display:flex;gap:6px;border:0}
 .toc a{white-space:nowrap;border:1px solid var(--line);border-radius:999px;padding:3px 10px;margin:0}
 html{scroll-padding-top:calc(var(--head) + 64px)}
 .brand span{display:none}.top .in{gap:10px}
}
@media (max-width:480px){.brand{display:none}.menu a{padding:6px 8px}}
@media (max-width:360px){.menu a{padding:6px 5px;font-size:15px}.cta{padding:6px 10px}.top .in{gap:6px}}`;

/** A whole page in the shared frame. */
export function sitePage(o: SitePageOptions): string {
  const menu = SITE_PAGES.map((p) => `<li><a href="${p.path}"${p.path === o.current ? ' aria-current="page"' : ''}>${esc(p.label)}</a></li>`).join('');
  const toc = o.sections.map((s) => `<li><a href="#${esc(s.id)}">${esc(s.label)}</a></li>`).join('');
  const i = SITE_PAGES.findIndex((p) => p.path === o.current);
  const last = i === SITE_PAGES.length - 1;
  const next = SITE_PAGES[last ? 0 : i + 1];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(o.title)}</title>
<style>${CSS}${o.css ?? ''}</style></head><body id="top">
<a class="skip" href="#content">Skip to content</a>
<header class="top"><div class="in">
<a class="brand" href="/">AI-first HR <span>· Demo Co</span></a>
<nav aria-label="Site"><ul class="menu">${menu}</ul></nav>
<a class="cta" href="/#connect">Connect</a>
</div></header>
<div class="wrap">
<nav class="toc" aria-label="On this page"><b>On this page</b><ol>${toc}</ol></nav>
<main id="content" tabindex="-1">
${o.body}
<div class="next"><a href="#top">Back to top</a><a class="go" href="${next.path}"><small>${last ? 'Back to the start' : 'Next'}</small><b>${esc(next.label)} →</b><small>${esc(next.blurb)}</small></a></div>
</main></div></body></html>`;
}
