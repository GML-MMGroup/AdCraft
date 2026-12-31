import type { FilmCheckV1, FilmProblemCodeV1 } from "../codex/wire.ts";

const problems: Record<FilmProblemCodeV1, [string, string]> = {
  no_shots: ["还没有镜头，请先连接视频或在 Codex 中安排分镜。", "Connect clips or plan the shots in Codex."],
  clip_missing: ["还没有完成的视频。", "The clip is missing."],
  clip_not_ready: ["视频还没准备好。", "The clip is not ready yet."],
  clip_too_short: ["视频比计划短，请补足时长。", "The clip is too short. Use a longer take."],
  clip_outdated: ["这段视频是用旧的关键帧做的，请重做。", "This clip was made with an older keyframe. Redo it."],
  clip_not_on_timeline: ["请把当前版本的视频放到时间线上。", "Place the current clip on the timeline."],
  clip_length_wrong: ["请按计划调整片段时长。", "Adjust the clip to its planned length."],
  clip_order_wrong: ["请按分镜顺序排列视频。", "Put the clips in shot order."],
  timeline_gap: ["时间线上有空隙，请把片段接起来。", "Close the gap between clips on the timeline."],
  timeline_length_wrong: ["时间线总时长与计划不符。", "The timeline length differs from the plan."],
  music_missing: ["计划中的音乐不在时间线上，或者被静音了。", "The planned music is muted or not on the timeline."],
  voice_missing: [
    "计划中的旁白还没有放进成片。时间线只有一条声音轨，有音乐时要先把两者混成一个文件。",
    "The planned voice is not in the film yet. The timeline has one sound track, so mix voice and music into one file.",
  ],
  sound_missing: ["缺少声音，请补上音轨。", "Sound is missing. Add an audio track."],
  clip_is_local_composition: ["本地合成的片段只供预览，请换成完成的视频。", "This local composition is for preview. Replace it with a finished clip."],
  timeline_edited_by_hand: [
    "你在编辑器里手动改过时间线，自动导出不包含这些修改。请在编辑器里导出，或恢复自动时间线。",
    "The timeline was changed by hand in the editor. The automatic export does not contain these changes. "
      + "Export in the editor or go back to the automatic timeline.",
  ],
  export_missing: ["还没有导出视频。", "The video has not been exported yet."],
  export_outdated: ["素材或时间线有变化，请重新导出。", "The edit or clips changed. Export again."],
  export_length_wrong: ["导出视频的时长与计划不符。", "The exported video differs from the planned length."],
};

function knownProblem(code: string): code is FilmProblemCodeV1 {
  return Object.hasOwn(problems, code);
}

export function filmProblems(film: FilmCheckV1, zh: boolean): string[] {
  const shot = (n: number) => zh ? `第 ${n} 镜` : `Shot ${n}`;
  const plannedSound = film.problems.some(item => ["music_missing", "voice_missing"].includes(item.code));
  const messages = film.problems.filter(item => {
    // These two are about the automatic timeline, which a hand-made cut does not use.
    if ((film.exporting || film.hand_cut) && (item.code === "export_missing" || item.code === "export_outdated")) return false;
    // The line about the planned music or voice already explains the silence.
    return item.code !== "sound_missing" || item.shot_number || !plannedSound;
  }).map(({ code, severity, shot_number, message }) => {
    const prefix = shot_number ? shot(shot_number) + " · " : "";
    if (code === "music_missing" && !film.sound.music_ready) {
      return prefix + (zh ? "计划中的音乐还没完成。" : "The planned music is not ready yet.");
    }
    if (code === "timeline_edited_by_hand" && film.hand_cut?.export_is_current) {
      return zh ? "你在编辑器里手动改过时间线，并已导出。AdCraft 没有核对这个版本。"
        : "The timeline was changed by hand in the editor and exported there. AdCraft has not checked this cut.";
    }
    // A silent film is fine as long as nobody asked for sound.
    if (code === "sound_missing" && severity === "notice") {
      return prefix + (zh ? "这支视频没有声音。" : "This film has no sound.");
    }
    if (code === "voice_missing" && severity === "notice") {
      return prefix + (zh ? "时间线只有一条声音轨，请确认旁白已经混进去。"
        : "The timeline has one sound track. Make sure that the voice is mixed into it.");
    }
    return prefix + (knownProblem(code)
      ? problems[code][zh ? 0 : 1]
      : (zh ? "请检查这段剪辑。" : "Check this edit. ") + message);
  });
  for (const number of film.missing_shot_numbers) {
    if (!film.problems.some(item => item.shot_number === number && ["clip_missing", "clip_not_ready"].includes(item.code))) {
      messages.push(shot(number) + " · " + problems.clip_missing[zh ? 0 : 1]);
    }
  }
  if (film.sound.music_node_id && !film.sound.music_on_timeline && !plannedSound) {
    messages.push(problems.music_missing[zh ? 0 : 1]);
  }
  return messages;
}

export function isFinalFilm(film: FilmCheckV1, assetId?: string | null, versionId?: string | null) {
  const expected = film.target_seconds ?? film.planned_seconds;
  const { seconds, frame_rate } = film.export ?? {};
  if (expected && seconds && frame_rate && Math.abs(seconds - expected) * frame_rate > 1 + 1e-6) return false;
  return !film.hand_cut && film.state === "final" && film.export?.is_current === true &&
    (!assetId || assetId === film.export.asset_id) && (!versionId || versionId === film.export.version_id) &&
    !film.missing_shot_numbers.length && !film.problems.some(problem => problem.severity === "blocking") &&
    (!film.sound.music_node_id || (film.sound.music_ready && film.sound.music_on_timeline && !film.sound.silent)) &&
    film.shots.length > 0 && film.shots.every(shot =>
      shot.clip_state === "ready" && shot.clip_method !== "local_composition");
}
