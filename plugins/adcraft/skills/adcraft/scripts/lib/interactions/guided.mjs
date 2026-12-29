import { AdcraftError } from "../errors.mjs";

function invalid(message) {
  throw new AdcraftError("invalid_answer", message);
}

function userText(value, limit = 2048) {
  if (!value?.trim() || [...value].length > limit) {
    invalid(`Provide the user's exact words, between 1 and ${limit} characters.`);
  }
  return value;
}

function action(name, label, needs = null) {
  return { name, label, needs };
}

// Brand forms can have up to 64 options in one row.
function optionKey(index) {
  const letter = String.fromCharCode(65 + (index % 26));
  return index < 26 ? letter : optionKey(Math.floor(index / 26) - 1) + letter;
}

function visibleOptions(question) {
  return question.options.filter((option) => option.option_id !== question.custom_option_id);
}

function optionFor(option, index) {
  const references = option.reference_preview?.map((item) => item.display_name);
  return {
    key: optionKey(index),
    label: option.title === "1 characters" ? "1 character" : option.title ?? option.label,
    description: [
      option.summary ?? option.description ?? option.why,
      option.difference_tags?.join(", "),
      references?.length && `References include ${references.join(", ")}.`,
    ].filter(Boolean).join(" "),
    recommended: option.recommended ?? false,
  };
}

/** Questionnaires, decision bundles and brand forms each submit all rows at once. */
export function questionsFor(questions) {
  return questions.map((question, index) => ({
    key: `Q${index + 1}`,
    prompt: question.prompt,
    multiple: question.selection_mode === "multiple",
    allows_text: question.allow_custom ?? question.allow_custom_answer ?? Boolean(question.custom_option_id),
    options: visibleOptions(question).map(optionFor),
  }));
}

export function questionInstructions(questions) {
  const rows = questionsFor(questions);
  const single = rows.length === 1;
  const instructions = [
    single
      ? 'Send the chosen option key in choices, e.g. ["A"].'
      : 'Answer every question in choices using question_key=option_key, e.g. ["Q1=A","Q2=B"].',
  ];
  const multiple = rows.find((row) => row.multiple);
  if (multiple) {
    const key = single ? "" : `${multiple.key}=`;
    instructions.push(`For multiple selections, use separate entries like "${key}A" and "${key}B".`);
  }
  const custom = rows.find((row) => row.allows_text);
  if (custom) {
    instructions.push(single
      ? "For a custom answer, send the user's exact words in text instead of choices."
      : `Where allows_text is true, use "${custom.key}=text:your answer" with the user's exact words after "text:".`);
    if (single && questions[0].question_id === "production_duration_seconds") {
      instructions.push("Keep the user’s requested duration even if another option is recommended.");
      instructions.push("Custom duration must be a whole number of seconds from 4 to 1920, without units.");
    }
    if (single && questions[0].question_id === "character_count") {
      instructions.push("Custom character count must be an integer from 0 to 32.");
    }
  }
  const optional = rows.filter((_, index) => questions[index].allow_skip);
  if (optional.length) {
    const entries = optional.map((row) => `"${row.key}=skip"`).join(", ");
    instructions.push(`Only these entries can skip questions in choices (${entries}).`);
  }
  return instructions.join(" ");
}

