import { createRequire } from "node:module";
import { createElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { Button } from "./ui";

const { renderToStaticMarkup } = createRequire(import.meta.url)("react-dom/server") as {
  renderToStaticMarkup(element: ReactNode): string;
};

describe("shared Button loading feedback", () => {
  it("keeps its name visible while loading and reports busy and disabled states", () => {
    const markup = renderToStaticMarkup(createElement(Button, {
      loading: true, onPress() {}, children: "Connect",
    }));
    expect(markup).toContain("Connect");
    expect(markup).toContain('aria-busy="true"');
    expect(markup).toContain('aria-disabled="true"');
    expect(markup).toContain('role="progressbar"');
  });

  it("removes loading feedback once the operation settles", () => {
    const markup = renderToStaticMarkup(createElement(Button, {
      loading: false, onPress() {}, children: "Connect",
    }));
    expect(markup).toContain("Connect");
    expect(markup).not.toContain('aria-busy="true"');
    expect(markup).not.toContain('aria-disabled="true"');
    expect(markup).not.toContain('role="progressbar"');
  });
});
