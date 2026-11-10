# SPDX-License-Identifier: Apache-2.0
"""Build the Tropilla logo and icon assets in web/assets/ from the original artwork.

Needs Pillow and numpy (not runtime dependencies of the hub):
    python3 -m pip install pillow numpy
    python3 tools/make-logo.py docs/assets/tropilla-logo-original.jpg

The original is flat teal art on an off-white background. Colour distance to the background (measured as luminance) becomes alpha with
the ink colour fixed, so the same drawing works on any background: the product teal for light themes and a lighter teal for dark
themes. The favicon is cut from the same artwork: the rider and horse, solid, centred in a teal square.
"""
import os
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else 'docs/assets/tropilla-logo-original.jpg')
OUT = Path(__file__).resolve().parent.parent / 'web' / 'assets'
OUT.mkdir(parents=True, exist_ok=True)

BG_LUM = 248.0      # the off-white paper
INK_LUM = 76.0      # the teal's luminance (mean of its RGB channels)
TEAL = (15, 107, 105)          # #0f6b69: the product colour, ink on light backgrounds (6.3:1 against white)
TEAL_LIGHT = (94, 207, 196)    # #5ecfc4: ink on dark backgrounds (more than 10:1 against the dark surface)
PAPER = (250, 249, 244)        # icon art on the teal square
PAD = 24
MARK_BOTTOM = 416              # rows below this belong to the wordmark and the tagline

rgb = np.asarray(Image.open(SRC).convert('RGB')).astype(float)
lum = rgb.mean(axis=2)
alpha = np.clip((BG_LUM - lum) / (BG_LUM - INK_LUM), 0, 1)
alpha[alpha < 0.10] = 0            # the paper's grain and JPEG noise
A = (alpha * 255).round().astype(np.uint8)


def bbox(a, rows=None):
    sub = a if rows is None else a[: rows]
    ys, xs = np.where(sub > 60)
    return xs.min(), ys.min(), xs.max() + 1, ys.max() + 1


def crop(a, box, pad=PAD):
    x0, y0, x1, y1 = box
    h, w = a.shape
    return a[max(0, y0 - pad): min(h, y1 + pad), max(0, x0 - pad): min(w, x1 + pad)]


def coloured(a, ink):
    img = Image.new('RGBA', (a.shape[1], a.shape[0]), ink + (0,))
    img.putalpha(Image.fromarray(a))
    return img


def save(img, name, quantize=True):
    p = OUT / name
    out = img
    if quantize and img.mode == 'RGBA':  # flat art: a small palette keeps the file small and the edges smooth
        out = img.quantize(colors=32, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)
    out.save(p, optimize=True)
    print(f'{name:28s} {img.size[0]}x{img.size[1]}  {p.stat().st_size / 1024:.1f} KB')


def make_logos():
    full = crop(A, bbox(A))
    mark = crop(A[:MARK_BOTTOM], bbox(A, MARK_BOTTOM))  # rider, horse and the lasso graph, without the wordmark
    for name, a in (('logo', full), ('mark', mark)):
        save(coloured(a, TEAL), f'{name}-on-light.png')
        save(coloured(a, TEAL_LIGHT), f'{name}-on-dark.png')


# The favicon: pixel boxes in the 1408 x 768 artwork (left, top, right, bottom).
#   A: the rider and horse; B: the lasso that turns into a network graph; C: the whole mark.
ICON_ART = {'A': (452, 200, 668, 414), 'B': (690, 150, 962, 392), 'C': None}
ICON_CHOICE = os.environ.get('ICON_ART', 'A')


def icon(size, rounded, fill=0.9, ink=PAPER, bg=TEAL, art=None):
    """The favicon art, solid, centred in a square (rounded for tabs, plain for the apple-touch icon)."""
    box = ICON_ART[art or ICON_CHOICE]
    if box is None:
        x0, y0, x1, y1 = bbox(A, MARK_BOTTOM)
        a = A[y0:y1, x0:x1]
    else:
        a = A[box[1]: box[3], box[0]: box[2]]
        ys, xs = np.where(a > 40)
        a = a[ys.min(): ys.max() + 1, xs.min(): xs.max() + 1]
    img = Image.fromarray(((a > 110) * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.MinFilter(3))  # solid, no pinholes
    scale = min(size * fill / img.size[0], size * fill / img.size[1])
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
        save(im, f'favicon-{n}.png', quantize=False)
    for n in (16, 32, 48):  # teal art on a light square, for browsers in dark mode (the page links these with a media query)
        save(icon(n, True, ink=TEAL, bg=(244, 245, 247)), f'favicon-light-{n}.png', quantize=False)
    save(icon(180, False), 'apple-touch-icon.png', quantize=False)
    icons[48].save(OUT / 'favicon.ico', format='ICO', sizes=[(16, 16), (32, 32), (48, 48)], append_images=[icons[16], icons[32]])
    print(f"favicon.ico                  {(OUT / 'favicon.ico').stat().st_size / 1024:.1f} KB")
