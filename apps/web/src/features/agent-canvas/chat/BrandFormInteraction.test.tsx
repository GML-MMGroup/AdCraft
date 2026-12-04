import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { GuidedInteractionV1 } from "../../../types-v2.ts";
import { BrandFormInteraction } from "./BrandFormInteraction.tsx";

const interaction: GuidedInteractionV1 = {
  interaction_id: "interaction-brand-form",
  workflow_id: "workflow-1",
  session_id: "session-1",
  checkpoint_id: "checkpoint-1",
  kind: "brand_form",
  status: "open",
  response_locale: "en-US",
  expected_session_revision: 7,
  revision: 3,
  title: "Brand Memory",
  context: "Complete the foundation form.",
  content: {
    content_kind: "brand_form",
    form_id: "brand_form_brand-memory_3",
    stage: "brand-memory",
    revision: 3,
    response_locale: "en-US",
    context_digest: "a".repeat(64),
    title: "Brand Memory",
    instructions: "Choose one option for every row.",
    rows: [
      {
        question_id: "tone",
        slot_id: "tone",
        prompt: "What tone should lead?",
        options: [
          { option_id: "warm", label: "Warm", why: "Human and close." },
          { option_id: "precise", label: "Precise", why: "Clear and focused." },
          { option_id: "bold", label: "Bold", why: "High contrast." },
          { option_id: "custom", label: "Other (custom)", why: null },
        ],
        custom_option_id: "custom",
        required: true,
      },
      {
        question_id: "audience",
        slot_id: "audience",
        prompt: "Who is this for?",
        options: [
          { option_id: "makers", label: "Makers", why: "Hands-on audience." },
          { option_id: "teams", label: "Teams", why: "Collaborative audience." },
          { option_id: "leaders", label: "Leaders", why: "Decision makers." },
          { option_id: "custom", label: "Other (custom)", why: null },
        ],
        custom_option_id: "custom",
        required: true,
      },
    ],
  },
  allowed_actions: ["select", "custom"],
  submit_path: "/api/v2/workflows/workflow-1/chat/interactions/interaction-brand-form/submit",
  created_at: "2026-10-12T00:00:00Z",
  updated_at: "2026-10-12T00:00:00Z",
};

afterEach(cleanup);

