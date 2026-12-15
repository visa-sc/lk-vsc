"""Картинки для Google Demand Gen (похожие аудитории, ВНЖ Испании) — 15.12.2026.
Исходник — фото первого экрана spain.visa-sc.com (img/hero-spain.webp) и логотип VSC.
Форматы Demand Gen: горизонталь 1,91:1 (1200×628), квадрат 1:1 (1200×1200),
вертикаль 4:5 (960×1200), логотип 1:1 (1200×1200).
Запуск: python3 dg_creatives.py <hero-spain.webp> <logo-1200.png>
Пишет в vscom/ads/ВНЖ Испании (Google Demand Gen)/."""
import os, sys
from PIL import Image, ImageDraw, ImageFont, ImageEnhance

HERO, LOGO = sys.argv[1], sys.argv[2]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ads", "ВНЖ Испании (Google Demand Gen)")
os.makedirs(OUT, exist_ok=True)
F = "/System/Library/Fonts/Supplemental/"
def font(size, bold=True):
    return ImageFont.truetype(F + ("Arial Bold.ttf" if bold else "Arial.ttf"), size)

src = Image.open(HERO).convert("RGB")          # 1786×881
logo = Image.open(LOGO).convert("RGBA")
SW, SH = src.size

def crop(x0, w, h_out, w_out):
    """Кусок исходника шириной w по всей высоте, приведённый к w_out×h_out."""
    box = (x0, 0, x0 + w, SH)
    im = src.crop(box).resize((w_out, h_out), Image.LANCZOS)
    return ImageEnhance.Sharpness(im).enhance(1.15)

def shade(im, top_frac):
    """Тёмная подложка снизу, чтобы текст читался."""
    W, H = im.size
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    y0 = int(H * (1 - top_frac))
    for y in range(y0, H):
        a = int(200 * (y - y0) / (H - y0))
        d.line([(0, y), (W, y)], fill=(10, 22, 52, a))
    return Image.alpha_composite(im.convert("RGBA"), ov)

def wrap(d, text, fnt, maxw):
    lines, cur = [], ""
    for w in text.split():
        t = (cur + " " + w).strip()
        if d.textlength(t, font=fnt) <= maxw: cur = t
        else: lines.append(cur); cur = w
    lines.append(cur)
    return lines

def with_text(im, head, sub, size):
    W, H = im.size
    im = shade(im, 0.55)
    d = ImageDraw.Draw(im)
    pad = int(W * 0.06)
    hf, sf = font(size), font(int(size * 0.46), False)
    hl = wrap(d, head, hf, W - 2 * pad)
    sl = wrap(d, sub, sf, W - 2 * pad)
    total = len(hl) * size * 1.12 + 18 + len(sl) * size * 0.6
    y = H - pad - total
    for ln in hl:
        d.text((pad, y), ln, font=hf, fill="white"); y += size * 1.12
    y += 18
    for ln in sl:
        d.text((pad, y), ln, font=sf, fill=(225, 233, 245)); y += size * 0.6
    lg = logo.resize((int(W * 0.09),) * 2, Image.LANCZOS)
    im.alpha_composite(lg, (W - pad - lg.width, pad))
    return im.convert("RGB")

def save(im, name):
    im.save(os.path.join(OUT, name), quality=92)

HEAD = "Жить в Испании больше 90 дней"
SUB = "Резиденция на 3 года для удалёнщиков, фрилансеров и предпринимателей"

# горизонталь 1,91:1 — почти весь кадр
L = crop(40, 1683, 628, 1200)
save(L, "горизонталь 1 — город и море.jpg")
save(with_text(L, HEAD, SUB, 54), "горизонталь 2 — с текстом.jpg")
save(with_text(L, "Испания для удалёнщиков, фрилансеров и ИП", "Статус на 3 года, семья вместе с вами, Шенген без счёта дней", 50), "горизонталь 3 — с текстом 2.jpg")

# квадраты 1:1
Q = [(300, "квадрат 1 — флаг и море"), (905, "квадрат 2 — башня и город"), (470, "квадрат 3 — море и крыши")]
for x, n in Q:
    save(crop(x, SH, 1200, 1200), n + ".jpg")
save(with_text(crop(300, SH, 1200, 1200), HEAD, SUB, 78), "квадрат 4 — с текстом.jpg")

# вертикаль 4:5
V = [(420, "вертикаль 1 — флаг и море"), (1081, "вертикаль 2 — башня"), (0, "вертикаль 3 — пальма и море")]
pw = int(SH * 0.8)
for x, n in V:
    save(crop(x, pw, 1200, 960), n + ".jpg")
save(with_text(crop(420, pw, 1200, 960), HEAD, SUB, 70), "вертикаль 4 — с текстом.jpg")

# логотип 1200×1200 на белом
lg = Image.new("RGB", (1200, 1200), "white")
lg.paste(logo.resize((1200, 1200), Image.LANCZOS), (0, 0), logo.resize((1200, 1200), Image.LANCZOS))
save(lg, "логотип 1x1.jpg")
print("ok", OUT)
