import { ArrowUpRight } from "lucide-react";
import { useTranslation } from "../../../i18n/useTranslation";

const templates = [
  ["beverage", "汐游", "Xiyou sparkling water ad"],
  ["goods", "NIUBE玻璃水", "Windshield washer fluid ad"],
  ["electronics", "续格充电宝", "Power bank ad"],
  ["appliance", "电饭电饭煲", "Rice cooker ad"],
] as const;

export function CanvasTemplateShowcase({ onOpenChat }: { onOpenChat?: () => void }) {
  const t = useTranslation();
  return (
    <section className="agent-canvas-empty" aria-labelledby="canvas-templates-title">
      <h2 id="canvas-templates-title">{t("Template showcase")}</h2>
      <div className="canvas-template-gallery">
        {templates.map(([file, name, description]) => (
          <figure key={file}>
            <picture>
              <source media="(prefers-reduced-motion: reduce)" srcSet={`/workflow-templates/${file}.webp`} />
              <img src={`/workflow-templates/${file}.gif`} alt={t(description)} width="240" height="135" draggable={false} />
            </picture>
            <figcaption>{name}</figcaption>
          </figure>
        ))}
      </div>
      {onOpenChat && (
        <button className="canvas-start-chat" type="button" onClick={onOpenChat}>
          <img src="/imgs/logo.png" alt="" width="22" height="22" />
          <span>{t("Discuss your idea with AdCraft")}</span>
          <ArrowUpRight aria-hidden="true" size={16} />
        </button>
      )}
    </section>
  );
}
