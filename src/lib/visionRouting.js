// Vision routing helpers (Fase 7, lapisan-130, plan item 22).
//
// A combo may pin a vision model for image-bearing requests
// (settings.comboStrategies[<combo>].visionPin = "provider/model").
// When a combo has NO pin and NO member that can see, image parts are
// replaced with a text marker BEFORE routing, so a text-only model
// never receives a raw image payload it cannot read (and would either
// reject or silently ignore). chatCore's per-attempt modality strip
// remains the second layer for mixed combos.
//
// Pure module: detection + rewrite over the client body shapes
// (OpenAI messages/input, Claude messages, Gemini contents).

export const IMAGE_OMITTED_MARKER = "[image omitted: target model does not support vision]";

function isImagePart(part) {
  if (!part || typeof part !== "object") return false;
  if (part.type === "image_url" || part.type === "input_image" || part.type === "image") return true;
  if (part.image_url && typeof part.image_url === "object") return true;
  // Gemini-style inline/file data with an image mime type
  const inline = part.inlineData || part.inline_data;
  if (inline && typeof inline.mimeType === "string" && inline.mimeType.startsWith("image/")) return true;
  if (inline && typeof inline.mime_type === "string" && inline.mime_type.startsWith("image/")) return true;
  return false;
}

function scanForImages(node, depth = 0) {
  if (!node || depth > 12) return false;
  if (Array.isArray(node)) return node.some((n) => scanForImages(n, depth + 1));
  if (typeof node === "object") {
    if (isImagePart(node)) return true;
    return Object.values(node).some((v) => typeof v === "object" && scanForImages(v, depth + 1));
  }
  return false;
}

export function bodyHasImages(body) {
  if (!body || typeof body !== "object") return false;
  for (const field of ["messages", "input", "contents"]) {
    if (Array.isArray(body[field]) && scanForImages(body[field])) return true;
  }
  return false;
}

// Deep-rewrite image parts to text markers. The body is JSON-cloned
// first (request bodies are JSON-safe); the caller's object is never
// mutated. Returns { body, replaced } — replaced 0 → original returned.
export function stripImagesToText(body, marker = IMAGE_OMITTED_MARKER) {
  let replaced = 0;
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      if (isImagePart(node)) {
        replaced++;
        return { type: "text", text: marker };
      }
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  let cloned;
  try {
    cloned = JSON.parse(JSON.stringify(body));
  } catch {
    return { body, replaced: 0 };
  }
  const out = walk(cloned);
  if (!replaced) return { body, replaced: 0 };
  return { body: out, replaced };
}

