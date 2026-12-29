// The printed line at the bottom right of every page: quote (slanted) and name (bold), 8.5 pt Helvetica on 565 pt. Used by the browser while typing and by
// the server (src/content/service.ts), so both agree on what fits. Widths in 1/1000 of the letter size, characters 32 to 126, read from the font itself.
const SLANTED = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
const ROOM = (565 / 8.5) * 1000 - 300;      // a little air
// letters of other scripts and symbols: counted as wide as they are high, and a bit more
const width = (text, font) => [...text].reduce((a, c) => a + (font[c.codePointAt(0) - 32] ?? 1100), 0);
/** how full the line is: 1 = to the edge of the page */
export const filled = (name, quote) => (width(`${quote.trim().replace(/\s+/g, ' ')} `, SLANTED) + width(`-${name.trim().replace(/\s+/g, ' ')}`, BOLD)) / ROOM;
export const fits = (name, quote) => filled(name, quote) <= 1;
