// The small subset of Contentful rich text this app uses: paragraphs with bold, italic and links.

type Mark = { type: 'bold' | 'italic' };
export type RtText = { nodeType: 'text'; value: string; marks: Mark[]; data: object };
export type RtInline = RtText | { nodeType: 'hyperlink'; data: { uri: string }; content: RtText[] };
export type RtDocument = {
  nodeType: 'document';
  data: object;
  content: { nodeType: 'paragraph'; data: object; content: RtInline[] }[];
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function textHtml(t: RtText): string {
  return t.marks.reduce((html, m) => (m.type === 'bold' ? `<strong>${html}</strong>` : `<em>${html}</em>`), esc(t.value));
}

export function toHtml(doc: RtDocument): string {
  return doc.content.map((p) => `<p>${p.content.map((n) => (n.nodeType === 'text'
    ? textHtml(n)
    : `<a href="${esc(n.data.uri)}">${n.content.map(textHtml).join('')}</a>`)).join('')}</p>`).join('');
}

/** HTML from this app's own data → rich text (the mock CMS stores bodies this way). */
export function toDocument(html: string): RtDocument {
  const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1]);
  return {
    nodeType: 'document',
    data: {},
    content: paragraphs.map((p) => ({
      nodeType: 'paragraph',
      data: {},
      content: [...p.matchAll(/<(strong|em)>([\s\S]*?)<\/\1>|([^<]+)/g)].map((m): RtText => ({
        nodeType: 'text',
        value: unesc(m[2] ?? m[3]),
        marks: m[1] ? [{ type: m[1] === 'strong' ? 'bold' : 'italic' }] : [],
        data: {},
      })),
    })),
  };
}
