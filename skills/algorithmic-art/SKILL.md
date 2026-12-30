---
name: algorithmic-art
description: Create or adapt original generative artwork in code, especially seeded p5.js sketches, flow fields, particle trails, and interactive variations. Use when the rules produce the artwork itself.
license: Complete terms in LICENSE.txt
metadata:
  kcoder:
    tags: [生成艺术, 算法艺术, 创意编程, 粒子系统, 流场, 随机种子, p5.js]
    references: on_demand
---

# Algorithmic art

Modified by KCoder for seeded viewer implementation and verification.

Use this for procedural artwork. A static print layout, a data chart, or an ordinary UI transition has a different goal. Respect an existing sketch's framework, controls, assets and requested output format.

## Design the rule

Translate the subject into a visible behavior. Decide what stays invariant, what the seed changes, how forms accumulate or decay, and where the eye should rest. Let palette and density express those choices. Keep the result original. Use a supplied reference for the requested qualities without reproducing another work.

If the concept needs development, use `Read` on [five studies](references/studies.md) relative to the **Skill base directory**. For a new piece, give a short artist's note explaining the rule and a useful starting seed. Expand it into a separate Markdown statement when requested.

## Build a new interactive viewer

- Use `Read` on [the viewer](templates/viewer.html) and work from a copy in the output workspace. Keep its light Poppins/Lora interface, sidebar order and responsive canvas layout unless the brief specifies a different presentation. Replace the sample title, parameters, controls and placeholder drawing code. [The JavaScript template](templates/generator_template.js) is an optional structural example.
- Keep a single source of truth for the seed, palette and tunable values. Invoke `randomSeed(params.seed)` and `noiseSeed(params.seed)` before generating geometry. Recreate particles, clear accumulated marks and reset simulation time on regeneration. Use unseeded randomness only to choose a new seed.
- Wire each parameter to its visible value and drawing behavior. Remove controls and reset handlers for unused fields. Deep-copy array defaults so palette edits can be undone. The viewer supplies seed navigation and Reset, but several callbacks are stubs. Complete them and add working Go, Regenerate and Download PNG actions using the existing styles. See [control examples](references/studies.md#viewer-controls) if needed.
- Deliver one HTML file with inline sketch and controls. The supplied template loads p5.js and fonts remotely. For offline delivery, embed available licensed dependencies or state exactly which dependency is missing.

## Verify the result

Open the delivered file when a browser is available. Check a populated first frame, a second seed, returning to the original seed at the same simulation step, control extremes, reset after color edits, and the dimensions and contents of the exported PNG. Check for clipping on narrow screens and runaway drawing work. Report any checks you could not run.
