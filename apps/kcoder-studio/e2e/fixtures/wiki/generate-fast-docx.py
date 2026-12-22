"""Create a small, independently checked Office fixture for Wiki integration."""

import hashlib
import io
import json
from pathlib import Path
import sys
import zipfile

from docx import Document
from docx.shared import Inches
from PIL import Image, ImageDraw


def main() -> None:
    output = Path(sys.argv[1])
    output.mkdir()
    title = "合成材料：Atlas-31 归档核验规程"
    sections = ["一、采样规则", "二、验证结果", "三、最终记录"]
    rows = [
        ["样本号", "通过条数", "处置方式"],
        ["青榆批次", "42", "复核签收"],
        ["白松批次", "17", "原样归档"],
    ]
    tail = "ATLAS31_DOCX_TAIL_H7K9"
    caption = "图一　仅作版式检查的合成示意图"
    image_only = "ATLAS31_IMAGE_ONLY_K4P8"
    purpose = (
        "撰写简明的中文 Wiki。保留标题、分节次序、验证结果的 Markdown 表格及准确列值。"
        "最终记录保留原样的尾部核验标记，按来源中的正文记录。"
    )
    image = Image.new("RGB", (400, 180), "white")
    drawing = ImageDraw.Draw(image)
    drawing.rectangle((15, 30, 175, 110), fill="#3768bb")
    drawing.rectangle((223, 30, 384, 110), fill="#7859a2")
    drawing.line((175, 70, 223, 70), fill="black", width=4)
    drawing.text((18, 143), image_only, fill="black")
    png = io.BytesIO()
    image.save(png, format="PNG")
    document = Document()
    document.add_heading(title, 0)
    document.add_heading(sections[0], 1)
    document.add_paragraph("本材料只描述虚构的档案。每批从第一条开始逐条对照样本序号，异常留待复核。")
    document.add_picture(io.BytesIO(png.getvalue()), width=Inches(3))
    document.inline_shapes[0]._inline.docPr.set("descr", image_only)
    document.add_paragraph(caption)
    document.add_heading(sections[1], 1)
    table = document.add_table(rows=len(rows), cols=len(rows[0]))
    for cells, values in zip(table.rows, rows):
        for cell, value in zip(cells.cells, values):
            cell.text = value
    document.add_heading(sections[2], 1)
    document.add_paragraph("最后一条核验回执的标记如下。")
    document.add_paragraph(tail)

    path = output / "document.docx"
    document.save(path)
    check = Document(path)
    assert len(check.inline_shapes) == 1
    assert check.paragraphs[0].text == title
    assert check.paragraphs[-1].text == tail
    assert [paragraph.text for paragraph in check.paragraphs if paragraph.style.name == "Heading 1"] == sections
    assert [[cell.text for cell in row.cells] for row in check.tables[0].rows] == rows
    with zipfile.ZipFile(path) as archive:
        images = [name for name in archive.namelist() if name.startswith("word/media/")]
        assert len(images) == 1 and archive.read(images[0]) == png.getvalue()

    data = path.read_bytes()
    (output / "docx-fixture.json").write_text(json.dumps({
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "title": title,
        "sections": sections,
        "rows": rows,
        "tail": tail,
        "caption": caption,
        "imageOnly": image_only,
        "embeddedImages": 1,
        "purpose": purpose,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
