import { publicField } from "./context.mjs";

const MAX_WIDTH = 48;
const MIN_WIDTH = 8;
// A period may also follow an initial or a short form, as in "Dr. Wang".
const PERIOD = String.raw`(?<!\b(?:\p{Lu}|[DMJS]r|Mrs|Ms|St|No|vs|Prof))\.(?=\s)`;
const SENTENCE_END = new RegExp(String.raw`[。！？!?；;\n]|${PERIOD}`, "gu");
// Punctuation between digits belongs to a number, as in "16:9" and "1,250".
const CLAUSE_END = new RegExp(String.raw`(?!(?<=\d).\d)[。！？!?；;\n，,、：:]|${PERIOD}|\s[-–—]\s`, "gu");
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Extended_Pictographic}|[\u{20000}-\u{3fffd}]/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Keep server titles safe when copied into markdown, prompts or chat summaries. */
export function sanitizeTitle(value, maximum = 120) {
  const text = String(value ?? "")
    .replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ")
    .trim();
  return Array.from(publicField("title", text)).slice(0, maximum).join("") || "Untitled";
}

export function taskTitle({ shot_number, title }, zh) {
  if (shot_number) return zh ? `第 ${shot_number} 镜` : `Shot ${shot_number}`;
  return zh ? `《${sanitizeTitle(title)}》` : `“${sanitizeTitle(title)}”`;
}

/** Several tasks in one phrase, such as “Shots 1, 2, 4”. */
export function taskTitles(tasks, zh) {
  const numbers = [...new Set(tasks.map(task => task.shot_number).filter(Boolean))];
  const names = tasks.filter(task => !task.shot_number).map(task => taskTitle(task, zh));
  if (numbers.length > 1) names.unshift(zh ? `第 ${numbers.join("、")} 镜` : `Shots ${numbers.join(", ")}`);
  else if (numbers.length) names.unshift(taskTitle({ shot_number: numbers[0] }, zh));
  return names.join(zh ? "、" : ", ");
}

const WORKERS = {
  main: ["Main agent", "主代理"], planning: ["Writer", "文案子代理"], storyboard: ["Storyboard artist", "分镜子代理"],
  image: ["Picture worker", "图片子代理"], video: ["Video worker", "视频子代理"], audio: ["Sound worker", "声音子代理"],
  review: ["Reviewer", "审核子代理"], other: ["Worker", "子代理"],
};

export const workerName = (role, zh) => WORKERS[role][zh ? 1 : 0];

// Chinese, Japanese and Korean characters take twice the space of Latin ones.
const width = (text) => Array.from(text).reduce((total, char) => total + (WIDE.test(char) ? 2 : 1), 0);
const fits = (text) => width(text) >= MIN_WIDTH && width(text) <= MAX_WIDTH;

/** A short name for a project or node: the first whole phrase of what was asked for, never half a sentence. */
export function titleFrom(text) {
  // No title reaches past 200 code units, because every character is at least one wide.
  const source = text.trim().replace(/\s*\n\s*/g, "\n").replace(/[^\S\n]+/g, " ").slice(0, 200);
  const upTo = (pattern) => Array.from(source.matchAll(pattern), ({ index }) => source.slice(0, index));
  let title = upTo(SENTENCE_END).find(fits);
  if (!title && width(source) <= MAX_WIDTH) title = source;
  title ??= upTo(CLAUSE_END).findLast(fits) ?? upTo(/\s/gu).findLast(fits);
  if (!title) {
    title = "";
    for (const { segment } of graphemes.segment(source)) {
      if (width(title + segment) > MAX_WIDTH) break;
      title += segment;
    }
  }
  return title.replace(/\n/g, " ").replace(/[\s.。，,、：:；;]+$/u, "") || Array.from(source)[0];
}
