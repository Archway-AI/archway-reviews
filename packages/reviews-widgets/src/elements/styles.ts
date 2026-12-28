// Keep the shadow styles together so gzip can reuse selectors and declarations across elements.
// Each element still mounts just its own rules after BASE_CSS. Form styles stay in the lazy chunk.

const DARK_TOKENS = `--_bg:var(--ar-bg,#16161a);--_surface:var(--ar-surface,#212127);--_border:var(--ar-border,#34343d);
  --_text:var(--ar-text,#f1f1f4);--_muted:var(--ar-muted,#a4a6b4);--_star-empty:var(--ar-star-empty,#4a4a55)`;

/**
 * Public theme tokens (`--ar-*`) feed private ones (`--_*`). Dark mode swaps only the defaults,
 * so a merchant value always wins. The W0 `--archway-star-color` and `--archway-accent-color`
 * block variables still apply as fallbacks.
 */
export const BASE_CSS = `
:host{
  --_font:var(--ar-font-family,inherit);
  --_accent:var(--ar-accent,var(--archway-accent-color,#2c6ecb));
  --_accent-text:var(--ar-accent-text,#fff);
  --_star:var(--ar-star-color,var(--archway-star-color,#f5a623));
  --_star-empty:var(--ar-star-empty,#d9d9de);
  --_bg:var(--ar-bg,#fff);
  --_surface:var(--ar-surface,#f6f6f8);
  --_border:var(--ar-border,#e3e3e8);
  --_text:var(--ar-text,#1c1c21);
  --_muted:var(--ar-muted,#5f6170);
  --_radius:var(--ar-radius,10px);
  --_overlay:rgba(10,10,14,.72);
  display:block;font-family:var(--_font);color:var(--_text);line-height:1.5;box-sizing:border-box
}
:host([hidden]){display:none!important}
:host([theme=dark]){${DARK_TOKENS}}
@media (prefers-color-scheme:dark){:host([theme=auto]){${DARK_TOKENS}}}
*,*::before,*::after{box-sizing:inherit}
[hidden]{display:none!important}
button,input,select,textarea{font:inherit;color:inherit}
button{cursor:pointer}
:focus-visible{outline:2px solid var(--_accent);outline-offset:2px}
.ar-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.ar-stars{position:relative;display:inline-flex;vertical-align:middle;line-height:0;direction:ltr;width:max-content}
.ar-stars-empty{display:inline-flex;color:var(--_star-empty)}
.ar-stars-fill{position:absolute;inset:0 auto 0 0;display:inline-flex;overflow:hidden;color:var(--_star);white-space:nowrap}
.ar-stars svg{flex:none}
.ar-btn{display:inline-flex;align-items:center;justify-content:center;gap:.4em;min-height:40px;padding:.5em 1.1em;border-radius:var(--_radius);border:1px solid var(--_border);background:var(--_bg);font-weight:600}
.ar-btn:hover{border-color:var(--_text)}
.ar-btn-primary{background:var(--_accent);border-color:var(--_accent);color:var(--_accent-text)}
.ar-btn-primary:hover{filter:brightness(1.08);border-color:var(--_accent)}
.ar-btn:disabled,.ar-btn[aria-disabled=true]{opacity:.55;cursor:default}
.ar-flip{transform:scaleX(-1)}
.ar-turn{transform:rotate(180deg)}
.ar-icon-btn{display:inline-grid;place-items:center;width:40px;height:40px;border-radius:999px;border:1px solid var(--_border);background:var(--_bg)}
.ar-muted{color:var(--_muted)}
.ar-num{font-variant-numeric:tabular-nums}
.ar-badges{display:inline-flex;flex-wrap:wrap;gap:.3rem}
.ar-badge{display:inline-flex;align-items:center;gap:.25em;padding:.05rem .5rem;border-radius:999px;font-size:.75rem;font-weight:600;line-height:1.6;border:1px solid currentColor;overflow-wrap:anywhere}
.ar-badge-verified{border-color:var(--_accent)}
.ar-badge-insider,.ar-badge-incentive{color:var(--_text);background:var(--_surface);border-color:var(--_border)}
.ar-error,.ar-empty{padding:1rem;border-radius:var(--_radius);background:var(--_surface);color:var(--_muted);margin:0}
.ar-skeleton{height:6rem;border-radius:var(--_radius);background:linear-gradient(90deg,var(--_surface),var(--_border),var(--_surface));background-size:200% 100%;animation:ar-pulse 1.4s ease infinite}
@keyframes ar-pulse{to{background-position:-200% 0}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
`;

