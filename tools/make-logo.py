"""Build the Remuda logo assets in web/assets/ from the original artwork.

Needs Pillow and numpy (not runtime dependencies of the hub):
    python3 -m pip install pillow numpy
    python3 tools/make-logo.py docs/assets/remuda-logo-original.jpg

The original is dark charcoal line art on an off-white background. Luminance becomes alpha, with the line colour fixed, so the
same drawing works on any background: a dark-line variant for light themes and a light-line variant for dark themes.
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else 'docs/assets/remuda-logo-original.jpg')
OUT = Path(__file__).resolve().parent.parent / 'web' / 'assets'
OUT.mkdir(parents=True, exist_ok=True)

BG_LUM = 247.0     # the off-white paper
INK_LUM = 55.0     # the darkest line pixels
DARK_INK = (38, 42, 49)      # lines for light backgrounds
LIGHT_INK = (236, 238, 241)  # lines for dark backgrounds
ICON_BG = (27, 31, 38)       # solid background for the app icons
PAD = 24
MARK_BOTTOM = 424            # rows below this belong to the wordmark and tagline

rgb = np.asarray(Image.open(SRC).convert('RGB')).astype(float)
lum = rgb.mean(axis=2)
alpha = np.clip((BG_LUM - lum) / (BG_LUM - INK_LUM), 0, 1)
alpha[alpha < 0.05] = 0            # kills the paper vignette and JPEG noise
alpha = alpha ** 0.9
A = (alpha * 255).round().astype(np.uint8)


def bbox(a, rows=None):
    sub = a if rows is None else a[: rows]
    ys, xs = np.where(sub > 12)
    return xs.min(), ys.min(), xs.max() + 1, ys.max() + 1


def crop(a, box, pad=PAD):
    x0, y0, x1, y1 = box
    h, w = a.shape
    return a[max(0, y0 - pad): min(h, y1 + pad), max(0, x0 - pad): min(w, x1 + pad)]


def la(a, ink):
    """Grey + alpha PNG with the line colour fixed (luminance of the ink)."""
    lumv = round(0.299 * ink[0] + 0.587 * ink[1] + 0.114 * ink[2])
    img = Image.new('LA', (a.shape[1], a.shape[0]), (lumv, 0))
    img.putalpha(Image.fromarray(a))
    return img


def rgba(a, ink):
    img = Image.new('RGBA', (a.shape[1], a.shape[0]), ink + (0,))
    img.putalpha(Image.fromarray(a))
    return img


def save(img, name):
    p = OUT / name
    img.save(p, optimize=True)
    print(f'{name:28s} {img.size[0]}x{img.size[1]}  {p.stat().st_size / 1024:.1f} KB')


full = crop(A, bbox(A))
mark = crop(A[:MARK_BOTTOM + 8], bbox(A, MARK_BOTTOM))  # never reaches the wordmark, which starts about row 434
for name, a in (('logo', full), ('mark', mark)):
    save(la(a, DARK_INK), f'{name}-on-light.png')
    save(la(a, LIGHT_INK), f'{name}-on-dark.png')


def icon(size, rounded, bg=ICON_BG):
    """The mark, light lines, centred on a solid (optionally rounded) square."""
    canvas = Image.new('RGBA', (size * 4, size * 4), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    r = int(size * 4 * 0.22) if rounded else 0
    d.rounded_rectangle((0, 0, size * 4 - 1, size * 4 - 1), radius=r, fill=bg + (255,))
    m = rgba(mark, LIGHT_INK)
    target_w = int(size * 4 * 0.80)
    m = m.resize((target_w, round(m.size[1] * target_w / m.size[0])), Image.LANCZOS)
    canvas.alpha_composite(m, ((size * 4 - m.size[0]) // 2, (size * 4 - m.size[1]) // 2))
    out = canvas.resize((size, size), Image.LANCZOS)
    return out if rounded else out.convert('RGB')


save(icon(32, True), 'favicon-32.png')
save(icon(192, True), 'favicon-192.png')
save(icon(180, False), 'apple-touch-icon.png')
