"""Draws the LeanTab logo at 1024px and saves icon sizes. Run: python make_logo.py"""
from PIL import Image, ImageDraw
INK, PAPER, MINT = (14, 21, 37, 255), (244, 241, 234, 255), (16, 185, 129, 255)
S = 1024
def u(v): return int(v * S / 128)
im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle([0, 0, S - 1, S - 1], radius=u(28), fill=INK)
d.rounded_rectangle([u(18), u(26), u(110), u(102)], radius=u(10), fill=PAPER)   # browser window
d.rectangle([u(18), u(42), u(110), u(44)], fill=(14, 21, 37, 40))                # under the top bar
for i, c in enumerate(((239, 99, 81, 255), (245, 181, 66, 255), MINT)):           # window dots
    x = u(29 + i * 9)
    d.ellipse([x - u(3), u(34) - u(3), x + u(3), u(34) + u(3)], fill=c)
d.rounded_rectangle([u(30), u(55), u(96), u(64)], radius=u(4.5), fill=MINT)       # lean text lines,
d.rounded_rectangle([u(30), u(71), u(78), u(80)], radius=u(4.5), fill=(14, 21, 37, 215))  # each shorter
d.rounded_rectangle([u(30), u(87), u(58), u(93)], radius=u(3), fill=(14, 21, 37, 110))
im.save("logo1024.png")
for s in (16, 32, 48, 128):
    im.resize((s, s), Image.LANCZOS).save("icon%d.png" % s)
