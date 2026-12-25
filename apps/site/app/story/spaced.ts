/* Letter spacing on a canvas. Not every browser has it there, so each letter is put in its place. */

export const spacedWidth = (g: CanvasRenderingContext2D, text: string, spacing: number) =>
  g.measureText(text).width + text.length * spacing;

export function writeSpaced(g: CanvasRenderingContext2D, text: string, x: number, y: number, spacing: number) {
  // A letter ends where the text up to it ends. So it keeps its distance to the one before it.
  for (let n = 0; n < text.length; n++)
    g.fillText(text[n], x + spacedWidth(g, text.slice(0, n + 1), spacing) - spacedWidth(g, text[n], spacing), y);
}
