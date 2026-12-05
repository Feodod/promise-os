import { MerchantPolicySchema, TenantConfigSchema, type AutonomousAction, type MerchantPolicy, type TenantConfig } from "@/lib/domain/schemas";
import { ALL_ACTIONS, isValidTimezone, parseIntStrict, rubToMinor, type FieldIssue } from "./shared";

export type DeliveryDraft = { id: string; name: string; provider: string; etaMinutes: string; priceRub: string };

export type WizardDraft = {
  name: string;
  slug: string;
  timezone: string;
  businessType: string;
  greeting: string;
  categories: string;
  agentNotes: string;
  delivery: DeliveryDraft[];
  rescueBudgetRub: string;
  allowedActions: AutonomousAction[];
  requireBuyerConsentForItemChange: boolean;
  requireBuyerConsentForPriceChange: boolean;
  recoveryApprover: MerchantPolicy["recoveryApprover"];
  minLeadMinutes: string;
  receipt: { enabled: boolean; taxSystemCode: string; vatCode: string; paymentSubject: string; paymentMode: string };
};

export type CreateTenantBody = {
  slug: string;
  name: string;
  timezone: string;
  currency: "RUB";
  policy: MerchantPolicy;
  config: TenantConfig;
};

export const EMPTY_DRAFT: WizardDraft = {
  name: "",
  slug: "",
  timezone: "Europe/Moscow",
  businessType: "",
  greeting: "",
  categories: "",
  agentNotes: "",
  delivery: [{ id: "standard", name: "Курьер, стандарт", provider: "Courier", etaMinutes: "120", priceRub: "0" }],
  rescueBudgetRub: "300",
  allowedActions: ["replace_delivery_provider", "notify_customer"],
  requireBuyerConsentForItemChange: true,
  requireBuyerConsentForPriceChange: true,
  recoveryApprover: "AGENT_WITHIN_POLICY",
  minLeadMinutes: "60",
  receipt: { enabled: true, taxSystemCode: "1", vatCode: "1", paymentSubject: "commodity", paymentMode: "full_prepayment" },
};

/** Demo values for a third shop: shows that a new business is connected by configuration only. */
export function demoDraft(): WizardDraft {
  const suffix = Math.random().toString(36).slice(2, 6);
  return {
    name: "Книжная лавка «Переплёт»",
    slug: `pereplet-${suffix}`,
    timezone: "Europe/Moscow",
    businessType: "Книжный магазин: книги, подарочные наборы и открытки с доставкой",
    greeting: "Расскажите, кому нужна книга, к какому сроку и в какой бюджет — подберу варианты из нашего каталога.",
    categories: "Книги, Подарочные наборы, Открытки",
    agentNotes: "Подарочная упаковка бесплатна. Замена издания — только с согласия покупателя.",
    delivery: [
      { id: "standard", name: "Курьер, стандарт", provider: "Demo Courier Standard", etaMinutes: "180", priceRub: "0" },
      { id: "express", name: "Курьер, экспресс", provider: "Demo Courier Express", etaMinutes: "90", priceRub: "390" },
    ],
    rescueBudgetRub: "400",
    allowedActions: ["replace_delivery_provider", "upgrade_delivery_speed", "notify_customer"],
    requireBuyerConsentForItemChange: true,
    requireBuyerConsentForPriceChange: true,
    recoveryApprover: "AGENT_WITHIN_POLICY",
    minLeadMinutes: "120",
    receipt: { enabled: true, taxSystemCode: "2", vatCode: "1", paymentSubject: "commodity", paymentMode: "full_prepayment" },
  };
}

const TRANSLIT: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p",
  р: "r", с: "s", т: "t", у: "u", ф: "f", х: "h", ц: "ts", ч: "ch", ш: "sh", щ: "sch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .split("")
    .map((c) => TRANSLIT[c] ?? c)
    .join("")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function splitCategories(s: string): string[] {
  return [...new Set(s.split(",").map((x) => x.trim()).filter(Boolean))];
}

