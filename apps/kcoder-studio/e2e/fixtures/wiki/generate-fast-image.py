"""Create an image-only vision challenge with no text metadata."""

import hashlib
import json
from pathlib import Path
import secrets
import struct
import sys

from PIL import Image, ImageDraw, ImageFont


def main() -> None:
    output = Path(sys.argv[1])
    output.mkdir()
    token = "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(9))
    values = []
    while len(values) < 3:
        candidate = 100 + secrets.randbelow(900)
        if candidate not in values:
            values.append(candidate)
    labels = ["CEDAR", "MAPLE", "WILLOW"]
    image = Image.new("RGB", (1280, 770), "#fbfaf7")
    draw = ImageDraw.Draw(image)
    font_file = "DejaVuSansMono-Bold.ttf"
    heading = ImageFont.truetype(font_file, 58)
    text = ImageFont.truetype(font_file, 52)
    edge = "#22354a"
    draw.text((63, 45), "SYNTHETIC VISION CHECK", font=heading, fill=edge)
    draw.text((65, 145), f"CHECK-ID: {token}", font=text, fill=edge)
    draw.rectangle((60, 240, 1220, 693), outline=edge, width=5)
    draw.line((710, 242, 710, 690), fill=edge, width=5)
    for index in range(1, 4):
        y = 240 + index * 113
        draw.line((60, y, 1220, y), fill=edge, width=4)
    for index, (label, value) in enumerate(zip(["SAMPLE", *labels], ["COUNT", *map(str, values)])):
        y = 260 + index * 113
        draw.text((97, y), label, font=text, fill=edge)
        draw.text((770, y), value, font=text, fill=edge)
    path = output / "sample.png"
    image.save(path)
    assert Image.open(path).size == (1280, 770)
    data = path.read_bytes()
    cursor = 8
    types = []
    while cursor < len(data):
        length, tag = struct.unpack_from(">I4s", data, cursor)
        types.append(tag)
        cursor += length + 12
    assert cursor == len(data) and types[-1] == b"IEND"
    assert not {b"tEXt", b"zTXt", b"iTXt"}.intersection(types)
    assert token.encode() not in data
    (output / "image-fixture.json").write_text(json.dumps({
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "width": image.width,
        "height": image.height,
        "token": token,
        "rows": list(zip(labels, values)),
    }, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
