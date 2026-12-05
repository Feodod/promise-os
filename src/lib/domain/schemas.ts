import { z } from "zod";
import { RecoveryPolicySchema } from "./sales-recovery";

/* ------------------------------------------------------------------ */
/* LLM structured outputs                                              */
/* ------------------------------------------------------------------ */

export const PRIORITIES = ["ON_TIME", "PRICE", "QUALITY", "PREFERENCE", "OTHER"] as const;

/**
 * What the model returns for a buyer message. Deadline and budget are *extracted*
 * by the model but converted/validated by the server (minor units, tenant timezone).
 */
export const BuyerIntentSchema = z.strictObject({
  goal: z.string().describe("Цель покупателя своими словами, кратко"),
  category: z.string().nullable().describe("Одна из категорий каталога или null"),
  budgetMaxMajor: z.number().nullable().describe("Максимальный бюджет в рублях (целое число) или null"),
  currency: z.string().nullable(),
  deadlineText: z.string().nullable().describe("Срок как его сформулировал покупатель"),
  deadlineLocalDate: z.string().nullable().describe("Дата срока YYYY-MM-DD в часовом поясе магазина или null"),
  deadlineLocalTime: z.string().nullable().describe("Время срока HH:MM в часовом поясе магазина или null"),
  priority: z.enum(PRIORITIES),
  requiredAttributes: z.array(z.string()),
  forbiddenAttributes: z.array(z.string()),
  preferredProducts: z.array(z.string()),
  quantity: z.number().int().nullable(),
  missingInformation: z.array(z.string()),
  clarificationQuestion: z.string().nullable(),
  safetyConcerns: z.array(z.string()).describe("Например, аллергены, о которых спрашивает покупатель"),
});
export type BuyerIntent = z.infer<typeof BuyerIntentSchema>;

export const RankingSchema = z.strictObject({
  ranked: z.array(
    z.strictObject({
      sku: z.string(),
      fitScore: z.number().describe("0..1"),
      reason: z.string(),
      tradeoffs: z.array(z.string()),
    }),
  ),
  summary: z.string().describe("Короткое сообщение покупателю"),
  unverifiableClaims: z.array(z.string()).describe("Что нельзя подтвердить по данным каталога"),
});
export type Ranking = z.infer<typeof RankingSchema>;

export const RecoveryProposalSchema = z.strictObject({
  selectedOptionId: z.string().nullable(),
  reason: z.string(),
  customerImpact: z.string(),
  requiresHumanApproval: z.boolean(),
  uncertainty: z.array(z.string()),
});
export type RecoveryProposalLlm = z.infer<typeof RecoveryProposalSchema>;

/* ------------------------------------------------------------------ */
/* Tenant configuration                                                */
/* ------------------------------------------------------------------ */

export const AUTONOMOUS_ACTIONS = [
  "replace_delivery_provider",
  "upgrade_delivery_speed",
  "notify_customer",
  "substitute_item",
] as const;
export type AutonomousAction = (typeof AUTONOMOUS_ACTIONS)[number];

export const MerchantPolicySchema = z.strictObject({
  rescueBudgetMinor: z.number().int().nonnegative(),
  allowedActions: z.array(z.enum(AUTONOMOUS_ACTIONS)),
  requireBuyerConsentForItemChange: z.boolean(),
  requireBuyerConsentForPriceChange: z.boolean(),
  recoveryApprover: z.enum(["AGENT_WITHIN_POLICY", "STAFF_ALWAYS"]),
  minLeadMinutes: z.number().int().nonnegative().describe("Минимальное время между заказом и сроком"),
  refundsRequireHuman: z.literal(true),
});
export type MerchantPolicy = z.infer<typeof MerchantPolicySchema>;

export const DeliveryOptionSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.string().min(1),
  etaMinutes: z.number().int().positive(),
  priceMinor: z.number().int().nonnegative(),
});
export type DeliveryOption = z.infer<typeof DeliveryOptionSchema>;

export const ReceiptSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  taxSystemCode: z.number().int().min(1).max(6),
  vatCode: z.number().int().min(1).max(12),
  paymentSubject: z.string().min(1),
  paymentMode: z.string().min(1),
});
export type ReceiptSettings = z.infer<typeof ReceiptSettingsSchema>;

export const TenantConfigSchema = z.strictObject({
  businessType: z.string().min(1),
  greeting: z.string().min(1),
  categories: z.array(z.string().min(1)).min(1),
  deliveryOptions: z.array(DeliveryOptionSchema).min(1),
  receipt: ReceiptSettingsSchema,
  /** Context passed to the LLM about the shop (untrusted for rules, used only for tone). */
  agentNotes: z.string(),
  features: z.strictObject({
    aiMode: z.boolean(),
    baselineMode: z.boolean(),
    demoOrdersWithoutPayment: z.boolean(),
  }),
  /** Sales Recovery policy; absent → DEFAULT_RECOVERY_POLICY (see domain/sales-recovery.ts). */
  salesRecovery: RecoveryPolicySchema.optional(),
});
export type TenantConfig = z.infer<typeof TenantConfigSchema>;

/* ------------------------------------------------------------------ */
/* Catalog import                                                      */
/* ------------------------------------------------------------------ */

const boolLike = z.union([z.boolean(), z.enum(["true", "false", "1", "0", "yes", "no", "да", "нет"])]).transform((v) =>
  typeof v === "boolean" ? v : ["true", "1", "yes", "да"].includes(v),
);

export const CatalogItemInputSchema = z.strictObject({
  sku: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/, "SKU: латиница, цифры, . _ -"),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(""),
  category: z.string().trim().min(1).max(60),
  price: z.coerce.number().positive().max(10_000_000),
  currency: z.string().trim().length(3).default("RUB"),
  stock: z.coerce.number().int().nonnegative(),
  attributes: z
    .union([z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])), z.string()])
    .default({})
    .transform((v, ctx) => {
      if (typeof v !== "string") return v;
      if (v.trim() === "") return {};
      try {
        const parsed = JSON.parse(v);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, string | number | boolean>;
      } catch {
        /* fallthrough */
      }
      ctx.addIssue({ code: "custom", message: "attributes: ожидается JSON-объект" });
      return z.NEVER;
    }),
  active: boolLike.default(true),
});
export type CatalogItemInput = z.output<typeof CatalogItemInputSchema>;

/* ------------------------------------------------------------------ */
/* API request bodies                                                  */
/* ------------------------------------------------------------------ */

export const AgentMessageRequestSchema = z.strictObject({
  conversationId: z.string().min(1).max(64).nullable().optional(),
  message: z.string().trim().min(1).max(2000),
});

export const ApprovePromiseRequestSchema = z.strictObject({
  termsVersion: z.number().int().positive(),
  termsHash: z.string().min(16).max(128),
  consent: z.literal(true),
});

export const BuyerContactSchema = z
  .strictObject({
    email: z.string().trim().email().max(254).optional().or(z.literal("")),
    phone: z
      .string()
      .trim()
      .regex(/^\d{11,15}$/, "Телефон в формате 79000000000")
      .optional()
      .or(z.literal("")),
    address: z.string().trim().min(5).max(300),
    recipientName: z.string().trim().max(120).optional().or(z.literal("")),
  })
  .refine((v) => Boolean(v.email) || Boolean(v.phone), {
    message: "Нужна почта или телефон для чека",
    path: ["email"],
  });
export type BuyerContact = z.infer<typeof BuyerContactSchema>;
