# Generative studies

Adapted by KCoder from the bundled algorithmic art examples. Each study connects an idea to an observable effect. Choose a rule appropriate to the subject.

- **Organic Turbulence**. Advect particles through layered Perlin noise. Balance quiet regions against turbulent ones by varying octave weights. Map speed to brightness and accumulated density to opacity. Cap the number of trails.
- **Quantum Harmonics**. Start with a grid of phased oscillators. Sum nearby waves to produce bright nodes and dark interference bands. Choose frequency ratios that make those bands legible at the intended scale.
- **Recursive Whispers**. Subdivide branches with a constrained length ratio and small seeded angle perturbations. Decrease stroke weight with depth. Stop at a depth limit or when segments become subpixel.
- **Field Dynamics**. Release particles along an edge. Combine attraction, repulsion and rotation, drawing only the traces. Recycle particles that stop or leave the canvas.
- **Stochastic Crystallization**. Relax a seeded point set into a packing or Voronoi tessellation. Color cells by area, neighbor count or distance from a focal point. Compare intermediate and converged states.

For a longer artist's statement, connect the subject to the generative rule, the balance of constraints and variation, the visual result, and the choices a viewer can explore. A few selected seeds can serve as presets or a thumbnail gallery. Keep navigation available for other variations.

## Viewer controls

Adapt the existing sidebar in the working copy. This example assumes a numeric `density` in `params`. The sketch must use that value during initialization.

```html
<div class="control-group">
  <label for="density">Density</label>
  <input id="density" type="range" min="20" max="500" step="10" value="120"
         oninput="updateParam('density', this.value)">
  <span class="value-display" id="density-value">120</span>
</div>
<button class="button" onclick="updateSeed()">Go</button>
<button class="button" onclick="initializeSystem()">Regenerate</button>
<button class="button" onclick="saveCanvas('study-' + params.seed, 'png')">Download PNG</button>
```

Replace the template's shallow snapshot with `const defaultParams = structuredClone(params)` and restore with `params = structuredClone(defaultParams)`. Sync slider values, swatches and the seed display before drawing. For a static sketch using `noLoop()`, call `redraw()` after changing state if drawing happens in `draw()`.

```js
function updateParam(key, raw) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return;
  params[key] = value;
  document.getElementById(key + '-value').textContent = String(value);
  initializeSystem();
}
```

If regeneration is costly, combine successive slider events into one update per animation frame. Use a fixed simulation step when comparing stills. A seed alone cannot reproduce a wall-clock animation at an arbitrary time.
