/*
 * Browser canvas generator for 1080×1350 PNG product cards (SPEC §9.2).
 * Layout:
 *   - Top photo/swatch area with woven silk border
 *   - Product name in Telugu (Anek Telugu, 56 px)
 *   - Price in digits with ₹ (96 px, bold)
 *   - Colour and length line (40 px)
 *   - Store name (32 px)
 *   - Strictly NO links, QR codes, or phone numbers.
 */

const CARD_WIDTH = 1080;
const CARD_HEIGHT = 1350;

const COLOR_HEX_MAP = [
  [/maroon|మెరూన్|మరూన్|मैरून/i, '#6B1C29'],
  [/rani\s*pink|రాణీ\s*పింక్|గులాబీ|pink|रानी|गुलाबी/i, '#B0255E'],
  [/gold|బంగారం|బంగారు|కనకం|zari|सुनहर|गोल्ड/i, '#B8892B'],
  [/green|ఆకుపచ్చ|పచ్చ|emerald|हरा|हरे/i, '#1D5E41'],
  [/blue|నీలం|రాయల్\s*బ్లూ|navy|नीला|नेवी/i, '#1D3E6E'],
  [/purple|వంకాయ|violet|jamun|जामुनी|बैंगनी/i, '#4F2458'],
  [/red|ఎరుపు|కెంపు|sindoor|लाल/i, '#8F1D21'],
  [/orange|నారింజ|కమలా|saffron|केसरिया|नारंगी/i, '#C2591D'],
  [/yellow|పసుపు|mustard|पीला|हल्दी/i, '#C28B1E'],
  [/teal|పీకాక్|మయూర|peacock|मोर/i, '#145B63'],
  [/ivory|cream|తెలుపు|క్రీమ్|सफेद|क्रीम/i, '#DDD2BE'],
  [/black|నలుపు|काला/i, '#2A2524'],
];

export function resolveSilkColor(product) {
  if (product.swatchColor) return product.swatchColor;
  const hay = `${product.colorTe || ''} ${product.colorHi || ''} ${product.nameHi || ''} ${product.nameTe || ''}`;
  for (const [re, hex] of COLOR_HEX_MAP) {
    if (re.test(hay)) return hex;
  }
  return '#6E1D2A';
}

export function formatINR(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return `₹${amount ?? ''}`;
  return `₹${new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(num)}`;
}

