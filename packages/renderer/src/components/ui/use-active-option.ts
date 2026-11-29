import { useCallback, useState } from "react";

/** The first enabled index at or after `start` (or before it, going backwards); -1 when none. */
const findEnabled = (start: number, direction: 1 | -1, count: number, isEnabled: (index: number) => boolean) => {
  for (let index = start; index >= 0 && index < count; index += direction) {
    if (isEnabled(index)) return index;
  }
  return -1;
};

/** `preferred` when it is enabled, otherwise the first enabled option; -1 when none is. */
export const initialActiveIndex = (count: number, isEnabled: (index: number) => boolean, preferred = -1) =>
  preferred >= 0 && preferred < count && isEnabled(preferred) ? preferred : findEnabled(0, 1, count, isEnabled);

/**
 * The highlighted option of a listbox whose focus stays on its trigger or search field
 * (`aria-activedescendant`). Arrow keys skip disabled options and the highlighted one is
 * scrolled into view, so keyboard users can reach every option in a long list.
 */
export const useActiveOption = ({ count, isEnabled, idPrefix }: {
  count: number;
  isEnabled: (index: number) => boolean;
  /** Each option's element id is `${idPrefix}-option-${index}`; read it with optionId. */
  idPrefix: string;
}) => {
  const [activeIndex, setActiveIndex] = useState(-1);
  const optionId = useCallback((index: number) => `${idPrefix}-option-${index}`, [idPrefix]);

  // Put on the highlighted option's element. React calls it when that element mounts (a menu
  // renders its options a render after it opens) and when the highlight moves to another one,
  // but not when the list merely re-renders, so scrolling by hand is never undone.
  const activeOptionRef = useCallback((element: HTMLElement | null) => {
    element?.scrollIntoView?.({ block: "nearest" });
  }, []);

  // -1, or an index the list no longer has, falls back to the first enabled option.
  const current = activeIndex >= 0 && activeIndex < count && isEnabled(activeIndex) ? activeIndex : initialActiveIndex(count, isEnabled);

  /** Moves the highlight for a navigation key; returns false for any other key. */
  const moveForKey = (key: string): boolean => {
    let target = -1;
    switch (key) {
      case "ArrowDown":
        target = findEnabled(current + 1, 1, count, isEnabled);
        break;
      case "ArrowUp":
        target = current < 0 ? -1 : findEnabled(current - 1, -1, count, isEnabled);
        break;
      case "Home":
        target = findEnabled(0, 1, count, isEnabled);
        break;
      case "End":
        target = findEnabled(count - 1, -1, count, isEnabled);
        break;
      default:
        return false;
    }
    if (target >= 0) setActiveIndex(target);
    return true;
  };

  return { activeIndex: current, setActiveIndex, moveForKey, optionId, activeOptionRef };
};