export function validateProfile(d: WizardDraft): FieldIssue[] {
  const out: FieldIssue[] = [];
  const name = d.name.trim();
  if (name.length < 2 || name.length > 80) out.push({ path: "name", message: "Название: от 2 до 80 символов" });
  const slug = d.slug.trim();
  if (slug.length < 3 || slug.length > 40 || !/^[a-z0-9-]+$/.test(slug)) out.push({ path: "slug", message: "slug: 3–40 символов, латиница в нижнем регистре, цифры и дефис" });
  if (!isValidTimezone(d.timezone.trim())) out.push({ path: "timezone", message: "Неизвестный часовой пояс (пример: Europe/Moscow)" });
  if (!d.businessType.trim()) out.push({ path: "config.businessType", message: "Укажите тип бизнеса" });
  if (!d.greeting.trim()) out.push({ path: "config.greeting", message: "Укажите приветствие ассистента" });
  if (splitCategories(d.categories).length === 0) out.push({ path: "config.categories", message: "Нужна хотя бы одна категория" });
  return out;
}

export function validateDeliveryAndPolicy(d: WizardDraft): FieldIssue[] {
  const out: FieldIssue[] = [];
  if (d.delivery.length === 0) out.push({ path: "config.deliveryOptions", message: "Нужен хотя бы один способ доставки" });
  const ids = new Set<string>();
  d.delivery.forEach((o, i) => {
    const p = `config.deliveryOptions.${i}`;
    if (!o.id.trim()) out.push({ path: `${p}.id`, message: "id способа доставки обязателен" });
    else if (ids.has(o.id.trim())) out.push({ path: `${p}.id`, message: `id «${o.id.trim()}» повторяется` });
    ids.add(o.id.trim());
    if (!o.name.trim()) out.push({ path: `${p}.name`, message: "Название обязательно" });
    if (!o.provider.trim()) out.push({ path: `${p}.provider`, message: "Служба доставки обязательна" });
    const eta = parseIntStrict(o.etaMinutes);
    if (eta === null || eta <= 0) out.push({ path: `${p}.etaMinutes`, message: "Срок: целое число минут > 0" });
    if (rubToMinor(o.priceRub) === null) out.push({ path: `${p}.priceMinor`, message: "Цена: неотрицательная сумма в рублях" });
  });
  if (rubToMinor(d.rescueBudgetRub) === null) out.push({ path: "policy.rescueBudgetMinor", message: "Бюджет спасения: неотрицательная сумма в рублях" });
  if (parseIntStrict(d.minLeadMinutes) === null) out.push({ path: "policy.minLeadMinutes", message: "Минимальный запас: целое число минут ≥ 0" });
  return out;
}

export function validateReceipt(d: WizardDraft): FieldIssue[] {
  const out: FieldIssue[] = [];
  const tax = parseIntStrict(d.receipt.taxSystemCode);
  if (tax === null || tax < 1 || tax > 6) out.push({ path: "config.receipt.taxSystemCode", message: "Код СНО: 1–6" });
  const vat = parseIntStrict(d.receipt.vatCode);
  if (vat === null || vat < 1 || vat > 12) out.push({ path: "config.receipt.vatCode", message: "Код НДС: 1–12" });
  if (!d.receipt.paymentSubject.trim()) out.push({ path: "config.receipt.paymentSubject", message: "Укажите предмет расчёта" });
  if (!d.receipt.paymentMode.trim()) out.push({ path: "config.receipt.paymentMode", message: "Укажите способ расчёта" });
  return out;
}