export const SUMMARY_CSS = `
.ar-head{display:grid;grid-template-columns:auto minmax(0,1fr);gap:1.25rem 2.5rem;align-items:center;padding:1.25rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-sum{display:flex;align-items:center;gap:.75rem}
.ar-avg{font-size:2.5rem;font-weight:700;line-height:1}
.ar-sum-meta{display:grid;gap:.15rem}
.ar-hist{display:grid;gap:.35rem;margin:0;padding:0;list-style:none}
.ar-hrow{display:grid;grid-template-columns:4.5rem minmax(0,1fr) 2.5rem;gap:.6rem;align-items:center;font-size:.85rem}
.ar-bar{height:8px;border-radius:99px;background:var(--_surface);overflow:hidden}
.ar-bar>span{display:block;height:100%;background:var(--_star)}
@media (max-width:600px){.ar-head{grid-template-columns:minmax(0,1fr);padding:1rem}}
`;

export const ALL_REVIEWS_CSS = `
.ar-all{display:grid;gap:1rem}
.ar-h{margin:0;font-size:1.5rem}
.ar-filters,.ar-sort{min-width:0}
.ar-filters{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between}
.ar-chip{min-height:36px;padding:.3rem .9rem;border:1px solid var(--_border);border-radius:999px;background:var(--_bg)}
.ar-chip[aria-pressed=true]{background:var(--_accent);border-color:var(--_accent);color:var(--_accent-text)}
.ar-sort{min-height:36px;padding:.3rem .6rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,420px),1fr));gap:.75rem}
.ar-list>.ar-empty,.ar-list>.ar-error{grid-column:1/-1}
.ar-more{display:flex;justify-content:center}
@media (max-width:600px){.ar-h{font-size:1.25rem}}
`;

export const CARD_CSS = `
.ar-card{display:grid;gap:.55rem;padding:1.1rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg);min-width:0}
.ar-card-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:.35rem .6rem}
.ar-card-author{font-weight:600}
.ar-card-date{margin-left:auto;font-size:.8rem;color:var(--_muted)}
.ar-card-profile{font-size:.8rem;color:var(--_muted);margin:0}
.ar-card-title{margin:0;font-size:1rem;font-weight:650}
.ar-card-body{margin:0;white-space:pre-line;overflow-wrap:anywhere}
.ar-card.ar-compact .ar-card-body{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden}
.ar-card-product{font-size:.8rem;color:var(--_muted)}
.ar-card-product a{color:inherit}
.ar-thumbs{display:flex;flex-wrap:wrap;gap:.4rem}
.ar-thumb{position:relative;width:72px;height:72px;padding:0;border:1px solid var(--_border);border-radius:calc(var(--_radius) - 4px);overflow:hidden;background:var(--_surface)}
.ar-thumb img{width:100%;height:100%;object-fit:cover;display:block}
.ar-thumb-play{position:absolute;inset:0;display:grid;place-items:center;color:#fff;background:rgba(0,0,0,.28)}
.ar-reply{margin:0;padding:.6rem .8rem;border-left:3px solid var(--_accent);background:var(--_surface);border-radius:0 calc(var(--_radius) - 4px) calc(var(--_radius) - 4px) 0;font-size:.92rem}
.ar-reply strong{display:block;font-size:.8rem}
.ar-card-foot{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;font-size:.82rem;color:var(--_muted)}
.ar-vote{display:inline-flex;align-items:center;gap:.3rem;min-height:32px;padding:.15rem .6rem;border:1px solid var(--_border);border-radius:999px;background:var(--_bg);color:var(--_muted)}
.ar-vote[aria-pressed=true]{color:var(--_accent);border-color:var(--_accent)}
.ar-vote[aria-disabled=true]{opacity:.55;cursor:default}
.ar-link{border:0;background:none;padding:.25rem;color:var(--_muted);text-decoration:underline;font-size:.8rem}
.ar-report{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;width:100%}
summary{cursor:pointer;min-height:32px}
summary .ar-badges{vertical-align:top;max-width:calc(100% - 1.2em)}
details{flex:auto}
details p{margin:.4rem 0;font-size:.875rem}
.ar-card-tl{display:flex;flex-wrap:wrap;align-items:center;gap:0 .4rem;font-size:.8rem;color:var(--_muted);margin:0}
.ar-report select{min-height:32px;border:1px solid var(--_border);border-radius:6px;background:var(--_bg)}
`;

