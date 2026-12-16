import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { getOperationDescriptor, listOperationDescriptors } from "../src/registry.js";
import { loadRequiredSkills, verifySkillBundle } from "../src/skills.js";

const skillRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../skills",
);

describe("trusted skill bundle", () => {
  it.each(listOperationDescriptors())("loads the shipped Skill within the budget for $operation", async (descriptor) => {
    const skills = await loadRequiredSkills(descriptor);
    expect(skills.reduce((bytes, skill) => bytes + Buffer.byteLength(skill.content), 0))
      .toBeLessThanOrEqual(descriptor.max_skill_context_bytes);
  });

  it.each([
    "propose_script_options", "propose_storyboard_options", "propose_video_options",
  ] as const)("loads %s with creative authority and execution boundaries", async (operation) => {
    const [skill] = await loadRequiredSkills(getOperationDescriptor(operation));
    expect(skill?.content).toContain("Creative methods lead the audience mechanism, story causality and product role");
    expect(skill?.content).toContain("may shape local actions, pacing and reveals in support of that idea");
    expect(skill?.content).toContain("actual provider capabilities");
    expect(skill?.content).toContain("do not silently replace a selected technique");
    expect(skill?.content).not.toContain("at most four");
    expect(skill?.content).not.toContain("at least 2.5 seconds");
  });

  it("preserves the selected creative mechanism without imposing a default formula", async () => {
    const [skill] = await loadRequiredSkills(getOperationDescriptor("propose_script_options"));
    expect(skill?.content).toContain("preserving its mechanism, product role, reveal, ending");
    expect(skill?.content).toContain("do not impose a generic hook/benefit/CTA template");
  });

  it("uses full selected method content without copying calibration stories", async () => {
    const [skill] = await loadRequiredSkills(getOperationDescriptor("brand_treatment_step"));
    expect(skill?.content).toContain("Read how_to_execute as a workable path");
    expect(skill?.content).toContain("causal dependencies that make the method effective");
    expect(skill?.content).toContain("Compose one coherent idea rather than several full recipes");
    expect(skill?.content).toContain("suitable_categories_and_goals");
    expect(skill?.content).toContain("why_it_works");
  });

  it("retains approved caption and sound intent without style permission gates", async () => {
    const [skill] = await loadRequiredSkills(getOperationDescriptor("author_role_brief"));
    expect(skill?.content).toContain("style_expression flags are suggestions, not permission gates");
    expect(skill?.content).toContain("No fixed caption count or location applies across styles");
    expect(skill?.content).toContain("BGM belongs to the instrumental music node");
  });

  it.each([
    ["brand_skill_recommendation", "brand_agent_creative_strategy"],
    ["brand_treatment_step", "brand_agent_creative_treatment"],
    ["propose_world_setting_options", "video_agent_world_setting"],
    ["propose_product_options", "video_agent_product_design"],
    ["propose_prop_options", "video_agent_prop_design"],
    ["propose_character_options", "video_agent_character_design"],
    ["propose_scene_options", "video_agent_scene_design"],
    ["propose_script_options", "video_agent_script_authoring"],
    ["propose_storyboard_options", "video_agent_storyboard_design"],
    ["propose_video_options", "video_agent_video_direction"],
    ["propose_bgm_options", "video_agent_bgm_direction"],
    ["free_video", "video_agent_quick_media"],
  ])("loads only the canonical Skill for %s", async (operation, skillId) => {
    const descriptor = getOperationDescriptor(operation);
    const skills = await loadRequiredSkills(descriptor);

    expect(skills.map((skill) => skill.skill_id)).toEqual([skillId]);
    expect(skills.every((skill) => skill.content.length > 0)).toBe(true);
    expect(skills.every((skill) => /^[a-f0-9]{64}$/.test(skill.sha256))).toBe(true);
  });

  it.each([
    "decide_turn_intent",
    "decide_next_action",
    "workflow_conversation",
    "conversation_summary",
    "execute_canvas_text",
  ])("loads no creative Skill for %s", async (operation) => {
    const descriptor = getOperationDescriptor(operation);

    await expect(loadRequiredSkills(descriptor)).resolves.toEqual([]);
  });

  it("rejects arbitrary and sibling Skill selection", async () => {
    const descriptor = getOperationDescriptor("propose_character_options");

    await expect(
      loadRequiredSkills(descriptor, ["video_agent_scene_design"]),
    ).rejects.toThrow("agent_optional_skill_not_allowed");
    await expect(
      loadRequiredSkills(descriptor, ["untrusted_skill"]),
    ).rejects.toThrow("agent_optional_skill_not_allowed");
  });

  it("keeps Quick Media materialization on its dedicated Skill", async () => {
    const descriptor = getOperationDescriptor("materialize_quick_media");
    const [skill] = await loadRequiredSkills(descriptor);

    expect(skill?.skill_id).toBe("video_agent_quick_media");
    expect(skill?.content).toContain("requested image, video or audio direction");
    expect(skill?.content).toContain("without selecting another operation, invoking providers");
  });

  it("keeps Character references isolated and Turnaround views unlabeled", async () => {
    const [skill] = await loadRequiredSkills(
      getOperationDescriptor("propose_character_options"),
    );

    expect(skill?.content).toContain("Character Main is a full-body reference");
    expect(skill?.content).toContain("unrelated campaign products/props");
    expect(skill?.content).toContain("front, side and back views");
  });

  it("requires Turnaround briefs to copy frozen Main identity fields exactly", async () => {
    const [skill] = await loadRequiredSkills(
      getOperationDescriptor("author_role_brief"),
    );

    expect(skill?.content).toContain(
      "copies protected identity fields exactly from character_identity_projection",
    );
    expect(skill?.content).toContain("presentation cannot change that identity");
    expect(skill?.content).toContain(
      "Character sheets show complete head-to-toe figures",
    );
    expect(skill?.content).toContain("every front/side/back view includes feet and margins");
    expect(skill?.content).toContain("Cropped Mains supply identity, not cropping");
  });

  it("scopes each Character Proposal to one occurrence with three alternatives", async () => {
    const [skill] = await loadRequiredSkills(
      getOperationDescriptor("propose_character_options"),
    );

    expect(skill?.content).toContain(
      "requested three alternatives for this occurrence",
    );
    expect(skill?.content).toContain(
      "not a mixed cast",
    );
  });

  it("separates adjacent Storyboard and Video segment responsibilities", async () => {
    const [storyboard] = await loadRequiredSkills(
      getOperationDescriptor("propose_storyboard_options"),
    );
    const [video] = await loadRequiredSkills(
      getOperationDescriptor("propose_video_options"),
    );

    expect(storyboard?.content).toContain("sequence-local visual directions");
    expect(storyboard?.content).toContain("approved causality");
    expect(storyboard?.content).toContain("closing state");
    expect(storyboard?.content).toContain("without repeating its entire progression");
    expect(video?.content).toContain("Realize the written sequence");
    expect(video?.content).toContain("requested output medium");
    expect(video?.content).toContain("Human characters do not imply live action");
  });

  it("defines one Storyboard Sequence as one grid and one video segment", async () => {
    const [storyboard] = await loadRequiredSkills(
      getOperationDescriptor("plan_storyboard_sequence_outline"),
    );

    expect(storyboard?.content).toContain(
      "use exactly 4 seconds with four ordered panels in a 2x2 grid",
    );
    expect(storyboard?.content).toContain(
      "without requiring separate cuts, extra events, equal screen time",
    );
    expect(storyboard?.content).toContain(
      "These are generation segments, not limits on artistic shot length",
    );
  });

  it("fails closed for missing required skills and context overflow", async () => {
    const descriptor = getOperationDescriptor("propose_character_options");
    await expect(
      loadRequiredSkills({
        ...descriptor,
        required_skill: "missing_skill",
      }),
    ).rejects.toThrow("agent_required_skill_missing");
    await expect(
      loadRequiredSkills({
        ...descriptor,
        max_skill_context_bytes: 1,
      }),
    ).rejects.toThrow("agent_skill_context_budget_exceeded");
  });

  it("verifies every manifest entry and rejects a one-byte mutation", async () => {
    const verified = await verifySkillBundle();
    const manifest = JSON.parse(
      await readFile(join(skillRoot, "manifest.json"), "utf8"),
    ) as { skills: unknown[] };
    expect(verified.skills.size).toBe(manifest.skills.length);

    const temporaryRoot = await mkdtemp(join(tmpdir(), "adcraft-skills-"));
    await cp(skillRoot, temporaryRoot, { recursive: true });
    const target = join(
      temporaryRoot,
      "video_agent_character_design",
      "SKILL.md",
    );
    const content = await readFile(target, "utf8");
    await writeFile(
      target,
      content + "Changed integrity byte.",
      "utf8",
    );

    await expect(verifySkillBundle(temporaryRoot)).rejects.toThrow(
      "agent_skill_digest_mismatch",
    );
  });

  it("normalizes line endings and trailing newlines before digest verification", async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "adcraft-skills-canonical-"));
    const skillDirectory = join(temporaryRoot, "canonical_skill");
    await mkdir(skillDirectory, { recursive: true });
    const canonical = "# Canonical Skill\n\nUse bounded context.\n";
    await writeFile(
      join(skillDirectory, "SKILL.md"),
      "# Canonical Skill\r\n\r\nUse bounded context.\r\n\r\n",
      "utf8",
    );
    await writeFile(
      join(temporaryRoot, "manifest.json"),
      JSON.stringify({
        version: "1",
        skills: [
          {
            skill_id: "canonical_skill",
            path: "canonical_skill/SKILL.md",
            sha256: createHash("sha256").update(canonical, "utf8").digest("hex"),
          },
        ],
      }),
      "utf8",
    );

    const verified = await verifySkillBundle(temporaryRoot);

    expect(verified.skills.get("canonical_skill")?.content).toBe(canonical);
  });
});