/** Decode into the decision-bundle shape, preserving free text including spaces and equals signs. */
export function answersFor(questions, input) {
  if (input.files?.length) invalid("This form does not accept files.");
  const rows = questionsFor(questions);
  const values = new Map(rows.map((row) => [row.key, []]));
  if (input.text !== undefined) {
    if (rows.length !== 1) invalid("Put each custom answer in choices using question_key=text:your answer.");
    values.get("Q1").push(`text:${input.text}`);
  }
  for (const choice of input.choices ?? []) {
    const separator = choice.indexOf("=");
    const key = separator < 0 ? (rows.length === 1 ? "Q1" : null) : choice.slice(0, separator);
    if (!values.has(key)) {
      invalid('Use a listed question key for every choice, e.g. "Q1=A".');
    }
    values.get(key).push(choice.slice(separator + 1));
  }
  return rows.map((row, index) => {
    const question = questions[index];
    const { question_id } = question;
    const selected = values.get(row.key);
    if (selected.length === 1 && selected[0] === "skip" && question.allow_skip) {
      return { question_id, skipped: true };
    }
    if (selected.length === 1 && selected[0].startsWith("text:") && row.allows_text) {
      return { question_id, custom_answer: userText(selected[0].slice(5), question.custom_option_id ? 2000 : 2048) };
    }
    if (!selected.length || (!row.multiple && selected.length !== 1) || new Set(selected).size !== selected.length) {
      invalid(`Provide ${row.multiple ? "one or more distinct options" : "exactly one answer"} for ${row.key}.`);
    }
    const options = visibleOptions(question);
    const selected_option_ids = selected.map((key) => {
      const i = row.options.findIndex((option) => option.key === key);
      if (i === -1) invalid(`Choose a listed option for ${row.key} or follow the custom and skip rules in how_to_answer.`);
      return options[i].option_id;
    });
    return { question_id, selected_option_ids };
  });
}

function formRows(interaction) {
  const { content, allowed_actions } = interaction;
  if (content.content_kind === "brand_form") return content.rows;
  return content.questions.map((question) => ({
    ...question,
    allow_skip: question.allow_skip && allowed_actions.includes("skip"),
  }));
}

function formPending(interaction) {
  const { content, allowed_actions } = interaction;
  const brand = content.content_kind === "brand_form";
  const rows = formRows(interaction);
  const questions = questionsFor(rows);
  const actions = [];
  if (allowed_actions.includes("answer") || (brand && allowed_actions.some((a) => a === "select" || a === "custom"))) {
    actions.push(action("answer", brand ? "Confirm this entire form" : "Submit all answers", "choices"));
    if (questions.length === 1 && questions[0].allows_text) actions.push(action("custom", "Write an answer", "text"));
    if (rows.every((row) => row.allow_skip)) actions.push(action("skip", "Skip all questions"));
  }
  return {
    title: content.title ?? interaction.title,
    prompt: content.instructions ?? interaction.context,
    questions,
    actions,
    how_to_answer: [
      brand && "Ask the user to confirm the entire form first. Each custom answer can contain up to 2000 characters.",
      'Use action "answer".', questionInstructions(rows),
    ].filter(Boolean).join(" "),
  };
}

function formSubmission(interaction, input, name) {
  const rows = formRows(interaction);
  const answers = name === "skip"
    ? rows.map(({ question_id }) => ({ question_id, skipped: true }))
    : answersFor(rows, input);
  if (interaction.content.content_kind === "brand_form") {
    return {
      form_id: interaction.content.form_id,
      confirm: true,
      answers: answers.map(({ question_id, selected_option_ids, custom_answer }, index) => ({
        question_id,
        selected_option_id: selected_option_ids?.[0] ?? rows[index].custom_option_id,
        ...(custom_answer !== undefined && { custom_text: custom_answer }),
      })),
    };
  }
  return {
    answers: answers.map(({ question_id, selected_option_ids, custom_answer, skipped }) => {
      if (skipped) return { question_id, answer_kind: "skip" };
      if (custom_answer !== undefined) return { question_id, answer_kind: "custom", value: custom_answer };
      return { question_id, answer_kind: "option", option_id: selected_option_ids[0] };
    }),
  };
}

function conceptOptions(content) {
  // The web app's "adjust" option opens a separate catalog picker requiring exact skill versions.
  if (!content.capability_id.startsWith("brand_skill-stack")) return content.options;
  return content.options.filter((option) => option.option_id !== "adjust");
}

