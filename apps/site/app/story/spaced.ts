/* Letter spacing on a canvas. Not every browser has it there, so each letter is put in its place. */

export const spacedWidth = (g: CanvasRenderingContext2D, text: string, spacing: number) =>
  g.measureText(text).width + text.length * spacing;

export function writeSpaced(g: CanvasRenderingContext2D, text: string, x: number, y: number, spacing: number) {
  for (let n = 0; n < text.length; n++)
    g.fillText(text[n], x + spacedWidth(g, text.slice(0, n), spacing), y);
}
