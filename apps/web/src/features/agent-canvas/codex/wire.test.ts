import { describe, expect, it } from "vitest";

import { V2ContractValidationError } from "../../../api/v2ContractValidationError.ts";
import { filmProblems } from "../editing/filmMessages.ts";
import { normalizeAgentExecutionSettingsV2 } from "../model/normalizers.ts";
import brief from "./fixtures/brief.json";
import claim from "./fixtures/claim.json";
import settings from "./fixtures/execution-settings.json";
import finalFilm from "./fixtures/film.final.json";
import incomplete from "./fixtures/film.incomplete.json";
import executor from "./fixtures/node-executor.json";
import project from "./fixtures/project-state.json";
import waiting from "./fixtures/project-state.waiting.json";
import receipt from "./fixtures/receipt.json";
import session from "./fixtures/session.json";
import tasks from "./fixtures/tasks.json";
import versions from "./fixtures/versions.json";
import {
  normalizeCodexProjectBriefV1,
  normalizeCodexProjectStateV1,
  normalizeCodexSessionV1,
  normalizeCodexTaskV1,
  normalizeFilmAssembleResultV1,
  normalizeFilmCheckV1,
  normalizeNodeExecutorV1,
  normalizeNodeVersionListV1,
  normalizeNodeVersionRestoreResultV1,
} from "./wire.ts";

