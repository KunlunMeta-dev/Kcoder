---
name: slack-gif-creator
description: Create, resize, optimize or check a looping animated GIF for a Slack emoji or message. Use for a GIF file and its playback constraints. Sending a message or administering a workspace is a separate action.
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    tags: [Slack表情, 动态表情, 动图制作, 动图压缩, GIF优化, emoji, looping GIF]
    references: on_demand
---

# Slack GIF creator

Modified by KCoder for local rendering and verification of encoded files.

Choose the target from the request. For a custom emoji, start at **128 × 128** and aim for under three seconds. For a message, start at **480 × 480** or preserve the requested aspect ratio. A useful starting range is 10–30 fps and 48–128 colors. Treat these as design targets. Honor requested dimensions and byte limits. When the byte limit is unknown, report the actual size and leave upload eligibility unconfirmed.

## Build the loop

- Determine whether supplied imagery should be animated directly or used as visual guidance. Preserve the originals. For drawn artwork, use a recognizable silhouette, deliberate contrast, clear outlines and one readable action. Avoid dependence on emoji fonts. The package contains drawing helpers, with no stock illustrations.
- Resolve [requirements.txt](requirements.txt) and the Python modules from the **Skill base directory**. Use an isolated environment with Python 3.10+ and available dependencies. Work in a separate output directory. Use `Read` on [the runnable example and motion recipes](references/animation.md) for API details or optimization.
- Use [GIFBuilder](core/gif_builder.py) for RGB frames. Call `builder = GIFBuilder(width=128, height=128, fps=15)` for an emoji, `builder.add_frame(image)` per Pillow frame and `builder.save(output_path)` once. It resizes mismatched frames and converts Pillow frames to RGB. Fit or pad each frame first to avoid stretching. Composite transparency over the intended background, or use a transparency-preserving encoder when required.
- Keep the loop seam smooth. The builder loops forever at one nominal frame rate. Optional `save` arguments are `num_colors=128`, `optimize_for_emoji=False` and `remove_duplicates=False`. Optimization may resize or drop frames. Removing duplicates can shorten a hold. Recheck timing after either operation.

## Check the encoded file

Reopen the GIF and verify multiple distinct frames, frame delays, loop behavior, dimensions, duration and actual byte size. Inspect a complete loop at display size for clipping, flicker and readability. Use [validate_gif](core/validators.py) as `dimensions_ok, details = validate_gif(output_path, is_emoji=True)` for emoji. Check `details` for an error first. On success use `frame_count` and `size_kb`. Sum actual frame delays for variable timing because `duration_seconds` is an estimate. The flag checks dimensions only. It cannot certify an upload or a workspace's policy.

If oversized, reduce palette size, simplify detail or reduce frames while preserving the motion and timing. Deliver the file and measured properties, noting any unmet target. Upload or post only when the user requested it and the destination is authorized.