/** Builds the POST /api/merchant/tenants body and double-checks it with the same zod schemas as the server. */
export function buildBody(d: WizardDraft): { body: CreateTenantBody | null; issues: FieldIssue[] } {
  const issues = [...validateProfile(d), ...validateDeliveryAndPolicy(d), ...validateReceipt(d)];
  if (issues.length) return { body: null, issues };
  const policy = {
    rescueBudgetMinor: rubToMinor(d.rescueBudgetRub) ?? 0,
    allowedActions: ALL_ACTIONS.filter((a) => d.allowedActions.includes(a)),
    requireBuyerConsentForItemChange: d.requireBuyerConsentForItemChange,
    requireBuyerConsentForPriceChange: d.requireBuyerConsentForPriceChange,
    recoveryApprover: d.recoveryApprover,
    minLeadMinutes: parseIntStrict(d.minLeadMinutes) ?? 0,
    refundsRequireHuman: true as const,
  };
  const config = {
    businessType: d.businessType.trim(),
    greeting: d.greeting.trim(),
    categories: splitCategories(d.categories),
    deliveryOptions: d.delivery.map((o) => ({
      id: o.id.trim(),
      name: o.name.trim(),
      provider: o.provider.trim(),
      etaMinutes: parseIntStrict(o.etaMinutes) ?? 0,
      priceMinor: rubToMinor(o.priceRub) ?? 0,
    })),
    receipt: {
      enabled: d.receipt.enabled,
      taxSystemCode: parseIntStrict(d.receipt.taxSystemCode) ?? 0,
      vatCode: parseIntStrict(d.receipt.vatCode) ?? 0,
      paymentSubject: d.receipt.paymentSubject.trim(),
      paymentMode: d.receipt.paymentMode.trim(),
    },
    agentNotes: d.agentNotes.trim(),
    features: { aiMode: true, baselineMode: true, demoOrdersWithoutPayment: true },
  };
  const p = MerchantPolicySchema.safeParse(policy);
  const c = TenantConfigSchema.safeParse(config);
  if (!p.success) issues.push(...p.error.issues.map((i) => ({ path: ["policy", ...i.path].join("."), message: i.message })));
  if (!c.success) issues.push(...c.error.issues.map((i) => ({ path: ["config", ...i.path].join("."), message: i.message })));
  if (!p.success || !c.success) return { body: null, issues };
  return { body: { slug: d.slug.trim(), name: d.name.trim(), timezone: d.timezone.trim(), currency: "RUB", policy: p.data, config: c.data }, issues: [] };
}

export const TAX_SYSTEMS: [string, string][] = [
  ["1", "1 — ОСН (общая)"],
  ["2", "2 — УСН «доходы»"],
  ["3", "3 — УСН «доходы минус расходы»"],
  ["4", "4 — ЕНВД"],
  ["5", "5 — ЕСХН"],
  ["6", "6 — Патент"],
];

export const VAT_CODES: [string, string][] = [
  ["1", "1 — без НДС"],
  ["2", "2 — НДС 0%"],
  ["3", "3 — НДС 10%"],
  ["4", "4 — НДС 20%"],
  ["5", "5 — НДС 10/110"],
  ["6", "6 — НДС 20/120"],
  ["7", "7 — НДС 5%"],
  ["8", "8 — НДС 7%"],
  ["9", "9 — НДС 5/105"],
  ["10", "10 — НДС 7/107"],
  ["11", "11 — НДС 22%"],
  ["12", "12 — НДС 22/122"],
];

export const PAYMENT_SUBJECTS: [string, string][] = [
  ["commodity", "commodity — товар"],
  ["excise", "excise — подакцизный товар"],
  ["job", "job — работа"],
  ["service", "service — услуга"],
  ["payment", "payment — платёж"],
  ["composite", "composite — несколько предметов расчёта"],
  ["another", "another — другое"],
];

export const PAYMENT_MODES: [string, string][] = [
  ["full_prepayment", "full_prepayment — полная предоплата"],
  ["partial_prepayment", "partial_prepayment — частичная предоплата"],
  ["advance", "advance — аванс"],
  ["full_payment", "full_payment — полный расчёт"],
  ["partial_payment", "partial_payment — частичный расчёт и кредит"],
  ["credit", "credit — кредит"],
  ["credit_payment", "credit_payment — выплата по кредиту"],
];