function adjustHex(hex, amount) {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  const r = Math.max(0, Math.min(255, ((num >> 16) & 255) + amount));
  const g = Math.max(0, Math.min(255, ((num >> 8) & 255) + amount));
  const b = Math.max(0, Math.min(255, (num & 255) + amount));
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`;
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

function drawRoundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function wrapText(ctx, text, maxWidth, maxLines = 2) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      line = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (line && lines.length < maxLines) {
    lines.push(line);
  }
  return lines;
}

function drawSilkSwatchArt(ctx, x, y, w, h, baseColor) {
  ctx.save();
  drawRoundRect(ctx, x, y, w, h, 28);
  ctx.clip();

  // Rich silk fold gradient
  const grad = ctx.createLinearGradient(x, y, x + w, y + h);
  grad.addColorStop(0, adjustHex(baseColor, 26));
  grad.addColorStop(0.32, baseColor);
  grad.addColorStop(0.55, adjustHex(baseColor, -26));
  grad.addColorStop(0.76, adjustHex(baseColor, 20));
  grad.addColorStop(1, adjustHex(baseColor, -34));
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, w, h);

  // Diagonal woven silk drape folds
  for (let i = 0; i < 6; i++) {
    const fx = x + (i * w) / 5.2;
    const foldGrad = ctx.createLinearGradient(fx, y, fx + 180, y + 60);
    foldGrad.addColorStop(0, 'rgba(255, 232, 175, 0)');
    foldGrad.addColorStop(0.5, 'rgba(255, 232, 175, 0.12)');
    foldGrad.addColorStop(1, 'rgba(0, 0, 0, 0.16)');
    ctx.fillStyle = foldGrad;
    ctx.beginPath();
    ctx.moveTo(fx - 120, y);
    ctx.lineTo(fx + 140, y);
    ctx.lineTo(fx + 320, y + h);
    ctx.lineTo(fx + 60, y + h);
    ctx.closePath();
    ctx.fill();
  }

  // Subtle zari temple motifs (buttis)
  ctx.fillStyle = 'rgba(232, 196, 112, 0.34)';
  const cols = 7;
  const rows = 4;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const mx = x + 90 + c * ((w - 180) / (cols - 1)) + (r % 2 === 1 ? 52 : 0);
      const my = y + 95 + r * 125;
      if (mx > x + w - 45 || my > y + h - 135) continue;
      ctx.beginPath();
      ctx.moveTo(mx, my - 13);
      ctx.lineTo(mx + 10, my);
      ctx.lineTo(mx, my + 13);
      ctx.lineTo(mx - 10, my);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.arc(mx, my, 3.2, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 239, 190, 0.55)';
      ctx.fill();
      ctx.fillStyle = 'rgba(232, 196, 112, 0.34)';
    }
  }

  // Bottom woven zari border band
  const borderH = 112;
  const by = y + h - borderH;
  const zari = ctx.createLinearGradient(x, by, x + w, by + borderH);
  zari.addColorStop(0, '#A97A28');
  zari.addColorStop(0.28, '#E4BE67');
  zari.addColorStop(0.5, '#C49438');
  zari.addColorStop(0.75, '#E9C978');
  zari.addColorStop(1, '#9E7022');
  ctx.fillStyle = zari;
  ctx.fillRect(x, by, w, borderH);

  // Delicate maroon stripe inside zari border
  ctx.fillStyle = adjustHex(baseColor, -18);
  ctx.fillRect(x, by + 18, w, 8);
  ctx.fillRect(x, by + borderH - 26, w, 8);

  // Repeating temple triangles along the top of the zari border
  ctx.fillStyle = '#D9B159';
  const step = 36;
  for (let tx = x; tx < x + w + step; tx += step) {
    ctx.beginPath();
    ctx.moveTo(tx, by + 1);
    ctx.lineTo(tx + step / 2, by - 22);
    ctx.lineTo(tx + step, by + 1);
    ctx.closePath();
    ctx.fill();
  }

  // Center sheen vignette
  const vig = ctx.createRadialGradient(x + w * 0.5, y + h * 0.38, 60, x + w * 0.5, y + h * 0.45, w * 0.65);
  vig.addColorStop(0, 'rgba(255, 250, 232, 0.08)');
  vig.addColorStop(1, 'rgba(20, 10, 8, 0.18)');
  ctx.fillStyle = vig;
  ctx.fillRect(x, y, w, h);

  ctx.restore();
}

export async function renderProductCardCanvas(product, storeName = 'Padma Silks') {
  if (document.fonts && document.fonts.ready) {
    try {
      await document.fonts.ready;
    } catch {
      // Fallback to system fonts if font loading fails
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = CARD_WIDTH;
  canvas.height = CARD_HEIGHT;
  const ctx = canvas.getContext('2d');

  // Warm ivory/parchment card ground
  const bg = ctx.createLinearGradient(0, 0, 0, CARD_HEIGHT);
  bg.addColorStop(0, '#FCF8F0');
  bg.addColorStop(1, '#F3EAE0');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  // Outer fine zari frame
  ctx.strokeStyle = '#C9A45A';
  ctx.lineWidth = 4;
  ctx.strokeRect(28, 28, CARD_WIDTH - 56, CARD_HEIGHT - 56);
  ctx.strokeStyle = 'rgba(110, 29, 42, 0.22)';
  ctx.lineWidth = 2;
  ctx.strokeRect(40, 40, CARD_WIDTH - 80, CARD_HEIGHT - 80);

  // Top photo / swatch area
  const imgX = 72;
  const imgY = 72;
  const imgW = CARD_WIDTH - 144;
  const imgH = 650;
  const baseColor = resolveSilkColor(product);

  let drewPhoto = false;
  if (product.photoUrl || product.imageUrl) {
    try {
      const img = await loadImage(product.photoUrl || product.imageUrl);
      ctx.save();
      drawRoundRect(ctx, imgX, imgY, imgW, imgH, 28);
      ctx.clip();
      const scale = Math.max(imgW / img.width, imgH / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      ctx.drawImage(img, imgX + (imgW - dw) / 2, imgY + (imgH - dh) / 2, dw, dh);
      ctx.restore();
      drewPhoto = true;
    } catch {
      drewPhoto = false;
    }
  }
  if (!drewPhoto) {
    drawSilkSwatchArt(ctx, imgX, imgY, imgW, imgH, baseColor);
  }

  // Subtle frame around photo
  ctx.strokeStyle = 'rgba(158, 116, 40, 0.45)';
  ctx.lineWidth = 3;
  drawRoundRect(ctx, imgX, imgY, imgW, imgH, 28);
  ctx.stroke();

  // Telugu product name (Anek Telugu, 56 px)
  const contentWidth = CARD_WIDTH - 144;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#241915';
  ctx.font = '700 56px "Anek Telugu", "Noto Sans Telugu", "Gautami", system-ui, sans-serif';
  const nameText = product.nameTe || product.nameHi || 'పట్టు చీర';
  const nameLines = wrapText(ctx, nameText, contentWidth, 2);
  let cursorY = 768;
  for (const line of nameLines) {
    ctx.fillText(line, CARD_WIDTH / 2, cursorY);
    cursorY += 72;
  }

  // Divider ornament
  const divY = Math.max(cursorY + 14, 922);
  ctx.strokeStyle = 'rgba(158, 116, 40, 0.45)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(CARD_WIDTH / 2 - 220, divY);
  ctx.lineTo(CARD_WIDTH / 2 - 28, divY);
  ctx.moveTo(CARD_WIDTH / 2 + 28, divY);
  ctx.lineTo(CARD_WIDTH / 2 + 220, divY);
  ctx.stroke();
  ctx.fillStyle = '#9E7428';
  ctx.beginPath();
  ctx.moveTo(CARD_WIDTH / 2, divY - 9);
  ctx.lineTo(CARD_WIDTH / 2 + 9, divY);
  ctx.lineTo(CARD_WIDTH / 2, divY + 9);
  ctx.lineTo(CARD_WIDTH / 2 - 9, divY);
  ctx.closePath();
  ctx.fill();

  // Price in digits with ₹ (96 px, bold)
  ctx.fillStyle = '#6E1D2A';
  ctx.font = '800 96px "Anek Telugu", "Noto Sans Telugu", "Segoe UI", system-ui, sans-serif';
  ctx.fillText(formatINR(product.price), CARD_WIDTH / 2, divY + 34);

  // Colour and length line (40 px)
  const metaParts = [];
  if (product.colorTe) metaParts.push(product.colorTe);
  if (product.lengthTe) metaParts.push(product.lengthTe);
  const metaLine = metaParts.join('  •  ');
  ctx.fillStyle = '#4A3C35';
  ctx.font = '500 40px "Anek Telugu", "Noto Sans Telugu", "Gautami", system-ui, sans-serif';
  ctx.fillText(metaLine, CARD_WIDTH / 2, divY + 178);

  // Store name footer (32 px) — strictly NO links, QR codes, or phone numbers
  ctx.fillStyle = '#7D5C22';
  ctx.font = '600 32px "Anek Telugu", "Noto Sans Telugu", Georgia, serif';
  ctx.fillText(storeName, CARD_WIDTH / 2, CARD_HEIGHT - 122);

  return canvas;
}

export async function renderProductCardBlob(product, storeName) {
  const canvas = await renderProductCardCanvas(product, storeName);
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
  const safeId = String(product.id || 'saree').replace(/[^a-zA-Z0-9_-]/g, '');
  a.href = url;
  a.download = `${safeId}-card.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
