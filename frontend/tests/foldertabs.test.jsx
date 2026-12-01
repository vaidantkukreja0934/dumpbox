import { describe, it, expect } from 'vitest';
import { kindOf, folderInSubtree } from '../src/ui.jsx';

describe('folderInSubtree', () => {
  it('root folder contains everything', () => {
    expect(folderInSubtree('', '')).toBe(true);
    expect(folderInSubtree('Pdfs', '')).toBe(true);
    expect(folderInSubtree('Pdfs/Bio Pdfs', '')).toBe(true);
    expect(folderInSubtree(null, '')).toBe(true);
    expect(folderInSubtree(undefined, '')).toBe(true);
  });

  it('exact folder matches at depth 0', () => {
    expect(folderInSubtree('Pdfs', 'Pdfs')).toBe(true);
    expect(folderInSubtree('', 'Pdfs')).toBe(false);
  });

  it('nested folders are included recursively', () => {
    expect(folderInSubtree('Pdfs/Bio Pdfs', 'Pdfs')).toBe(true);
    expect(folderInSubtree('Pdfs/Bio Pdfs/Ch 1', 'Pdfs')).toBe(true);
    expect(folderInSubtree('Pdfs/Bio Pdfs/Ch 1', 'Pdfs/Bio Pdfs')).toBe(true);
  });

  it('siblings and prefixes that are not folder boundaries are excluded', () => {
    expect(folderInSubtree('PdfsExtra', 'Pdfs')).toBe(false);
    expect(folderInSubtree('Pdfs/Bio Pdfs', 'Pdfs/Bio')).toBe(false);
    expect(folderInSubtree('Music', 'Pdfs')).toBe(false);
  });

  it('handles spaces and special characters in folder names', () => {
    expect(folderInSubtree('My Folder/Sub Folder', 'My Folder')).toBe(true);
    expect(folderInSubtree('A&B/C 1', 'A&B')).toBe(true);
    expect(folderInSubtree('A&B/C 1', 'A&B/C')).toBe(false);
  });
});

describe('category tab selection (recursive)', () => {
  const files = [
    { id: 1, original_name: 'root.png', mime: 'image/png', folder: '' },
    { id: 2, original_name: 'nested.png', mime: 'image/png', folder: 'Pdfs/Bio Pdfs' },
    { id: 3, original_name: 'deep.mp4', mime: 'video/mp4', folder: 'Pdfs/Bio Pdfs/Ch 1' },
    { id: 4, original_name: 'root.pdf', mime: 'application/pdf', folder: '' },
    { id: 5, original_name: 'sibling.mp3', mime: 'audio/mpeg', folder: 'Music' },
    { id: 6, original_name: 'bad.jpg', mime: 'image/png', folder: 'PdfsExtra' },
  ];

  const pick = (tab, folder) => files.filter(f => {
    const k = kindOf(f);
    const typeMatch = tab === 'photos' ? k === 'image' :
      tab === 'videos' ? k === 'video' :
      tab === 'audio' ? k === 'audio' :
      tab === 'docs' ? (k === 'pdf' || k === 'doc') : true;
    return typeMatch && folderInSubtree(f.folder, folder);
  });

  it('photos at root include nested images but not prefix-sibling folders', () => {
    const ids = pick('photos', '').map(f => f.id).sort();
    expect(ids).toEqual([1, 2, 6]); // 6: PdfsExtra is not under Pdfs but is under root
  });

  it('photos inside a folder include its subtree only', () => {
    const ids = pick('photos', 'Pdfs').map(f => f.id).sort();
    expect(ids).toEqual([2]);
  });

  it('videos at two levels of nesting are found from root', () => {
    expect(pick('videos', '').map(f => f.id)).toEqual([3]);
    expect(pick('videos', 'Pdfs/Bio Pdfs').map(f => f.id)).toEqual([3]);
  });

  it('docs tab includes PDFs and documents at all depths', () => {
    const ids = pick('docs', '').map(f => f.id).sort();
    expect(ids).toEqual([4]);
  });

  it('audio tab searches recursively', () => {
    expect(pick('audio', '').map(f => f.id)).toEqual([5]);
    expect(pick('audio', 'Music').map(f => f.id)).toEqual([5]);
  });
});