export const CAROUSEL_CSS = `
.ar-car{display:grid;gap:.75rem}
.ar-top{display:flex;align-items:center;gap:.75rem}
.ar-h{margin:0;font-size:1.25rem}
.ar-nav{display:flex;gap:.4rem;margin-inline-start:auto}
.ar-track{display:flex;gap:1rem;overflow-x:auto;scroll-behavior:smooth;scroll-snap-type:x mandatory;scroll-padding-inline:2px;overscroll-behavior-x:contain;scrollbar-width:none;padding:2px}
.ar-track::-webkit-scrollbar{display:none}
.ar-slide{flex:0 0 calc((100% + 1rem) / var(--pv) - 1rem);min-width:0;display:grid;scroll-snap-align:start}
.ar-icon-btn:disabled{opacity:.4;cursor:default}
`;

export const LIGHTBOX_CSS = `
:host{display:contents}
.ar-lb{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:clamp(0px,3vw,32px);background:var(--_overlay)}
.ar-lb-panel{position:relative;display:grid;grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr);width:min(1100px,100%);max-height:100%;overflow:hidden;border-radius:var(--_radius);background:var(--_bg);color:var(--_text)}
.ar-lb-stage{position:relative;display:grid;place-items:center;min-height:320px;background:#000}
.ar-lb-stage img,.ar-lb-stage video{display:block;max-width:100%;max-height:min(82vh,820px);object-fit:contain}
.ar-lb-c{display:contents}
.ar-lb-stage p{margin:2rem 56px;overflow-wrap:anywhere}
.ar-lb-side{display:grid;align-content:start;gap:.6rem;padding:1.25rem;overflow:auto;max-height:min(86vh,860px)}
.ar-lb-close{position:absolute;top:.6rem;right:.6rem;z-index:2}
.ar-lb-nav{position:absolute;top:50%;transform:translateY(-50%);z-index:1;background:rgba(255,255,255,.92);color:#111;border:0}
.ar-lb-prev{left:.6rem}.ar-lb-next{right:.6rem}
.ar-lb-count{font-size:.8rem;color:var(--_muted)}
.ar-lb-head{display:flex;flex-wrap:wrap;gap:.4rem .6rem;align-items:center}
.ar-lb-body{margin:0;white-space:pre-line;overflow-wrap:anywhere}
.ar-lb-title{margin:0;font-size:1.05rem}
.ar-lb-product a{color:var(--_accent)}
@media (max-width:760px){
  .ar-lb{padding:0;place-items:stretch}
  .ar-lb-panel{grid-template-columns:1fr;grid-template-rows:auto 1fr;border-radius:0;height:100%}
  .ar-lb-stage{min-height:0}
  .ar-lb-stage img,.ar-lb-stage video{max-height:56vh}
  .ar-lb-side{max-height:none}
}
`;

export const QA_CSS = `
.ar-qa{display:grid;gap:1rem}
.ar-q{display:grid;gap:.4rem;padding:1rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-q h3{margin:0;font-size:1rem}
.ar-q p{margin:0;overflow-wrap:anywhere;white-space:pre-line}
.ar-ans{display:grid;gap:.2rem;padding:.6rem .8rem;border-inline-start:3px solid var(--_border);background:var(--_surface)}
.ar-ans-head{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem}
.ar-ask{display:grid;gap:.9rem;padding:1rem;border:1px solid var(--_border);border-radius:var(--_radius)}
`;

