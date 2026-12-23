import { z } from "zod";

export interface Env {
  DB: D1Database;
  ORIGINALS: R2Bucket;
  LOOM_TOKEN?: string;
  LOOM_READ_TOKEN?: string;
  OLLAMA_CHAT_MODEL?: string;
  OLLAMA_EMBED_MODEL?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  WA_APP_SECRET?: string;
  WA_VERIFY_TOKEN?: string;
  WA_PHONE_ID?: string;
  WA_OWNER?: string;
  WA_ACCESS_TOKEN?: string;
  WA_GRAPH_VERSION?: string;
}

export class Failure extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const label = z.string().trim().min(1).max(256);
export const instant = z.iso
  .datetime({ offset: true })
  .transform((v) => new Date(v).toISOString());
export const kind = z.enum([
  "document",
  "email",
  "calendar",
  "whatsapp",
  "note",
  "chat",
  "silvergrain",
]);
export const normalize = (s: string) =>
  s.normalize("NFKC").trim().toLowerCase();

export const rawText = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine((v) => v.trim().length > 0 && !v.includes("\0"));

export const input = z.strictObject({
  kind,
  key: label,
  format: z.literal("google-event").optional(),
  raw: rawText(500_000),
  title: label.optional(),
  at: instant.optional(),
  until: instant.optional(),
  entities: z.array(label).max(32).default([]),
  // Local wall times in WhatsApp exports have no zone.
  offset: z
    .string()
    .regex(/^[+-](?:0\d|1[0-4]):[0-5]\d$/)
    .optional(),
  dateOrder: z.enum(["DMY", "MDY"]).optional(),
});
export type Source = z.infer<typeof input>;

export const searchInput = z
  .strictObject({
    q: z.string().trim().max(4000).default(""),
    kind: kind.optional(),
    entity: label.optional(),
    from: instant.optional(),
    until: instant.optional(),
    asOf: instant.optional(),
    limit: z.int().min(1).max(20).default(6),
  })
  .refine((v) => !v.from || !v.until || v.from < v.until);
export type Search = z.infer<typeof searchInput>;

export const chatInput = z.strictObject({
  message: z.string().trim().min(1).max(4000),
  thread: label.default("default"),
  provider: z.enum(["extract", "ollama", "anthropic"]).default("extract"),
});
export type Chat = z.infer<typeof chatInput>;
