import { useId, useState, type ReactNode } from "react";
import { ChevronRightIcon } from "../../../icons.tsx";
import { useTranslation } from "../../../i18n/useTranslation.ts";
import { renderMarkdownAwareText } from "../canvas/AgentCanvasMarkdown.tsx";

export function ScriptCheckpointDisclosure({ loadText, name, renderHeader }: {
  loadText: () => Promise<string>;
  name: string;
  renderHeader: (label: ReactNode) => ReactNode;
}) {
  const t = useTranslation();
  const contentId = useId();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState("");

  async function load() {
    setLoading(true);
    try {
      setText(await loadText());
    } catch {
      setText("");
    } finally {
      setLoading(false);
    }
  }

  return <>
    {renderHeader(<button
      type="button"
      className="agent-chat__script-checkpoint-toggle"
      aria-expanded={expanded}
      aria-controls={contentId}
      onClick={() => {
        if (!expanded && !text && !loading) void load();
        setExpanded(!expanded);
      }}
    >{name}<ChevronRightIcon width={14} height={14} /></button>)}
    <div id={contentId} hidden={!expanded} className="agent-chat__markdown agent-chat__script-checkpoint-text" aria-busy={loading}>
      {expanded && (loading ? t("Loading…") : text ? renderMarkdownAwareText(text) : <>
        {t("Stage text unavailable.")} <button type="button" onClick={() => void load()}>{t("Retry")}</button>
      </>)}
    </div>
  </>;
}
