import { describe, expect, it } from "vitest";
import { keyboardViewportHeight } from "./visual-viewport";

describe("keyboardViewportHeight", () => {
  it("follows the visual viewport only while a keyboard covers the page", () => {
    // iOS Safari: the layout viewport keeps its height and the visual viewport shrinks.
    expect(keyboardViewportHeight({ height: 420.4, scale: 1 }, 760)).toBe(420);
    // No keyboard, or a browser that already resized the layout viewport.
    expect(keyboardViewportHeight({ height: 760, scale: 1 }, 760)).toBeNull();
    expect(keyboardViewportHeight({ height: 420, scale: 1 }, 420)).toBeNull();
    // Pinch zoom shrinks the visual viewport too; the shell must not follow it.
    expect(keyboardViewportHeight({ height: 380, scale: 2 }, 760)).toBeNull();
  });
});