function proposalReferences(proposal) {
  return [...(proposal?.proposed_references ?? [])].sort((a, b) => a.display_order - b.display_order);
}

function conceptPending(interaction, proposal) {
  const { content, allowed_actions } = interaction;
  const brand = content.capability_id.startsWith("brand_");
  const options = conceptOptions(content);
  const allowed = (name, descriptor) => allowed_actions.includes(name)
    && (brand || Boolean(proposal?.actions?.some((item) => item.action === descriptor && item.enabled !== false)));
  // A custom product saves the main draft but the next step requires an option ID.
  const product = proposal?.proposal_kind === "product";
  const canEdit = !product && content.allow_custom && allowed("custom", "custom_direction")
    && !content.capability_id.startsWith("brand_skill-stack") && content.capability_id !== "brand_adspec"
    && content.options.length < 12;
  const prompt = /[0-9a-f]{32,}/i.test(interaction.context)
    ? `Choose a direction for ${proposal?.capability_display_name ?? "this step"}.` : interaction.context;
  const references = proposalReferences(proposal);
  const sourceNodes = references.filter((r) => r.source_kind === "node").map((r) => r.source_id);
  const topic = proposal?.proposal_kind === "bgm" ? "background music" : proposal?.proposal_kind.replaceAll("_", " ");
  const result = {
    ...(topic && { title: `Choose the ${topic} direction` }),
    prompt,
    questions: [{ key: "Q1", prompt, multiple: false, allows_text: canEdit, options: options.map(optionFor) }],
    node_ids: [...new Set([proposal?.target_node_id, ...sourceNodes].filter(Boolean))],
    actions: [],
  };
  if (!brand && (!content.proposal_id || proposal?.proposal_id !== content.proposal_id)) {
    return {
      ...result,
      actions: [action("open_canvas", "Review the original proposal on the canvas")],
      how_to_answer: 'Use action "open_canvas". The matching proposal is missing, so its required references cannot be verified.',
    };
  }
  const instructions = [];
  if (allowed("select", "select_option")) {
    result.actions.push(action("select", "Choose one direction", "choices"));
    instructions.push('Use action "select" with exactly one option in choices, e.g. ["A"].');
    if (references.length) {
      instructions.push(`This uses the proposed references ${references.map((r) => r.display_name).join(", ")}.`);
    }
  }
  if (canEdit) {
    result.actions.push(action("custom", "Write a different direction", "text"));
    instructions.push('Use "custom" with the user\'s exact direction in text (up to 2048 characters).');
  }
  if ((product || allowed_actions.includes("revise")) && proposal?.actions.some(a => a.enabled && a.action === "revise_options")) {
    result.actions.push(action("revise", "Ask for revised options", "text"));
    instructions.push('Use "revise" with the user’s exact words in text to request new options, then choose one.');
  }
  if (content.allow_exclusion && allowed("exclude", "exclude_element")) {
    result.actions.push(action("exclude", "Leave out this element"));
    instructions.push('Use "exclude" to omit this element from the ad.');
  }
  if (allowed("delegate", "delegate_choice")) {
    result.actions.push(action("delegate", "Let the director choose a direction"));
    instructions.push('Use "delegate" only if the user explicitly asks the director to decide.');
  }
  if (options.length !== content.options.length) {
    result.actions.push(action("open_canvas", "Choose different skills on the canvas"));
    instructions.push('Use "open_canvas" to adjust skills because the picker needs specific catalog versions.');
  }
  return { ...result, how_to_answer: instructions.join(" ") || "Send the chosen action alone." };
}

function selectedConcept(content, input) {
  const key = input.choices?.[0]?.replace(/^Q1=/, "");
  const chosen = conceptOptions(content).find((_, index) => optionKey(index) === key);
  if (!chosen || input.choices.length !== 1) invalid("Send exactly one of the listed option keys in choices.");
  return chosen.option_id;
}

