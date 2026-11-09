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
from PIL import Image, ImageDraw, ImageFilter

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


def make_logos():
    full = crop(A, bbox(A))
    mark = crop(A[:MARK_BOTTOM + 8], bbox(A, MARK_BOTTOM))  # never reaches the wordmark, which starts about row 434
    for name, a in (('logo', full), ('mark', mark)):
        save(la(a, DARK_INK), f'{name}-on-light.png')
        save(la(a, LIGHT_INK), f'{name}-on-dark.png')


SRC_STROKE = 11   # median line width of the original at full size, in pixels

# The herd never reads at 16 px, so the icons use one horse's head and a short neck, cut from the original (pixel boxes in the
# 1408 x 768 image: left, top, right, bottom). B is the right-most horse, which has no other line crossing it.
HEADS = {'A': (826, 190, 888, 300), 'B': (908, 230, 992, 324), 'C': (872, 262, 926, 345)}
HEAD = __import__('os').environ.get('HEAD', 'B')


def clean(art):
    """Binarise the head, close hairline gaps so the dilation below gives solid, even strokes."""
    img = Image.fromarray(((art > 110) * 255).astype(np.uint8))
    return img.filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5))


def icon(size, rounded, fill=0.9, ink=LIGHT_INK, bg=ICON_BG, head=None):
    """One horse's head, thickened so it reads at tab size: a solid (optionally rounded) square with the head centred in it.

    The original's lines are about 11 px wide at full size, which vanishes at 16 px, so the art is dilated first by an amount that
    makes the final line about 8.5 percent of the icon size (at least 1.5 px)."""
    x0, y0, x1, y1 = HEADS[head or HEAD]
    img = clean(A[y0:y1, x0:x1])
    scale = min(size * fill / img.size[0], size * fill / img.size[1])
    stroke = max(1.5, size * 0.085)
    r = max(0, round((stroke / scale - SRC_STROKE) / 2))
    if r:
        img = img.filter(ImageFilter.MaxFilter(2 * r + 1))
    img = img.resize((max(1, round(img.size[0] * scale)), max(1, round(img.size[1] * scale))), Image.LANCZOS)
    canvas = Image.new('RGBA', (size, size), bg + (255,))
    layer = Image.new('RGBA', img.size, ink + (0,))
    layer.putalpha(img)
    canvas.alpha_composite(layer, ((size - img.size[0]) // 2, (size - img.size[1]) // 2))
    if rounded:
        mask = Image.new('L', (size * 4, size * 4), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, size * 4 - 1, size * 4 - 1), radius=int(size * 4 * 0.2), fill=255)
        canvas.putalpha(mask.resize((size, size), Image.LANCZOS))
        return canvas
    return canvas.convert('RGB')


if __name__ == '__main__':
    make_logos()
    icons = {n: icon(n, True) for n in (16, 32, 48, 192)}
    for n, im in icons.items():
        save(im, f'favicon-{n}.png')
    for n in (16, 32, 48):  # dark head on a light square, for browsers in dark mode (the page links these with a media query)
        save(icon(n, True, ink=DARK_INK, bg=(244, 245, 247)), f'favicon-light-{n}.png')
    save(icon(180, False), 'apple-touch-icon.png')
    icons[48].save(OUT / 'favicon.ico', format='ICO', sizes=[(16, 16), (32, 32), (48, 48)], append_images=[icons[16], icons[32]])
    print(f"favicon.ico                  {(OUT / 'favicon.ico').stat().st_size / 1024:.1f} KB")