describe("Codex canvas response contracts", () => {
  it("keeps the full canvas version even when it is too long for a Codex assignment", () => {
    const text = "文".repeat(60_000) + "😀";
    const list = { ...versions, versions: [{ ...versions.versions[0], kind: "text", text }] };
    expect(normalizeNodeVersionListV1(list).versions[0].text).toBe(text);
  });

  it("reads optional project, own-file, mix and export fields without weakening validation", () => {
    const connection = { ...project.connection, session: { ...session, workflow_id: project.workflow_id } };
    const pinned = { ...project, connection, provider_node_ids: ["node_clip_3"] };
    expect(normalizeCodexProjectStateV1(pinned)).toEqual(pinned);
    const own = { ...claim.task, claim: { ...claim.task.claim, own_file: true } };
    expect(normalizeCodexTaskV1(own)).toEqual(own);
    const mix = { ...receipt.task, result: { ...receipt.task.result, contains_version_ids: ["v1"] } };
    expect(normalizeCodexTaskV1(mix)).toEqual(mix);
    const list = { ...versions, versions: [{ ...versions.versions[0], contains_version_ids: ["v1"] }] };
    expect(normalizeNodeVersionListV1(list)).toEqual(list);
    expect(normalizeFilmCheckV1({ ...incomplete, exporting: true }).exporting).toBe(true);
    expect(() => normalizeFilmCheckV1({ ...incomplete, exporting: 1 })).toThrow(/exporting/);
    expect(() => normalizeCodexProjectStateV1({ ...pinned, provider_node_ids: [""] })).toThrow(/provider_node_ids/);
    expect(() => normalizeCodexTaskV1({ ...own, claim: { ...own.claim, own_file: "yes" } })).toThrow(/own_file/);
    expect(() => normalizeCodexTaskV1({ ...mix, result: { ...mix.result, contains_version_ids: Array(9).fill("v") } }))
      .toThrow(/contains_version_ids/);
  });

  it("reads both generations of settings and rejects invalid executors", () => {
    const legacy = {
      workflow_id: project.workflow_id, media_execution_mode: "manual", revision: 1,
      created_at: project.updated_at, updated_at: project.updated_at,
    };
    expect(normalizeAgentExecutionSettingsV2(legacy)).toEqual({
      ...legacy, generation_executor: "provider", provider_node_ids: [],
    });
    for (const generation_executor of ["provider", "codex"]) {
      const current = { ...settings, generation_executor };
      expect(normalizeAgentExecutionSettingsV2(current)).toEqual(current);
    }
    for (const generation_executor of ["inherit", "unknown", null]) {
      expect(() => normalizeAgentExecutionSettingsV2({ ...legacy, generation_executor }))
        .toThrow(/generation_executor/);
    }
  });

  it("preserves all fields from the example responses consumed by the canvas", () => {
    expect(normalizeCodexProjectBriefV1(brief)).toEqual(brief);
    expect(normalizeCodexProjectStateV1(project)).toEqual(project);
    expect(normalizeCodexProjectStateV1(waiting)).toEqual(waiting);
    expect(normalizeCodexSessionV1(session)).toEqual(session);
    for (const task of [...tasks.tasks, claim.task, receipt.task]) {
      expect(normalizeCodexTaskV1(task)).toEqual(task);
    }
    expect(normalizeNodeExecutorV1(executor)).toEqual(executor);
    expect(normalizeNodeVersionListV1(versions)).toEqual(versions);
    const restore = { changed: true, versions };
    expect(normalizeNodeVersionRestoreResultV1(restore)).toEqual(restore);
    for (const film of [incomplete, finalFilm]) {
      expect(normalizeFilmCheckV1(film)).toEqual(film);
      const assembled = { changed: false, film };
      expect(normalizeFilmAssembleResultV1(assembled)).toEqual(assembled);
    }
  });

  it("distinguishes the project executor from a node override in the brief", () => {
    const mixed = normalizeCodexProjectBriefV1({
      ...brief, generation_executor: "provider",
      nodes: [{ ...brief.nodes[0], executor: "provider" }, brief.nodes[1]],
    });
    expect(mixed.generation_executor).toBe("provider");
    expect(mixed.nodes.map(node => node.executor)).toEqual(["provider", "codex"]);
    for (const patch of [
      { nodes: [{ ...brief.nodes[0], executor: "inherit" }] },
      { nodes: [{ ...brief.nodes[0], unexpected: true }] },
      { open_question: { ...brief.open_question, options: [null] } },
      { materials: [{ ...brief.materials[0], content_url: null }] },
      { facts: [{ ...brief.facts[0], decided_by: "agent" }] },
      { plan: { ...brief.plan, item_count: -1 } },
    ]) {
      expect(() => normalizeCodexProjectBriefV1({ ...brief, ...patch })).toThrow(V2ContractValidationError);
    }
  });

  it("applies schema defaults only for omitted fields and preserves unfamiliar task errors", () => {
    const state = normalizeCodexProjectStateV1({
      ...waiting, nodes: undefined, counts: undefined, queued_count: undefined, connection: { connected: false },
    });
    expect(state).toMatchObject({ nodes: [], counts: {}, queued_count: 0, connection: { session: null } });
    const error = { code: "future_problem", message: "Please check the file." };
    expect(normalizeCodexTaskV1({ ...claim.task, error }).error)
      .toEqual({ ...error, retryable: false, details: {} });
    expect(() => normalizeCodexProjectStateV1({ ...waiting, nodes: null }))
      .toThrow(V2ContractValidationError);
  });

  it.each([
    { project_id: "" }, { updated_at: "yesterday" }, { counts: { unknown: 1 } }, { counts: { failed: -1 } },
    { generation_executor: "inherit" }, { connection: { connected: 0 } }, { queued_count: 1.3 },
    { nodes: [{ ...project.nodes[0], executor_source: "default" }] },
    { nodes: [{ ...project.nodes[0], queued: { ...tasks.queued[0], waiting_for_node_ids: [null] } }] },
  ])("rejects a broken project field %j", patch => {
    expect(() => normalizeCodexProjectStateV1({ ...project, ...patch })).toThrow(V2ContractValidationError);
  });

  it("rejects incomplete reports and unexplained gaps", () => {
    const { abilities } = session;
    for (const patch of [
      { abilities: { ...abilities, audio: undefined } },
      { abilities: { ...abilities, video: { ...abilities.video, reason: "  " } } },
      { abilities: { ...abilities, text: { ...abilities.text, runs_in: "background" } } },
      { connected: null },
    ]) {
      expect(() => normalizeCodexSessionV1({ ...session, ...patch })).toThrow(V2ContractValidationError);
    }
  });

  it("validates assignments, claims, scope, execution and measured facts deeply", () => {
    const { brief, claim: holder } = claim.task;
    const { result } = receipt.task;
    for (const patch of [
      { status: "working" }, { stage: "queued" }, { shot_number: 0 }, { input_version: "v1" },
      { claim: { ...holder, agent: { ...holder.agent, unexpected: true } } },
      { brief: { ...brief, inputs: [{ ...brief.inputs[0], origin: "external" }] } },
      { brief: { ...brief, scope: { outside_providers_allowed: true } } },
      { brief: { ...brief, output: { ...brief.output, minimum_duration_seconds: 0 } } },
      { result: { ...result, execution: { ...result.execution, tool: null } } },
      { result: { ...result, media: { ...result.media, width: -1 } } },
    ]) {
      expect(() => normalizeCodexTaskV1({ ...claim.task, ...patch })).toThrow(V2ContractValidationError);
    }
  });

  it("does not accept broken versions, restores or executor acknowledgements", () => {
    for (const patch of [
      { version_no: 0 }, { preview_url: "javascript:alert(1)" }, { is_current: 1 }, { inputs: [{}] },
    ]) {
      expect(() => normalizeNodeVersionListV1({ ...versions, versions: [{ ...versions.versions[0], ...patch }] }))
        .toThrow(V2ContractValidationError);
    }
    expect(() => normalizeNodeVersionRestoreResultV1({ changed: true, versions: [] }))
      .toThrow(V2ContractValidationError);
    expect(() => normalizeNodeExecutorV1({ ...executor, executor: "inherit" })).toThrow(/executor/);
  });

  it("keeps an unknown film problem readable in both languages without displaying its code", () => {
    const message = "The clip needs another pass.";
    const problem = { code: "future_clip_check", shot_number: 3, severity: "blocking", message };
    const film = normalizeFilmCheckV1({ ...incomplete, problems: [problem] });
    expect(filmProblems(film, false)[0]).toBe(`Shot 3 · Check this edit. ${message}`);
    expect(filmProblems(film, true)[0]).toBe(`第 3 镜 · 请检查这段剪辑。${message}`);
    expect(() => normalizeFilmCheckV1({ ...incomplete, problems: [{ ...problem, code: "" }] }))
      .toThrow("film.problems[0].code");
  });

  it("does not ask for an audio track when a silent film was intended", () => {
    const problem = { code: "sound_missing", shot_number: null, severity: "notice", message: "Silent." };
    const film = normalizeFilmCheckV1({ ...finalFilm, problems: [problem] });
    expect(filmProblems(film, false)).toEqual(["This film has no sound."]);
    expect(filmProblems(film, true)).toEqual(["这支视频没有声音。"]);
    const needed = normalizeFilmCheckV1({ ...finalFilm, problems: [{ ...problem, severity: "blocking" }] });
    expect(filmProblems(needed, false)).toEqual(["Sound is missing. Add an audio track."]);
  });

  it("reports the path of a malformed shot, problem, soundtrack or export", () => {
    for (const [patch, path] of [
      [{ state: "finished" }, "film.state"],
      [{ shots: [{ ...incomplete.shots[0], clip_state: "done" }] }, "film.shots[0].clip_state"],
      [{ problems: [{ ...incomplete.problems[0], severity: "warning" }] }, "film.problems[0].severity"],
      [{ sound: { ...incomplete.sound, silent: "false" } }, "film.sound.silent"],
      [{ export: { ...finalFilm.export, frame_rate: -24 } }, "film.export.frame_rate"],
    ] as const) {
      expect(() => normalizeFilmCheckV1({ ...incomplete, ...patch })).toThrow(path);
    }
  });
});