function conceptSubmission(content, name, input, proposal) {
  if (name === "custom") return { action: name, option_id: null, custom_text: input.text };
  if (name !== "select") return { action: name };
  const selected = { action: name, option_id: selectedConcept(content, input) };
  if (content.capability_id === "brand_creative-route") return selected;
  return {
    ...selected,
    custom_text: null,
    ...(content.proposal_id && { accepted_references: proposalReferences(proposal) }),
  };
}

function mediaPending({ content, allowed_actions, context }) {
  const actions = [
    action("accept", "Keep this result and continue"),
    action("retry", "Regenerate this node with the same direction"),
    action("replace", "Regenerate this node with new instructions", "text"),
    action("exclude", "Exclude this result from the plan"),
  ].filter((item) => allowed_actions.includes(item.name));
  return {
    prompt: [context, content.summary].join("\n"),
    node_ids: [content.node_id],
    actions,
    how_to_answer: [
      "Show the result to the user using adcraft_canvas with node_ids and previews enabled, then send their chosen action.",
      "For video or audio, share media_url or open the canvas for playback.",
      actions.some((a) => a.name === "replace")
        && 'For "replace", include the user\'s exact instructions in text (up to 2048 characters).',
      actions.some((a) => a.name === "replace" || a.name === "retry")
        && "Regenerating updates this same node and immediately starts a run.",
    ].filter(Boolean).join(" "),
  };
}

function sourcePending({ content, context, title, allowed_actions, expected_session_revision }) {
  const picker = action("open_canvas", "Choose an image from the AdCraft library");
  const pickerHelp = 'Use "open_canvas" for library images because the picker records their catalog details.';
  if (content.content_kind === "reference_source") {
    const actions = [
      action("use_reference", content.use_reference_label, "files"),
      action("skip_reference", content.skip_reference_label),
    ].filter((item) => allowed_actions.includes(item.name));
    return {
      prompt: [context, content.question].join("\n"),
      node_ids: [content.target_node_id],
      actions: [...actions, picker],
      how_to_answer: actions.map((item) => item.name === "use_reference"
        ? 'For "use_reference", send one image path or project asset ID in files.'
        : 'To proceed without an image use "skip_reference".').concat(pickerHelp).join(" "),
    };
  }
  const role = content.source_role ?? "product";
  const generate = action("generate", `Ask the director to design the ${role}`);
  if (role === "product" && content.expected_guidance_revision !== expected_session_revision) {
    return {
      prompt: "The requirements changed, so AdCraft cannot attach a product image to this question.",
      actions: allowed_actions.includes("select_source") ? [generate] : [],
      how_to_answer: 'Use "generate" without files to let the director suggest product designs.',
    };
  }
  const count = content.max_asset_count === 1
    ? "one image"
    : `${content.min_asset_count} to ${content.max_asset_count ?? 10} distinct images`;
  return {
    title: [title, content.source_label].filter(Boolean).join(" - "),
    prompt: [context, content.prompt].join("\n"),
    actions: allowed_actions.includes("select_source") ? [
      action("upload", `Use existing ${role} images`, "files"),
      generate,
      ...(role === "product" ? [] : [picker]),
    ] : [],
    how_to_answer: `Use "upload" with ${count} in files as ordered local paths or project asset IDs. `
      + 'Use "generate" without files to let the director create it.' + (role === "product" ? "" : " " + pickerHelp),
  };
}

