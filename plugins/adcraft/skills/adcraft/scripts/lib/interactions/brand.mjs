const openCanvas = { name: "open_canvas", label: "Review on the canvas", needs: null };
const lockTreatment = { name: "lock_treatment", label: "Confirm this version and start production", needs: null };
// Hosts cut long tool results in the middle. Stop between two paragraphs before they do.
const MAX_TEXT = 8000;

function treatmentText(document) {
  const blocks = [];
  const add = (heading, lines) => {
    const body = lines.filter(Boolean).join("\n");
    if (body) blocks.push(`### ${heading}\n${body}`);
  };
  const sections = items => (items ?? []).map(s => `**${s.title}** — ${s.text}`);
  for (const [heading, brief] of [["Brand", document.brand_profile], ["Campaign", document.campaign_brief]]) {
    const entries = [...(brief?.values ?? []), ...(brief?.inherited_values ?? [])];
    add(heading, entries.map(v => `- ${v.slot_id.replace(/^(brand|campaign)_/, "").replaceAll("_", " ")} — ${v.value}`));
  }
  const idea = document.selected_hypothesis;
  if (idea) add(idea.label, [idea.hypothesis, idea.insight, idea.mechanism, idea.product_role, idea.hook_mechanism, idea.why]);
  if (document.full_script) add(document.full_script.title, [document.full_script.screenplay]);
  add("Advertising requirements", (document.adspec?.items ?? []).map(i => `- ${i.item_text} (${i.state})`));
  add("Creative approach", (document.skill_stack?.entries ?? []).filter(s => s.selected).map(s => s.title));
  for (const step of document.treatment_steps) {
    const title = step.step_key[0].toUpperCase() + step.step_key.slice(1);
    add(`${title} — ${step.selected_label}`, step.structured_detail ? sections(step.structured_detail.sections) : [step.detail]);
  }
  add("Product presentation", sections(document.product_presentation));
  add("References", (document.authorized_asset_references ?? []).map(r => r.display_name));
  add("Production notes", [
    ...(document.review?.findings ?? []).map(f => f.message),
    ...(document.execution_limitations ?? []).map(s => s.replaceAll("_", " ")),
  ]);
  return blocks.join("\n\n");
}

function treatmentCard(document) {
  const card = { id: "treatment", kind: "brand_treatment", title: "Review the final treatment", questions: [], node_ids: [] };
  const rule = 'Use "lock_treatment" only after they approve this version. Use "open_canvas" to edit it first.';
  const text = treatmentText(document);
  if (text.length <= MAX_TEXT) return {
    ...card, prompt: text, actions: [lockTreatment, openCanvas], how_to_answer: "Show the user the full treatment. " + rule,
  };
  const end = ["\n\n", "\n"].map(mark => text.lastIndexOf(mark, MAX_TEXT)).find(at => at > MAX_TEXT / 2) ?? MAX_TEXT;
  return {
    ...card, prompt: text.slice(0, end) + "\n\n[The treatment continues on the canvas.]",
    actions: [openCanvas, lockTreatment],
    how_to_answer: "Show the user this part and open the canvas, where they have to read the rest. " + rule,
  };
}

function brandCard(panel) {
  const { treatment_document: document, continuation } = panel;
  if (panel.journey.stage === "treatment" && document?.complete && !document.missing_sections.length
      && /^[a-f0-9]{64}$/.test(document.content_digest) && !panel.treatment_locked) return treatmentCard(document);
  if (continuation?.status === "failed" && !panel.open_card && !panel.open_form) {
    const retry = continuation.retryable;
    return {
      id: "brand", kind: "brand_retry", title: "The next brand question could not load", questions: [], node_ids: [],
      prompt: "Your confirmed choices are saved. " + (retry ? "Try loading the next question again?" : "Review this step on the canvas."),
      actions: retry ? [{ name: "retry", label: "Try again", needs: null }, openCanvas] : [openCanvas],
      how_to_answer: retry ? 'Use "retry" to load the next question, or "open_canvas" to inspect the project.'
        : 'Use "open_canvas" to inspect this step. AdCraft cannot retry it here.',
    };
  }
  return null;
}

export async function readBrand(api, project, options) {
  if (project.mode !== "brand") return null;
  const { data: panel } = await api.get("/api/v2/brand/decisions", {
    ...options, query: { workflow_id: project.workflow_id },
  });
  if (panel.journey.stage === "production") return null;
  return { panel, pending: brandCard(panel), working: ["queued", "running"].includes(panel.continuation?.status) };
}

export function brandRequest({ panel, pending }, project) {
  const path = `/api/v2/brand/decisions/${encodeURIComponent(project.workflow_id)}`;
  return pending.kind === "brand_retry"
    ? { path: path + "/next-question", json: { retry_failed: true } }
    : { path: path + "/lock-treatment", json: { confirm: true, content_digest: panel.treatment_document.content_digest } };
}
