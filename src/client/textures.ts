import { CanvasTexture, SRGBColorSpace } from 'three';

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

function canvas(width: number, height: number): CanvasRenderingContext2D {
  const created = document.createElement('canvas');
  created.width = width;
  created.height = height;
  const context = created.getContext('2d');
  if (!context) {
    throw new Error('No 2D canvas for the city textures');
  }
  return context;
}

function texture(context: CanvasRenderingContext2D): CanvasTexture {
  const made = new CanvasTexture(context.canvas);
  made.colorSpace = SRGBColorSpace;
  made.anisotropy = 4;
  return made;
}

function roundedRect(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
  context.beginPath();
  context.moveTo(x + radius, y);
  context.arcTo(x + width, y, x + width, y + height, radius);
  context.arcTo(x + width, y + height, x, y + height, radius);
  context.arcTo(x, y + height, x, y, radius);
  context.arcTo(x, y, x + width, y, radius);
  context.closePath();
}

/** A soft round glow, white in the middle and clear at the edge: tinted by the material that uses it. */
export function glowTexture(): CanvasTexture {
  const context = canvas(128, 128);
  const gradient = context.createRadialGradient(64, 64, 0, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.25, 'rgba(255,255,255,0.45)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  context.fillStyle = gradient;
  context.fillRect(0, 0, 128, 128);
  return texture(context);
}

/** The moon: a pale disc with a few darker seas, in a soft halo. */
export function moonTexture(): CanvasTexture {
  const context = canvas(512, 512);
  const halo = context.createRadialGradient(256, 256, 40, 256, 256, 256);
  halo.addColorStop(0, 'rgba(243,238,219,0.34)');
  halo.addColorStop(0.35, 'rgba(243,238,219,0.09)');
  halo.addColorStop(1, 'rgba(243,238,219,0)');
  context.fillStyle = halo;
  context.fillRect(0, 0, 512, 512);
  const disc = context.createRadialGradient(236, 236, 10, 256, 256, 62);
  disc.addColorStop(0, '#fbf7e8');
  disc.addColorStop(1, '#e6dfc4');
  context.fillStyle = disc;
  context.beginPath();
  context.arc(256, 256, 60, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = 'rgba(196,188,160,0.5)';
  for (const [x, y, r] of [
    [236, 238, 13],
    [276, 272, 8],
    [262, 226, 6],
    [238, 282, 5],
  ]) {
    context.beginPath();
    context.arc(x, y, r, 0, Math.PI * 2);
    context.fill();
  }
  return texture(context);
}

/** A rooftop sign: the building's letter in amber neon on a dark plate, and "1/2" when a letter needs two buildings. */
export function signTexture(letter: string, part: number, parts: number): CanvasTexture {
  const context = canvas(128, 128);
  roundedRect(context, 8, 8, 112, 112, 22);
  context.fillStyle = 'rgba(9,13,31,0.92)';
  context.fill();
  context.lineWidth = 5;
  context.strokeStyle = '#ffb547';
  context.shadowColor = '#ffb547';
  context.shadowBlur = 14;
  context.stroke();
  context.fillStyle = '#ffc56e';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.font = `700 76px ${FONT}`;
  context.fillText(letter, 64, parts > 1 ? 60 : 68);
  if (parts > 1) {
    context.shadowBlur = 0;
    context.font = `600 20px ${FONT}`;
    context.fillStyle = '#d9c39a';
    context.fillText(`${part}/${parts}`, 64, 104);
  }
  return texture(context);
}

/** A district's name over its street, e.g. "THE OLD TOWN" and "source/". Returns the texture and its aspect. */
export function districtTexture(name: string, folder: string): { map: CanvasTexture; aspect: number } {
  const context = canvas(1024, 192);
  context.textBaseline = 'middle';
  context.textAlign = 'right';
  context.shadowColor = 'rgba(0,0,0,0.7)';
  context.shadowBlur = 12;
  context.font = `650 64px ${FONT}`;
  context.fillStyle = '#d6dcf5';
  context.fillText(name.toUpperCase(), 1008, 70, 1000);
  context.font = `500 42px ui-monospace, Menlo, Consolas, monospace`;
  context.fillStyle = '#8c97c4';
  context.fillText(`${folder}/`, 1006, 146, 1000);
  return { map: texture(context), aspect: 1024 / 192 };
}