export const FLOATING_TAB_CSS = `
.ar-tab{position:fixed;top:50%;z-index:2147482000;display:inline-flex;align-items:center;gap:.4rem;padding:.9rem .55rem;border:0;background:var(--_accent);color:var(--_accent-text);font-weight:600;writing-mode:vertical-rl;box-shadow:0 2px 10px var(--_overlay);transform:translateY(-50%)}
.ar-tab[data-side=right]{right:0;border-radius:var(--_radius) 0 0 var(--_radius)}
.ar-tab[data-side=left]{left:0;border-radius:0 var(--_radius) var(--_radius) 0}
.ar-scrim{position:fixed;inset:0;z-index:2147482900;background:var(--_overlay)}
.ar-drawer{position:absolute;top:0;bottom:0;display:flex;flex-direction:column;width:min(440px,100%);background:var(--_bg);color:var(--_text);box-shadow:0 0 24px var(--_overlay);animation:ar-in .22s ease}
.ar-drawer[data-side=right]{right:0}
.ar-drawer[data-side=left]{left:0;--from:-100%}
@keyframes ar-in{from{transform:translateX(var(--from,100%))}}
.ar-dhead{display:flex;align-items:center;gap:.75rem;padding:1rem 1.1rem;border-bottom:1px solid var(--_border)}
.ar-dhead h2{margin:0;font-size:1.15rem;flex:1}
.ar-dbody{flex:1;overflow:auto;display:grid;align-content:start;gap:.75rem;padding:1rem}
.ar-dlist{display:grid;gap:.75rem}
.ar-more{display:flex;justify-content:center}
@media (max-width:599px){
  .ar-tab{top:auto;bottom:1rem;transform:none;writing-mode:horizontal-tb;padding:.55rem 1rem;border-radius:999px}
  .ar-tab[data-side=right]{right:.75rem}
  .ar-tab[data-side=left]{left:.75rem}
}
`;

export const REVIEWS_CSS = `
.ar-hub{display:grid;gap:1.25rem;overflow-wrap:anywhere}
.ar-hrow,.ar-orow{min-height:32px;padding:0 .3rem;border:1px solid transparent;border-radius:6px;background:none;text-align:start}
.ar-orow:disabled{cursor:default;opacity:.6}
.ar-hrow:hover,.ar-orow:hover{background:var(--_surface)}
.ar-hrow[aria-pressed=true],.ar-orow[aria-pressed=true]{border-color:var(--_accent);background:var(--_surface)}
.ar-orow{display:grid;width:100%;grid-template-columns:minmax(5rem,9rem) 1fr 2.4rem;align-items:center;gap:.6rem}
.ar-bar,.ar-track{position:relative;display:block;border:1px solid var(--_border)}
.ar-track{height:8px;border-radius:99px;background:var(--_surface)}
.ar-orow .ar-bar>span{background:var(--_accent)}
.ar-pill{display:flex;flex-wrap:wrap;gap:.3rem .8rem;align-items:center;padding:.6rem .9rem;border-radius:var(--_radius);background:var(--_surface);margin:0}
.ar-card-ai,.ar-attr{display:grid;gap:.6rem;padding:1rem;border:1px solid var(--_border);border-radius:var(--_radius);background:var(--_bg)}
.ar-hub h2,.ar-hub h3.ar-h{margin:0;font-size:1.05rem}
.ar-hub p{margin:0}
.ar-pills{display:flex;flex-wrap:wrap;gap:.4rem;list-style:none;margin:0;padding:0}
.ar-pills .ar-badge{background:var(--_surface);border-color:var(--_border);color:var(--_text)}
.ar-attrs{display:grid;gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr))}
.ar-scale{display:grid;grid-template-columns:1fr auto;align-items:center;gap:.6rem}
.ar-track>span{position:absolute;top:50%;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;background:var(--_accent);border:2px solid var(--_bg)}
.ar-strip{display:flex;gap:.5rem;overflow-x:auto;padding-bottom:.3rem;scroll-snap-type:x proximity}
.ar-strip .ar-thumb{flex:none;width:96px;height:96px;scroll-snap-align:start}
.ar-tools{display:grid;gap:.6rem}
.ar-in{width:100%;min-height:40px;padding:.5rem .7rem;border:1px solid var(--_border);border-radius:calc(var(--_radius) - 2px);background:var(--_bg)}
.ar-hint{font-size:.82rem}
.ar-hint:empty{position:absolute}
.ar-row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.ar-row .ar-in{flex:1 1 200px;width:auto;min-width:0}
.ar-chips{display:flex;flex-wrap:wrap;gap:.4rem;flex:1}
.ar-chip{display:inline-flex;align-items:center;gap:.35em;min-height:36px;padding:.2rem .8rem;border:1px solid var(--_border);border-radius:99px;background:var(--_bg)}
.ar-chip[aria-pressed=true],.ar-chip-x{border-color:var(--_accent);background:var(--_surface)}
.ar-tabs{display:flex;gap:.25rem;border-bottom:1px solid var(--_border);overflow-x:auto}
.ar-tab{min-height:44px;padding:.4rem 1rem;border:0;border-bottom:3px solid transparent;background:none;font-weight:600;color:var(--_muted);white-space:nowrap}
.ar-tab[aria-selected=true]{color:var(--_text);border-bottom-color:var(--_accent)}
.ar-list{display:grid;gap:.8rem}
[part=load-more]{justify-self:center}
`;

