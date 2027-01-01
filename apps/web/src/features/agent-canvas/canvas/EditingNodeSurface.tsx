import type { CanvasNodeV2 } from "../../../types-v2.ts";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { useCodexCanvas } from "../codex/context.ts";
import { FilmStatus } from "../editing/FilmStatus.tsx";

interface EditingNodeSurfaceProps {
  node?: CanvasNodeV2;
  onOpenEditing?: () => void;
}

export function EditingNodeSurface({ node, onOpenEditing }: EditingNodeSurfaceProps) {
  const t = useTranslation();
  const { isCodex } = useCodexCanvas();
  if (isCodex && node) return <FilmStatus node={node} onOpen={onOpenEditing} />;
  return (
    <div className="agent-canvas-node__editing-surface">
      <button
        className="agent-canvas-node__editing-entry nodrag nopan"
        type="button"
        aria-label={t("Open editing editor")}
        title={t("Open editing editor")}
        disabled={!onOpenEditing}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          onOpenEditing?.();
        }}
      >
        <img
          src="/imgs/node-icons/scissors.svg"
          alt=""
          aria-hidden="true"
          draggable={false}
        />
      </button>
    </div>
  );
}
