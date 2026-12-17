import type { JobKind, JobMode } from "./types";

export const MUSE_PROMPT_TOKEN = "{prompt}";
export const MUSE_PROMPT_TEMPLATE_MAX = 2000;

export const DEFAULT_MUSE_PROMPTS = {
  imageText: "Generate an image: {prompt}",
  imageReference: "Edit the attached image: {prompt}",
  videoText: "Generate a short video: {prompt}",
  videoReference: "Animate the attached image into a short video, using it as the first frame: {prompt}",
  videoEdit: "Edit the attached video according to this request and return the edited MP4 video, not a still image. Use the uploaded video as the source, not a newly imagined scene: {prompt}",
  httpVideo: "{prompt}\n\nProcess the request before replying. Send exactly one final message with the finished video attached. Do not send a separate acknowledgement or progress message. If the video cannot be made, explain why in one message.",
} as const;

export type MusePromptKey = keyof typeof DEFAULT_MUSE_PROMPTS;
export type MusePromptOverrides = Partial<Record<MusePromptKey, string>>;

export function validMusePromptTemplate(template: string): boolean {
  return template.length <= MUSE_PROMPT_TEMPLATE_MAX && template.split(MUSE_PROMPT_TOKEN).length === 2;
}

function applyTemplate(key: MusePromptKey, prompt: string, overrides?: MusePromptOverrides): string {
  const custom = overrides?.[key];
  const template = typeof custom === "string" && validMusePromptTemplate(custom) ? custom : DEFAULT_MUSE_PROMPTS[key];
  return template.replace(MUSE_PROMPT_TOKEN, () => prompt);
}

/** Only generation requests get a template. Chat keeps the user's exact wording. */
export function buildMessage(kind: JobKind, mode: JobMode, prompt: string, referenceMedia?: "image" | "video", overrides?: MusePromptOverrides): string {
  if (kind === "chat") return prompt;
  if (kind === "image") return applyTemplate(mode === "text" ? "imageText" : "imageReference", prompt, overrides);
  if (mode === "text") return applyTemplate("videoText", prompt, overrides);
  return applyTemplate(referenceMedia === "video" ? "videoEdit" : "videoReference", prompt, overrides);
}

export function buildHttpVideoMessage(prompt: string, overrides?: MusePromptOverrides): string {
  return applyTemplate("httpVideo", prompt, overrides);
}