describe("BrandFormInteraction", () => {
  const prefilledInteraction = (): GuidedInteractionV1 => {
    if (interaction.content.content_kind !== "brand_form") throw new Error("Expected form fixture");
    return {
      ...interaction,
      content: {
        ...interaction.content,
        instructions: "The product is a draft. Explicitly choose an answer in every row.",
        rows: interaction.content.rows.map((row, index) => ({
          ...row, prefill_value: index === 0 ? "Skateboard" : null,
        })),
      },
    };
  };

  it("uses the question topic for cover art even when the prompt names a product or audience", () => {
    const content = interaction.content;
    if (content.content_kind !== "brand_form") throw new Error("Expected form fixture");
    const rows = [
      { ...content.rows[0], slot_id: "brand_product_identity", prompt: "Which pencil should we feature?" },
      { ...content.rows[1], slot_id: "brand_audience", prompt: "Is this for primary school students?" },
    ];
    const { container } = render(<BrandFormInteraction interaction={{ ...interaction, content: { ...content, rows } }}
      pending={false} issue={null} onSubmit={vi.fn()} />);
    const currentCover = () => container.querySelector('[data-side="current"] img')?.getAttribute("src");
    expect(currentCover()).toBe("/brand-question-covers/product.webp");
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 02/ }));
    expect(currentCover()).toBe("/brand-question-covers/audience.webp");
  });

  it("keeps editable prefills unselected until explicitly adopted and submits the edited custom text", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    const view = render(<BrandFormInteraction interaction={prefilledInteraction()} pending={false} issue={null} onSubmit={submit} />);
    const draft = screen.getByRole("textbox", { name: "Custom content: What tone should lead?" }) as HTMLInputElement;
    expect(draft.value).toBe("Skateboard");
    expect(draft.disabled).toBe(false);
    expect(screen.getAllByRole("radio").every(input => !(input as HTMLInputElement).checked)).toBe(true);
    expect(screen.queryByRole("textbox", { name: "Custom content: Who is this for?" })).toBeNull();
    expect(screen.getByText("The product is a draft. Explicitly choose an answer in every row.", { exact: false })).toBeTruthy();
    expect(screen.queryByText("Choose one direction per row. Select Custom before entering your own answer.")).toBeNull();
    fireEvent.change(draft, { target: { value: "  Custom skateboard  " } });
    view.rerender(<BrandFormInteraction interaction={prefilledInteraction()} pending={false} issue={null} onSubmit={submit} />);
    expect(draft.value).toBe("  Custom skateboard  ");
    expect(screen.getByText("0 of 2 answered")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm brand details" }).hasAttribute("disabled")).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    expect(screen.getByText("1 of 2 answered")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Confirm brand details" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Use this answer" }));
    fireEvent.click(screen.getByRole("radio", { name: /Teams/ }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm brand details" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      expected_interaction_revision: interaction.revision,
      expected_session_revision: interaction.expected_session_revision,
      answers: [
        { question_id: "tone", selected_option_id: "custom", custom_text: "Custom skateboard" },
        { question_id: "audience", selected_option_id: "teams" },
      ],
    })));
  });

  it("does not confirm a prefill after remount and preserves explicit blank edits and custom drafts when switching options", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    const props = { interaction: prefilledInteraction(), pending: false, issue: null, onSubmit: submit };
    const view = render(<BrandFormInteraction {...props} />);
    const draft = screen.getByRole("textbox", { name: "Custom content: What tone should lead?" }) as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "" } });
    view.rerender(<BrandFormInteraction {...props} interaction={prefilledInteraction()} />);
    expect(draft.value).toBe("");
    fireEvent.change(draft, { target: { value: "Edited skateboard" } });
    fireEvent.click(screen.getByRole("radio", { name: /Warm/ }));
    expect(screen.getByRole("heading", { name: "Who is this for?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 01/ }));
    expect(draft.value).toBe("Edited skateboard");
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    expect(draft.value).toBe("Edited skateboard");
    view.unmount();
    render(<BrandFormInteraction {...props} />);
    expect((screen.getByRole("textbox", { name: "Custom content: What tone should lead?" }) as HTMLInputElement).value).toBe("Skateboard");
    expect(screen.getAllByRole("radio").every(input => !(input as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByText("0 of 2 answered")).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it("omits prefilled and edited draft text when a recommendation is selected", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    render(<BrandFormInteraction interaction={prefilledInteraction()} pending={false} issue={null} onSubmit={submit} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Custom content: What tone should lead?" }), { target: { value: "My skateboard" } });
    fireEvent.click(screen.getByRole("radio", { name: /Warm/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Teams/ }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm brand details" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      answers: [
        { question_id: "tone", selected_option_id: "warm" },
        { question_id: "audience", selected_option_id: "teams" },
      ],
    })));
  });

  it("requires every row and omits custom text when a recommendation is selected", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    render(<BrandFormInteraction interaction={interaction} pending={false} issue={null} onSubmit={submit} />);

    expect(screen.getByText("0 of 2 answered")).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Confirm brand details" });
    expect(confirm.hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: /Warm/ }));
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    fireEvent.change(screen.getByRole("textbox", { name: "Custom content: Who is this for?" }), { target: { value: "Independent artists" } });
    expect(screen.getByText("2 of 2 answered")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /Teams/ }));
    fireEvent.click(confirm);

    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith({
      submission_kind: "brand_form",
      form_id: "brand_form_brand-memory_3",
      expected_interaction_revision: 3,
      expected_session_revision: 7,
      confirm: true,
      answers: [
        { question_id: "tone", selected_option_id: "warm" },
        { question_id: "audience", selected_option_id: "teams" },
      ],
    });
  });

  it("renders and submits a newly added recommendation alongside existing options", async () => {
    const submit = vi.fn().mockResolvedValue(true);
    const expandedInteraction: GuidedInteractionV1 = {
      ...interaction,
      content: interaction.content.content_kind !== "brand_form" ? interaction.content : {
        ...interaction.content,
        rows: interaction.content.rows.map((row, index) => index === 0 ? {
          ...row,
          options: [
            ...row.options,
            { option_id: "new-direction", label: "New direction", why: "Recently added." },
            { option_id: "new-mood", label: "New mood", why: "Also newly added." },
            { option_id: "new-tone", label: "New tone", why: null },
          ],
        } : row),
      },
    };
    render(<BrandFormInteraction interaction={expandedInteraction} pending={false} issue={null} onSubmit={submit} />);
    expect(screen.getByRole("radio", { name: /New direction/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /New direction/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Teams/ }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm brand details" }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      answers: [
        { question_id: "tone", selected_option_id: "new-direction" },
        { question_id: "audience", selected_option_id: "teams" },
      ],
    })));
  });

  it("shows the custom field only once Custom is chosen and labels it with the backend option label", () => {
    render(<BrandFormInteraction interaction={interaction} pending={false} issue={null} onSubmit={vi.fn()} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getAllByRole("radio", { name: /Other \(custom\)/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 02/ }));
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    expect(screen.getByRole("textbox", { name: "Custom content: Who is this for?" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Custom content: What tone should lead?" })).toBeNull();
  });

  it("warns when an unselected prefill draft would not be submitted", () => {
    render(<BrandFormInteraction interaction={prefilledInteraction()} pending={false} issue={null} onSubmit={vi.fn()} />);
    const hint = "Select “Other (custom)” to submit this text.";
    expect(screen.getByText(hint)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    expect(screen.queryByText(hint)).toBeNull();
  });

  it("shows one question at a time and keeps answers and unfinished text when paging back", () => {
    render(<BrandFormInteraction interaction={interaction} pending={false} issue={null} onSubmit={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Draft tone" } });
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 02/ }));
    expect(screen.queryByRole("radio", { name: /Warm/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Teams/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 01/ }));
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("Draft tone");
    expect(screen.getByText("2 of 2 answered")).toBeTruthy();
  });

  it("returns to a skipped question at the end and advances on a revised answer", () => {
    const submit = vi.fn();
    render(<BrandFormInteraction interaction={interaction} pending={false} issue={null} onSubmit={submit} />);
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 02/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Teams/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Warm/ }));
    expect((screen.getByRole("radio", { name: /Teams/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^Go to question 01/ }));
    fireEvent.click(screen.getByRole("radio", { name: /Precise/ }));
    expect(screen.getByRole("heading", { name: "Who is this for?" })).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps the editor on the current question through IME confirmation and advances on Enter", () => {
    const submit = vi.fn();
    render(<BrandFormInteraction interaction={interaction} pending={false} issue={null} onSubmit={submit} />);
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    const input = screen.getByRole("textbox");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "轻松自然" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(screen.getByRole("textbox")).toBe(input);
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(screen.getByRole("textbox")).toBe(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Who is this for?" }));
    expect(submit).not.toHaveBeenCalled();
  });

  it("submits custom text only for the selected custom option and locks during submission", async () => {
    let finish!: (accepted: boolean) => void;
    const submit = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { rerender } = render(<BrandFormInteraction interaction={interaction} pending={false} issue={null} onSubmit={submit} />);
    fireEvent.click(screen.getByRole("radio", { name: /Warm/ }));
    fireEvent.click(screen.getByRole("radio", { name: /custom/i }));
    fireEvent.change(screen.getByRole("textbox", { name: "Custom content: Who is this for?" }), { target: { value: "  Independent artists  " } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm brand details" }));

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      answers: [
        { question_id: "tone", selected_option_id: "warm" },
        { question_id: "audience", selected_option_id: "custom", custom_text: "Independent artists" },
      ],
    }));
    rerender(<BrandFormInteraction interaction={interaction} pending issue={null} onSubmit={submit} />);
    expect(screen.getByRole("button", { name: "Submitting" }).hasAttribute("disabled")).toBe(true);
    finish(true);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Preparing the next stage"));
  });
});
