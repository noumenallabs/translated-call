/*
 * 1080×1350 PNG product cards to paste into the chat (SPEC §9.2): photo if there is one,
 * name, price, colour and length. No store name, links, QR codes or phone numbers.
 */

const CARD_WIDTH = 1080;
const CARD_HEIGHT = 1350;
const MARGIN = 72;
const FONT = '"Segoe UI", "Nirmala UI", "Noto Sans", system-ui, sans-serif';

export function formatINR(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return `₹${amount ?? ''}`;
  return `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(num)}`;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function wrapText(ctx, text, maxWidth, maxLines) {
  const lines = [];
  let line = '';
  for (const word of String(text || '').trim().split(/\s+/)) {
    const candidate = line ? `${line} ${word}` : word;
    if (!line || ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
    }
  }
  lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] += '…';
  }
  return lines;
}

export async function renderProductCardCanvas(product) {
  const canvas = document.createElement('canvas');
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext('2d');
  const contentWidth = CARD_WIDTH - MARGIN * 2;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  let y = 420; // text sits mid-card when there is no photo
  if (product.photoUrl) {
    try {
      const img = await loadImage(product.photoUrl);
      const h = 760;
      const scale = Math.max(contentWidth / img.width, h / img.height);
      const sw = contentWidth / scale;
      const sh = h / scale;
      ctx.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, MARGIN, MARGIN, contentWidth, h);
      y = MARGIN + h + 56;
    } catch {
      // No photo: the text layout still works.
    }
  }

  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#1f2937';
  ctx.font = `600 56px ${FONT}`;
  for (const line of wrapText(ctx, product.name, contentWidth, 2)) {
    ctx.fillText(line, CARD_WIDTH / 2, y);
    y += 74;
  }

  ctx.fillStyle = '#111827';
  ctx.font = `700 96px ${FONT}`;
  ctx.fillText(formatINR(product.price), CARD_WIDTH / 2, y + 24);
  y += 164;

  ctx.fillStyle = '#4b5563';
  ctx.font = `400 40px ${FONT}`;
  const details = [product.color, product.length].filter(Boolean).join('  •  ');
  for (const line of details ? wrapText(ctx, details, contentWidth, 2) : []) {
    ctx.fillText(line, CARD_WIDTH / 2, y);
    y += 54;
  }

  return canvas;
}

export async function renderProductCardBlob(product) {
  const canvas = await renderProductCardCanvas(product);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('PNG blob creation failed'));
    }, 'image/png');
  });
}

export async function copyCardImageToClipboard(blob) {
  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    throw new Error('clipboard_image_unsupported');
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

export function downloadCardBlob(blob, product) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeId = String(product.id || 'product').replace(/[^a-zA-Z0-9_-]/g, '');
  a.href = url;
  a.download = `${safeId}-card.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
