// Contentful rich text (JSON) → HTML, for the nodes marketing content uses.
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MARKS = { bold: 'strong', italic: 'em', underline: 'u', code: 'code', superscript: 'sup', subscript: 'sub' };
const BLOCKS = {
  paragraph: 'p', 'heading-1': 'h1', 'heading-2': 'h2', 'heading-3': 'h3', 'heading-4': 'h4', 'heading-5': 'h5', 'heading-6': 'h6',
  'unordered-list': 'ul', 'ordered-list': 'ol', 'list-item': 'li', blockquote: 'blockquote',
};

export function richTextToHtml(node) {
  if (!node) return '';
  if (node.nodeType === 'text') {
    return (node.marks ?? []).reduce((html, m) => (MARKS[m.type] ? `<${MARKS[m.type]}>${html}</${MARKS[m.type]}>` : html), esc(node.value));
  }
  const inner = (node.content ?? []).map(richTextToHtml).join('');
  if (node.nodeType === 'document') return inner;
  if (node.nodeType === 'hr') return '<hr>';
  if (node.nodeType === 'hyperlink') return `<a href="${esc(node.data?.uri ?? '')}">${inner}</a>`;
  const tag = BLOCKS[node.nodeType];
  return tag ? `<${tag}>${inner}</${tag}>` : inner; // embedded entries/assets: their text only
}
