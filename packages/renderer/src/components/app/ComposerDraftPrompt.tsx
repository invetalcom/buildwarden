import type { ReactNode } from "react";
import type { ComposerDraftKind } from "../../lib/composer-draft-store";
import { useComposerDraftPrompt } from "../../lib/use-composer-draft";

/**
 * Renders a composer with the draft's live prompt. A page that reads its draft through
 * `useComposerDraftControls` wraps its composer in this, so typing re-renders only the composer.
 */
export function ComposerDraftPrompt({ kind, entityId, children }: {
  kind: ComposerDraftKind;
  entityId: string;
  children: (prompt: string) => ReactNode;
}) {
  return <>{children(useComposerDraftPrompt(kind, entityId))}</>;
}
