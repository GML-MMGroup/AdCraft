// node scripts/build-film-wall.mjs <directory containing the eight case MP4s>
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = process.argv[2];
if (!source) throw new Error("Pass the directory containing the film sources.");
const output = fileURLToPath(new URL("../public/film-wall/", import.meta.url));
mkdirSync(output, { recursive: true });

// Each film occurs twice, starting at different shots. The clips loop within
// their cells and retain their original speed throughout the 42-second reel.
const shots = [
  ["rice-cooker", 10.2], ["motorcycle", 21], ["mineral-water", 10.1], ["lipstick", 4.7],
  ["roast-chicken", 5.8], ["power-bank", 32.8], ["washer-fluid", 15.3], ["tshirt", 12.3],
  ["lipstick", 11.5], ["washer-fluid", 8.3], ["rice-cooker", 1.7], ["roast-chicken", 21.2],
  ["tshirt", 1.7], ["mineral-water", 3.4], ["motorcycle", 12.5], ["power-bank", 13.8],
];
const inputs = shots.flatMap(([name, start]) => [
  "-stream_loop", "-1", "-ss", String(start), "-threads", "1", "-i", join(source, name + ".mp4"),
]);
const filters = shots.map((_, i) =>
  `[${i}:v]fps=16,scale=384:216:force_original_aspect_ratio=increase,crop=384:216,setsar=1[v${i}]`);
const tiles = shots.map((_, i) => `[v${i}]`).join("");
const layout = shots.map((_, i) => `${384 * (i % 4)}_${216 * Math.floor(i / 4)}`).join("|");
filters.push(`${tiles}xstack=inputs=16:layout=${layout}[wall]`);
const reel = join(output, "films.mp4");
function ffmpeg(args) { execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], { stdio: "inherit" }); }
ffmpeg([
  ...inputs, "-filter_complex_threads", "4", "-filter_complex", filters.join(";"), "-map", "[wall]",
  "-t", "42", "-an", "-c:v", "libx264", "-threads", "5", "-preset", "slow", "-crf", "25",
  "-maxrate", "1800k", "-bufsize", "3200k", "-profile:v", "main", "-pix_fmt", "yuv420p",
  "-g", "32", "-movflags", "+faststart", reel,
]);
ffmpeg(["-i", reel, "-frames:v", "1", "-quality", "84", join(output, "films.webp")]);
