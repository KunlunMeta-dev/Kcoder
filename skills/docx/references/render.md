# Verify the output

Resolve script paths from the skill base directory. Use a fresh working directory for temporary files and substitute the actual input and output paths.

On the staged output only, remove ZIP directory entries if present (omit the first command when absent). Investigate any other ZIP failure. Render the final document and inspect each page.

```bash
zip -d output.docx '*/'   # drop the ZIP's folder entries: Word has refused a file that has them when opened through a cloud co-editing service
python scripts/office/soffice.py --headless --convert-to pdf output.docx
pdftoppm -jpeg -r 100 output.pdf page
ls page-*.jpg   # then Read the images
```

`pdftoppm` zero-pads page numbers to the width of the page count (`page-01.jpg`…`page-12.jpg`).

<!-- Adapted by KCoder from anthropics/skills. See UPSTREAM.md and LICENSE.txt in the skill directory. -->