function sourceSubmission(content, name, references) {
  if (references.some((ref) => ref.media_type !== "image" || !ref.asset_id || !ref.asset_version_id)) {
    invalid("Provide image files or project images with an available version.");
  }
  if (content.content_kind === "reference_source") {
    const result = { action: name, reference_kind: content.reference_kind, source_scope: "project" };
    if (name === "skip_reference") return result;
    const [{ asset_id, asset_version_id }] = references;
    return { ...result, asset_id, asset_version_id };
  }
  const { input_kind, source_role, occurrence_id, expected_guidance_revision, question_id } = content;
  const generic = source_role && source_role !== "product";
  const versions = new Map(references.map(({ asset_id, asset_version_id }) => [
    JSON.stringify([asset_id, asset_version_id]), { asset_id, version_id: asset_version_id },
  ]));
  if (!generic && versions.size !== references.length) invalid("Choose different images for each product view.");
  return {
    action: {
      ...(generic && { source_role, occurrence_id: occurrence_id ?? null }),
      input_kind,
      choice: name,
      handoff_mode: "apply",
      asset_versions: [...versions.values()],
      // resolveReferences supplies existing project assets, without the web composer's pending upload.
      pending_handoff_id: null,
      expected_guidance_revision,
      question_id,
    },
  };
}

export function guidedPending(interaction, proposal = null) {
  const kind = interaction.content.content_kind;
  let details;
  switch (kind) {
    case "questionnaire":
    case "brand_form": details = formPending(interaction); break;
    case "concept_choice": details = conceptPending(interaction, proposal); break;
    case "media_review": details = mediaPending(interaction); break;
    case "product_source":
    case "reference_source": details = sourcePending(interaction); break;
  }
  if (!details?.actions.length) {
    details = {
      ...details,
      actions: [action("open_canvas", "Review this step on the canvas")],
      how_to_answer: 'Use "open_canvas" because this card offers no supported chat action.',
    };
  }
  return {
    id: interaction.interaction_id, kind, title: interaction.title, prompt: interaction.context,
    questions: [], node_ids: [], ...details,
  };
}

export function validateGuidedInput(interaction, input, proposal = null) {
  const { content } = interaction;
  const pending = guidedPending(interaction, proposal);
  const hasChoices = Boolean(input.choices?.length);
  const hasFiles = Boolean(input.files?.length);
  const hasText = input.text !== undefined;
  const inferred = hasFiles ? "files" : hasChoices ? "choices" : hasText ? "text" : undefined;
  const selected = pending.actions.find((item) => input.action ? item.name === input.action : item.needs === inferred);
  if (!selected || selected.name === "open_canvas") invalid(`Choose one of the listed actions. ${pending.how_to_answer}`);
  if (selected.name === "answer") {
    if (hasFiles || hasChoices === hasText || (hasText && pending.questions.length !== 1)) {
      invalid(pending.how_to_answer);
    }
    return selected.name;
  }
  const { needs } = selected;
  if (hasFiles !== (needs === "files") || hasChoices !== (needs === "choices") || hasText !== (needs === "text")) {
    invalid(`Action "${selected.name}" takes ${needs ?? "no other input"}. ${pending.how_to_answer}`);
  }
  if (needs === "text") userText(input.text);
  if (selected.name === "select") selectedConcept(content, input);
  if (needs === "files") {
    const count = input.files.length;
    const max = content.content_kind === "reference_source" ? 1 : content.max_asset_count ?? 10;
    if (count < (content.min_asset_count ?? 1) || count > max) {
      invalid(`Incorrect image count. ${pending.how_to_answer}`);
    }
  }
  return selected.name;
}

export function guidedSubmission(interaction, input, references = [], proposal = null) {
  const { content } = interaction;
  const name = validateGuidedInput(interaction, { ...input, files: references }, proposal);
  const base = {
    submission_kind: content.content_kind,
    expected_interaction_revision: interaction.revision,
    expected_session_revision: interaction.expected_session_revision,
  };
  switch (content.content_kind) {
    case "questionnaire":
    case "brand_form": return { ...base, ...formSubmission(interaction, input, name) };
    case "concept_choice": return { ...base, ...conceptSubmission(content, name, input, proposal) };
    case "media_review": return { ...base, action: name, instruction: name === "replace" ? input.text : null };
    case "product_source":
    case "reference_source": return { ...base, ...sourceSubmission(content, name, references) };
  }
}
