'use strict';
/* Project-owned, MIT-compatible HTML -> DOCX export for notes.
 * Replaces html-to-docx (which pulled in the unlicensed error@4.4.0 chain).
 * Handles the markup produced by the notes Markdown renderer: headings,
 * paragraphs, emphasis, links, lists, code, quotes, checkboxes and images. */
const { parseDocument } = require('htmlparser2');
const { Document, Packer, Paragraph, TextRun, HeadingLevel, ExternalHyperlink, ImageRun } = require('docx');

const HEADINGS = { h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2, h3: HeadingLevel.HEADING_3,
  h4: HeadingLevel.HEADING_4, h5: HeadingLevel.HEADING_5, h6: HeadingLevel.HEADING_6 };
const text = (value, style) => new TextRun({ text: value, ...style });

function imageRun(src) {
  const m = /^data:(image\/(png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(src || ''));
  if (!m) return null;
  const data = Buffer.from(m[3], 'base64');
  if (!data.length || data.length > 4 * 1024 * 1024) return null;
  return new ImageRun({ data, type: m[2] === 'jpeg' ? 'jpg' : m[2], transformation: { width: 320, height: 240 } });
}

function render(html) {
  const doc = parseDocument(String(html || ''), { decodeEntities: true });
  const paragraphs = [];
  let inline = [];
  const flush = (options = {}) => {
    if (inline.length) paragraphs.push(new Paragraph({ ...options, children: inline }));
    inline = [];
  };
  const pushText = (value, style) => { if (value) inline.push(text(value, style)); };
  const walk = (node, style = {}, listType = null) => {
    if (!node) return;
    if (node.type === 'text') { pushText(node.data, style); return; }
    if (!['tag', 'root', 'script', 'style'].includes(String(node.type))) return;
    if (node.type === 'script' || node.type === 'style') return;
    const tag = String(node.name || '').toLowerCase();
    if (tag === 'img') { const img = imageRun(node.attribs?.src); if (img) inline.push(img); else pushText(node.attribs?.alt || '', style); return; }
    if (tag === 'input') { pushText(node.attribs?.checked !== undefined ? '☑ ' : '☐ ', style); return; }
    if (tag === 'br') { inline.push(new TextRun({ break: 1 })); return; }
    if (tag === 'a') {
      const href = String(node.attribs?.href || '');
      if (/^https?:\/\//i.test(href)) {
        inline.push(new ExternalHyperlink({ link: href, children: (node.children || []).flatMap(child => {
          const saved = inline; inline = []; walk(child, style, listType); const runs = inline; inline = saved; return runs;
        }) }));
      } else walkChildren(node, style, listType);
      return;
    }
    if (tag === 'strong' || tag === 'b') return walkChildren(node, { ...style, bold: true }, listType);
    if (tag === 'em' || tag === 'i') return walkChildren(node, { ...style, italics: true }, listType);
    if (tag === 'code' || tag === 'tt') return walkChildren(node, { ...style, font: 'Courier New' }, listType);
    if (tag === 'del' || tag === 's') return walkChildren(node, { ...style, strike: true }, listType);
    if (tag === 'hr') { flush(); return; }
    if (HEADINGS[tag]) {
      flush(); walkChildren(node, style, listType); flush({ heading: HEADINGS[tag] }); return;
    }
    if (tag === 'ul' || tag === 'ol') { flush(); walkChildren(node, style, tag); flush(); return; }
    if (tag === 'li') {
      flush(); walkChildren(node, style, listType);
      flush(listType === 'ol' ? { numbering: { reference: 'notes-ordered', level: 0 } } : { bullet: { level: 0 } });
      return;
    }
    if (tag === 'pre') {
      flush(); walkChildren(node, { ...style, font: 'Courier New' }); flush(); return;
    }
    if (tag === 'blockquote') {
      flush(); walkChildren(node, { ...style, italics: true }); flush(); return;
    }
    if (tag === 'td' || tag === 'th') { walkChildren(node, style, listType); pushText('\t', style); return; }
    if (['p', 'div', 'section', 'article', 'table', 'tr', 'body', 'html', 'main'].includes(tag)) {
      flush(); walkChildren(node, style, listType); flush(); return;
    }
    walkChildren(node, style, listType);
  };
  const walkChildren = (node, style, listType) => { for (const child of node.children || []) walk(child, style, listType); };
  walk(doc, {}, null);
  flush();
  if (!paragraphs.length) paragraphs.push(new Paragraph({ children: [text('')] }));
  return new Document({
    numbering: { config: [{ reference: 'notes-ordered', levels: [{ level: 0, format: 'decimal', text: '%1.', alignment: 'left' }] }] },
    sections: [{ children: paragraphs }]
  });
}

async function buildDocx(html) { return Packer.toBuffer(render(html)); }
module.exports = { buildDocx };
