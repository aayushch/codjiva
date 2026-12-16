import { describe, expect, it } from 'vitest';
import { MarkRepaint } from './mark-repaint';

// A stand-in for the element of a line. `MarkRepaint` only sets its
// background picture.
const line = () => ({ style: { backgroundImage: '' } }) as HTMLElement;
const pictureOf = (row: HTMLElement) => row.style.backgroundImage;
const word = { column: 4, endColumn: 11 };

describe('MarkRepaint', () => {
  it('repaints a line that gets a mark, and no other line', () => {
    const marks = new MarkRepaint();
    const marked = line();
    const other = line();
    marks.add(marked, 'find-match', word);
    marks.repaint();
    expect(pictureOf(marked)).toContain('transparent');
    expect(pictureOf(other)).toBe('');
  });

  it('repaints a line that loses its marks', () => {
    const marks = new MarkRepaint();
    const row = line();
    marks.add(row, 'find-match', word);
    marks.repaint();
    const before = pictureOf(row);
    marks.repaint();
    expect(pictureOf(row)).not.toBe(before);
  });

  it('leaves a line alone while its marks stay the same', () => {
    const marks = new MarkRepaint();
    const same = line();
    const changing = line();
    marks.add(same, 'nav-use', word);
    marks.repaint();
    const before = pictureOf(same);
    marks.add(same, 'nav-use', word);
    marks.add(changing, 'nav-link', word);
    marks.repaint();
    expect(pictureOf(same)).toBe(before);
    expect(pictureOf(changing)).not.toBe('');
  });

  it('repaints a line when a mark covers other columns or has another name', () => {
    const marks = new MarkRepaint();
    const row = line();
    const pictures = new Set<string>();
    const show = (name: string, endColumn: number) => {
      marks.add(row, name, { column: 4, endColumn });
      marks.repaint();
      pictures.add(pictureOf(row));
    };
    show('find-match', 8);
    show('find-match', 11);
    show('find-current', 11);
    expect(pictures.size).toBe(3);
  });

  it('gives a line a new picture each time its marks change', () => {
    const marks = new MarkRepaint();
    const row = line();
    const pictures: string[] = [];
    for (let i = 0; i < 3; i++) {
      marks.add(row, 'find-match', word);
      marks.repaint();
      pictures.push(pictureOf(row));
      marks.repaint();
      pictures.push(pictureOf(row));
    }
    expect(new Set(pictures).size).toBe(6);
  });
});
