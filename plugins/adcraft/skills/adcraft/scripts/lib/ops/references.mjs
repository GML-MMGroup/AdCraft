import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";

import { AdcraftError } from "../errors.mjs";
import { isCompleteImage, sniffMedia, unsupportedMedia } from "../media.mjs";
import { loadWorkflow } from "../workflow.mjs";

// apps/api/app/core/config.py defaults. The canvas route only checks the MIME family and probes video.
const MAX_MIB = { image: 20, audio: 100, video: 500 };

/** An id from the canvas. Anything else is a file on this computer. */
export const isId = (ref) => /^(node|asset)_[\w-]+$/.test(ref);

function checkCancelled(ctx) {
  if (ctx.signal?.aborted) throw new AdcraftError("cancelled", "The operation was cancelled.");
}

/** Check a file on this computer. With imagesOnly, a clip is only recognized, however large it is. */
export async function localMedia(ctx, file, { imagesOnly = false } = {}) {
  if (!isAbsolute(file) && !ctx.cwd) {
    throw new AdcraftError("invalid_path", "Use an absolute reference path when the working folder is unknown.");
  }
  const path = resolve(ctx.cwd || "", file);
  try {
    if (!(await stat(path)).isFile()) throw new AdcraftError("invalid_path", `Choose a regular file: ${file}`);
    // The same file-backed Blob is checked, hashed and sent. Node rejects reads if the file changes.
    const blob = await openAsBlob(path);
    const header = Buffer.from(await blob.slice(0, 512).arrayBuffer());
    const media = sniffMedia(header);
    if (!media) throw unsupportedMedia(file, header);
    if (imagesOnly && media.mediaType !== "image") return { path, media };
    const limit = MAX_MIB[media.mediaType];
    if (blob.size > limit * 1024 * 1024) {
      throw new AdcraftError("file_too_large", `Choose a smaller ${media.mediaType}. ${file} exceeds ${limit} MiB.`);
    }
    const hash = createHash("sha256");
    if (media.mediaType === "image") {
      const bytes = Buffer.from(await blob.arrayBuffer());
      if (!isCompleteImage(bytes)) {
        throw new AdcraftError("invalid_media", `The image in ${file} is damaged or incomplete. Choose another copy.`);
      }
      hash.update(bytes);
    } else {
      for await (const chunk of blob.stream()) {
        checkCancelled(ctx);
        hash.update(chunk);
      }
    }
    const title = basename(path, extname(path)).trim() || "Uploaded reference";
    return { path, title, blob: blob.slice(0, blob.size, media.mimeType), media, checksum: hash.digest("hex") };
  } catch (cause) {
    checkCancelled(ctx);
    if (cause instanceof AdcraftError) throw cause;
    throw new AdcraftError(cause.code === "ENOENT" ? "file_not_found" : "file_unreadable", `Cannot read ${file}.`, {
      hint: "Check the path, file permissions and whether the file is still changing.", cause,
    });
  }
}

async function uploadReference(ctx, api, workflowPath, { title, blob, media, checksum }) {
  const form = new FormData();
  form.append("file", blob, title + "." + media.extension);
  form.append("metadata", JSON.stringify({ media_type: media.mediaType, title, metadata: {} }));
  const { data } = await api.post(workflowPath + "/assets/upload", {
    form, signal: ctx.signal, idempotencyKey: "skill-upload-" + checksum,
  });
  return data.asset;
}

function reference(asset, node) {
  if (!asset || !asset.version_id || asset.status !== "ready") {
    throw new AdcraftError("asset_not_ready", "The referenced media is unavailable.", {
      hint: "Check the output on the canvas or upload the file again.",
    });
  }
  return {
    kind: node ? "node" : "asset",
    ...(node && { node_id: node.node_id }),
    asset_id: asset.asset_id,
    asset_version_id: asset.version_id,
    media_type: asset.media_type,
    title: node?.title || asset.display_name,
  };
}

function nodeReference(workflow, assets, id) {
  const node = workflow.nodes.find((item) => item.node_id === id);
  if (!node) {
    throw new AdcraftError("node_not_found", `Node ${id} was not found in this project.`, {
      hint: "Use a node id from adcraft_canvas.",
    });
  }
  if (!node.output_asset_id) {
    throw new AdcraftError("node_output_not_ready", `Node “${node.title}” (${id}) has no media output.`, {
      hint: "Run the node and wait until it has a result before using it as a reference.",
    });
  }
  const asset = assets.findLast((item) => item.asset_id === node.output_asset_id &&
    (!node.output_asset_version_id || item.version_id === node.output_asset_version_id));
  return reference(asset, node);
}

export async function resolveReferences(ctx, project, refs = []) {
  if (!refs.length) return [];
  checkCancelled(ctx);
  const api = await ctx.getApi();
  const workflowPath = `/api/v2/workflows/${encodeURIComponent(project.workflow_id)}`;
  const [{ workflow }, { data }] = await Promise.all([
    loadWorkflow(api, project.workflow_id),
    api.get(workflowPath + "/assets", { signal: ctx.signal }),
  ]);
  // Project assets include unplaced uploads and older versions, in creation order.
  const assets = [...data.assets, ...workflow.assets];
  const byChecksum = new Map(assets.filter((asset) => asset.status === "ready" && asset.checksum)
    .map((asset) => [asset.checksum, asset]));
  // Validate the entire batch before publishing any files.
  const pending = [];
  for (const ref of refs) {
    checkCancelled(ctx);
    if (/^node_[\w-]+$/.test(ref)) {
      pending.push(nodeReference(workflow, assets, ref));
    } else if (/^asset_[\w-]+$/.test(ref)) {
      const asset = assets.findLast((item) => item.asset_id === ref);
      if (!asset) {
        throw new AdcraftError("asset_not_found", `Asset ${ref} was not found in this project.`, {
          hint: "Use an asset id from adcraft_canvas or adcraft_upload.",
        });
      }
      pending.push(reference(asset));
    } else {
      pending.push(await localMedia(ctx, ref));
    }
  }
  const resolved = [];
  for (const item of pending) {
    checkCancelled(ctx);
    if (!item.blob) {
      resolved.push(item);
      continue;
    }
    let asset = byChecksum.get(item.checksum);
    if (!asset) {
      asset = await uploadReference(ctx, api, workflowPath, item);
      byChecksum.set(item.checksum, asset);
    }
    resolved.push(reference(asset));
  }
  return resolved;
}