export const STAR_BADGE_CSS = `
:host{display:inline-block}
.ar-sb{display:inline-flex;align-items:center;gap:.4em;padding:0;border:0;background:none;color:inherit;font:inherit;line-height:1.3;text-decoration:none}
a.ar-sb:hover,button.ar-sb:hover{text-decoration:underline}
`;

// Let the aspect ratio set a minimum size. A long disclosure must be able to grow the tile.
export const UGC_GALLERY_CSS = `
.ar-ugc{--n:4;display:grid;gap:.75rem}
.ar-ugc[data-c="2"]{--n:2}
.ar-ugc[data-c="3"]{--n:3}
.ar-ugc[data-c="4"]{--n:4}
.ar-ugc[data-c="5"]{--n:5}
.ar-ugc[data-c="6"]{--n:6}
@media (max-width:900px){.ar-ugc[data-c="4"],.ar-ugc[data-c="5"],.ar-ugc[data-c="6"]{--n:3}}
@media (max-width:600px){.ar-ugc[data-c]{--n:2}}
.ar-h{margin:0;font-size:1.25rem}
.ar-wall{display:grid;grid-template-columns:repeat(var(--n),minmax(0,1fr));gap:.5rem}
.ar-masonry{display:block;column-count:var(--n);column-gap:.5rem}
.ar-tile{position:relative;display:grid;align-items:end;width:100%;padding:0;border:0;border-radius:calc(var(--_radius) - 2px);overflow:hidden;background:var(--_surface);color:#fff;text-align:start}
.ar-tile:before{content:"";grid-area:1/1;aspect-ratio:var(--ratio,1)}
.ar-masonry .ar-tile{margin-bottom:.5rem;break-inside:avoid}
.ar-tile img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;transition:transform .2s}
.ar-tile:hover img{transform:scale(1.04)}
.ar-play{position:absolute;top:.5rem;right:.5rem;display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:var(--_overlay)}
.ar-ov{position:relative;display:grid;grid-area:1/1;gap:.2rem;margin-top:5rem;padding:3rem .6rem .5rem;background:linear-gradient(transparent,var(--_overlay) 3rem);font-size:.8rem}
.ar-who{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ar-ov .ar-badge{background:var(--_bg);color:var(--_text);border-color:var(--_border);line-height:1.3}
.ar-more{display:flex;justify-content:center}
`;
