# Drawing and checking a loop

Adapted by KCoder from the bundled GIF builder and motion examples.

Run the example from a writable output directory with the **Skill base directory** on the Python import path for that process. For example, in a POSIX shell with the skill path in `SKILL_DIR` and this example saved as `render.py`, use `PYTHONPATH="$SKILL_DIR" python3 -B render.py`. For a fresh virtual environment, install the bundled dependencies there with `python3 -m pip install -r "$SKILL_DIR/requirements.txt"`.

## Example with a measured result

```python
import math
from pathlib import Path
from PIL import Image
from core.frame_composer import create_blank_frame, draw_circle, draw_star
from core.gif_builder import GIFBuilder
from core.validators import validate_gif

path = Path("pulse.gif")
builder = GIFBuilder(width=128, height=128, fps=10)
for i in range(12):
    phase = math.tau * i / 12
    frame = create_blank_frame(128, 128, (24, 31, 57))
    draw_circle(frame, (64, 64), 51, outline_color=(99, 209, 212), outline_width=3)
    draw_star(frame, (64, 64), round(33 + 9 * math.sin(phase)),
              fill_color=(255, 205, 85), outline_color=(255, 243, 187), outline_width=2)
    builder.add_frame(frame)
builder.save(path, num_colors=48, optimize_for_emoji=True, remove_duplicates=False)

dimensions_ok, info = validate_gif(path, is_emoji=True, verbose=False)
assert dimensions_ok, info
with Image.open(path) as gif:
    assert gif.format == "GIF" and gif.n_frames > 1
    assert gif.info.get("loop") == 0
    first = gif.convert("RGB").tobytes()
    changed = False
    durations = []
    for i in range(gif.n_frames):
        gif.seek(i)
        durations.append(gif.info.get("duration", 0))
        changed |= gif.convert("RGB").tobytes() != first
    assert changed and min(durations) > 0
    print(gif.size, gif.n_frames, sum(durations) / 1000, path.stat().st_size)
```

Use `builder.add_frames(frames)` for an existing sequence. The quick check `is_slack_ready(path, is_emoji=False)` and the detailed validator both use the same dimension rules. The bundled validator accepts square emoji from 64 to 128 pixels and message images whose shorter side is 320–640 pixels with an aspect ratio up to 2:1. Sum the decoded frame delays for variable timing.

## Motion and drawing options

- For a repeating cycle sample `i / frame_count`. For a one-way transition with both endpoints and at least two frames use `i / (frame_count - 1)`.
- **Shake or pulse.** Offset position with a sine wave, or scale between 0.8 and 1.2. Two close pulses and a rest suggest a heartbeat.
- **Bounce or slide.** With `from core.easing import interpolate`, use `interpolate(0, 80, t, easing="bounce_out")` for a landing or `ease_in_out` for travel. Start a slide outside the frame. Use `calculate_arc_motion` for a curved path and `apply_squash_stretch` near impact.
- **Spin or zoom.** Rotate around a stable center with `image.rotate(angle, resample=Image.Resampling.BICUBIC)`. Scale from the original every frame and keep the subject centered. Leave room for the widest orientation.
- **Fade or burst.** Blend matched RGB images with `Image.blend(a, b, t)`. For sparks, sample directions once, advance positions by velocity, add gravity to vertical velocity, then reduce opacity before compositing.

The easing names are `linear`, `ease_in`, `ease_out`, `ease_in_out`, `bounce_in`, `bounce_out`, `bounce`, `elastic_in`, `elastic_out` and `elastic`. Unknown names fall back to linear. Call `ease_back_out(t)` directly for an overshoot.

For custom shapes, combine ellipses, polygons, rectangles and lines with Pillow's `ImageDraw.Draw(frame)`. Try two-pixel or thicker strokes at emoji size. For details, add a small highlight, concentric ring or layered star. The bundled `core.frame_composer` also provides `create_gradient_background` and `draw_text`. For a supplied image, open with `Image.open(path)`, copy the required frames and preserve their aspect ratio.
