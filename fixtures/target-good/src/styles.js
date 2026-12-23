// Стилі цілі описані даними й збираються в CSS (інша технологія джерела, той самий вигляд).
const rule = (sel, decl) => `${sel}{${Object.entries(decl).map(([k, v]) => `${k}:${v}`).join(';')}}`;
export const MOBILE_MAX = 768;
export const css = [
  rule('body', { margin: '0', font: '16px/1.5 Arial,sans-serif', color: '#222' }),
  rule('header', { display: 'flex', 'align-items': 'center', 'justify-content': 'space-between', padding: '16px 24px', background: '#0b5', color: '#fff' }),
  rule('h1', { margin: '0', 'font-size': '24px', 'margin-right': 'auto' }),
  rule('.logo', { 'margin-right': '12px' }),
  rule('.menu-btn', { display: 'none', padding: '8px 14px', border: '0', 'border-radius': '4px', background: '#083', color: '#fff', font: 'inherit' }),
  rule('nav a', { color: '#fff', 'margin-left': '16px', 'text-decoration': 'none' }),
  rule('main', { padding: '24px' }),
  rule('table', { 'border-collapse': 'collapse', width: '100%' }),
  rule('th,td', { border: '1px solid #ccc', padding: '8px', 'text-align': 'left' }),
  rule('.cta', { display: 'inline-block', 'margin-top': '16px', padding: '10px 20px', background: '#0b5', color: '#fff', 'border-radius': '4px', 'text-decoration': 'none' }),
  rule('.note', { color: '#666', 'font-size': '14px' }),
  `@media (max-width:${MOBILE_MAX}px){${[
    rule('.menu-btn', { display: 'block' }),
    rule('header', { 'flex-wrap': 'wrap' }),
    rule('nav', { display: 'none', 'flex-direction': 'column', width: '100%', 'padding-top': '12px' }),
    rule('nav a', { margin: '6px 0' }),
    rule('nav.open', { display: 'flex' }),
  ].join('')}}`,
].join('\n');
