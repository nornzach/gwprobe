// 附件（图片 / PDF）渲染表：把协议无关的 Attachment 塞进已渲染好的 wire body 的最后一条用户消息。
// 放在适配器之外、按协议注册：新增一个协议或一种附件形态，只加一行，不改各协议的 render。
import type { Attachment, Obj, Protocol } from "./types.ts";

export type AttachRenderer = (body: Obj, atts: Attachment[]) => void;

const dataUri = (a: Attachment) => `data:${a.media_type};base64,${a.data}`;

function lastIndexOfRole(list: Obj[], role: string): number {
  for (let i = list.length - 1; i >= 0; i--) if (list[i]?.role === role) return i;
  return -1;
}

export const ATTACH_RENDERERS: Record<Protocol, AttachRenderer> = {
  anthropic_messages(body, atts) {
    const i = lastIndexOfRole(body.messages ?? [], "user");
    if (i < 0) return;
    const m = body.messages[i];
    const text = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
    const blocks = atts.map((a) => {
      const source = a.url ? { type: "url", url: a.url } : { type: "base64", media_type: a.media_type, data: a.data };
      return a.kind === "image" ? { type: "image", source } : { type: "document", source };
    });
    m.content = [...blocks, ...text];
  },
  openai_chat(body, atts) {
    const i = lastIndexOfRole(body.messages ?? [], "user");
    if (i < 0) return;
    const m = body.messages[i];
    const text = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
    const parts = atts.map((a) =>
      a.kind === "image"
        ? { type: "image_url", image_url: { url: a.url ?? dataUri(a) } }
        : { type: "file", file: { filename: a.name ?? "doc.pdf", ...(a.data ? { file_data: dataUri(a) } : { file_url: a.url }) } },
    );
    m.content = [...text, ...parts];
  },
  openai_responses(body, atts) {
    const input: Obj[] = Array.isArray(body.input) ? body.input : [];
    const i = lastIndexOfRole(input, "user");
    if (i < 0) return;
    const m = input[i];
    const text = typeof m.content === "string" ? [{ type: "input_text", text: m.content }] : (m.content ?? []);
    const parts = atts.map((a) =>
      a.kind === "image"
        ? { type: "input_image", image_url: a.url ?? dataUri(a) }
        : { type: "input_file", ...(a.data ? { filename: a.name ?? "doc.pdf", file_data: dataUri(a) } : { file_url: a.url }) },
    );
    m.content = [...text, ...parts];
  },
  gemini_generate(body, atts) {
    const i = lastIndexOfRole(body.contents ?? [], "user");
    if (i < 0) return;
    const m = body.contents[i];
    const parts = atts.map((a) => (a.url ? { fileData: { mimeType: a.media_type, fileUri: a.url } } : { inlineData: { mimeType: a.media_type, data: a.data } }));
    m.parts = [...(m.parts ?? []), ...parts];
  },
};

export function attachToWire(protocol: Protocol, body: Obj, atts: Attachment[] | undefined): void {
  if (atts?.length) ATTACH_RENDERERS[protocol](body, atts);
}
