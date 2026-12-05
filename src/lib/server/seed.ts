import "server-only";
import { db, tx } from "./db";
import { env } from "./env";
import { catalog, integrations, merchants } from "./repo";
import type { MerchantPolicy, TenantConfig } from "@/lib/domain/schemas";

/**
 * Seed data for two demo tenants. All values are DEMO / SEED values (see docs/spec/10_SOURCE_REGISTER.md),
 * not real business data.
 */

const floristPolicy: MerchantPolicy = {
  rescueBudgetMinor: 50_000,
  allowedActions: ["replace_delivery_provider", "notify_customer"],
  requireBuyerConsentForItemChange: true,
  requireBuyerConsentForPriceChange: true,
  recoveryApprover: "AGENT_WITHIN_POLICY",
  minLeadMinutes: 90,
  refundsRequireHuman: true,
};

const floristConfig: TenantConfig = {
  businessType: "Цветочный магазин с доставкой по городу",
  greeting: "Расскажите, по какому поводу нужны цветы, к какому времени и в какой бюджет — я подберу букет из нашего каталога.",
  categories: ["Букеты", "Композиции", "Открытки"],
  deliveryOptions: [
    { id: "standard", name: "Курьер, стандарт", provider: "Demo Courier Standard", etaMinutes: 150, priceMinor: 0 },
    { id: "express", name: "Курьер, экспресс", provider: "Demo Courier Express", etaMinutes: 75, priceMinor: 49_000 },
  ],
  receipt: { enabled: true, taxSystemCode: 1, vatCode: 1, paymentSubject: "commodity", paymentMode: "full_prepayment" },
  agentNotes: "Магазин собирает букеты в день заказа. Замена цветов в букете — только с согласия покупателя.",
  features: { aiMode: true, baselineMode: true, demoOrdersWithoutPayment: true },
};

const bakeryPolicy: MerchantPolicy = {
  rescueBudgetMinor: 30_000,
  allowedActions: ["replace_delivery_provider", "upgrade_delivery_speed", "notify_customer"],
  requireBuyerConsentForItemChange: true,
  requireBuyerConsentForPriceChange: true,
  recoveryApprover: "AGENT_WITHIN_POLICY",
  minLeadMinutes: 180,
  refundsRequireHuman: true,
};

const bakeryConfig: TenantConfig = {
  businessType: "Кондитерская: торты и десерты на заказ",
  greeting: "Подскажите, для какого события нужен торт, на сколько гостей, к какому времени и есть ли ограничения по составу.",
  categories: ["Торты", "Пирожные", "Наборы"],
  deliveryOptions: [
    { id: "standard", name: "Доставка кондитерской", provider: "Demo Bakery Delivery", etaMinutes: 240, priceMinor: 0 },
    { id: "taxi", name: "Срочная доставка", provider: "Demo Taxi Courier", etaMinutes: 120, priceMinor: 35_000 },
  ],
  receipt: { enabled: true, taxSystemCode: 2, vatCode: 1, paymentSubject: "commodity", paymentMode: "full_prepayment" },
  agentNotes: "Состав и аллергены — только по подтверждённым атрибутам. Если данных нет, говорим об этом прямо.",
  features: { aiMode: true, baselineMode: true, demoOrdersWithoutPayment: true },
};

type SeedItem = {
  sku: string;
  name: string;
  description: string;
  category: string;
  priceMinor: number;
  stock: number;
  attributes: Record<string, string | number | boolean>;
};

const floristCatalog: SeedItem[] = [
  {
    sku: "bouquet-classic",
    name: "Букет «Классика»",
    description: "15 красных и белых роз с эвкалиптом в крафтовой упаковке. Подходит для юбилея и поздравления родителей.",
    category: "Букеты",
    priceMinor: 350_000,
    stock: 6,
    attributes: { flowers: "розы", colors: "красный, белый", size: "средний", occasion: "юбилей, день рождения", prepMinutes: 30 },
  },
  {
    sku: "bouquet-tender",
    name: "Букет «Нежность»",
    description: "Пионовидные розы и эустома в пастельных тонах.",
    category: "Букеты",
    priceMinor: 390_000,
    stock: 3,
    attributes: { flowers: "пионовидные розы, эустома", colors: "розовый, кремовый", size: "средний", occasion: "день рождения, свидание", prepMinutes: 40 },
  },
  {
    sku: "bouquet-premium",
    name: "Букет «Премиум»",
    description: "51 роза сорта Red Naomi в шляпной коробке.",
    category: "Букеты",
    priceMinor: 890_000,
    stock: 2,
    attributes: { flowers: "розы", colors: "красный", size: "большой", occasion: "юбилей, свадьба", prepMinutes: 60 },
  },
  {
    sku: "bouquet-spring",
    name: "Букет «Весна»",
    description: "Тюльпаны и мимоза, сезонный букет.",
    category: "Букеты",
    priceMinor: 240_000,
    stock: 0,
    attributes: { flowers: "тюльпаны, мимоза", colors: "жёлтый", size: "малый", occasion: "8 марта", prepMinutes: 20 },
  },
  {
    sku: "bouquet-field",
    name: "Букет «Полевой»",
    description: "Ромашки, лаванда и колоски — лёгкий букет без роз.",
    category: "Букеты",
    priceMinor: 280_000,
    stock: 5,
    attributes: { flowers: "ромашки, лаванда", colors: "белый, сиреневый", size: "средний", occasion: "любой повод", prepMinutes: 25 },
  },
  {
    sku: "box-roses",
    name: "Композиция в коробке «Комплимент»",
    description: "Розы и гортензия в коробке с флористической губкой — не нужна ваза.",
    category: "Композиции",
    priceMinor: 420_000,
    stock: 4,
    attributes: { flowers: "розы, гортензия", colors: "розовый", size: "средний", occasion: "юбилей, офис", prepMinutes: 45 },
  },
  {
    sku: "card-handwritten",
    name: "Открытка с текстом от руки",
    description: "Флорист подпишет открытку вашим текстом.",
    category: "Открытки",
    priceMinor: 25_000,
    stock: 100,
    attributes: { addon: true, prepMinutes: 5 },
  },
];

const bakeryCatalog: SeedItem[] = [
  {
    sku: "cake-chocolate",
    name: "Торт «Шоколадный»",
    description: "Шоколадный бисквит с ганашем, 1,2 кг, на 8–10 гостей.",
    category: "Торты",
    priceMinor: 240_000,
    stock: 4,
    attributes: { weightKg: 1.2, servings: "8–10", allergensVerified: false, prepMinutes: 60 },
  },
  {
    sku: "cake-napoleon",
    name: "Торт «Наполеон»",
    description: "Слоёный торт с заварным кремом, 1,5 кг.",
    category: "Торты",
    priceMinor: 280_000,
    stock: 3,
    attributes: { weightKg: 1.5, servings: "10–12", allergens: "глютен, молоко, яйца", containsNuts: false, allergensVerified: true, prepMinutes: 60 },
  },
  {
    sku: "cake-honey-nut",
    name: "Торт «Медовик с орехами»",
    description: "Медовые коржи, сметанный крем, грецкий орех.",
    category: "Торты",
    priceMinor: 260_000,
    stock: 2,
    attributes: { weightKg: 1.3, servings: "8–10", allergens: "глютен, молоко, яйца, орехи", containsNuts: true, allergensVerified: true, prepMinutes: 60 },
  },
  {
    sku: "eclairs-set",
    name: "Набор эклеров (6 шт.)",
    description: "Ассорти: ваниль, шоколад, солёная карамель.",
    category: "Пирожные",
    priceMinor: 120_000,
    stock: 10,
    attributes: { pieces: 6, allergensVerified: false, prepMinutes: 20 },
  },
  {
    sku: "macarons-box",
    name: "Коробка макарон (12 шт.)",
    description: "Миндальное печенье, 6 вкусов.",
    category: "Наборы",
    priceMinor: 150_000,
    stock: 8,
    attributes: { pieces: 12, allergens: "миндаль, яйца, молоко", containsNuts: true, allergensVerified: true, prepMinutes: 10 },
  },
];

export const SEED_TENANTS = [
  { id: "florist-demo", slug: "florist-demo", name: "Florist Demo", timezone: "Europe/Moscow", currency: "RUB", policy: floristPolicy, config: floristConfig, catalog: floristCatalog, mcpSecretRef: "env:YOOKASSA_MCP_TOKEN" },
  { id: "bakery-demo", slug: "bakery-demo", name: "Bakery Demo", timezone: "Europe/Moscow", currency: "RUB", policy: bakeryPolicy, config: bakeryConfig, catalog: bakeryCatalog, mcpSecretRef: null },
] as const;

let seeded = false;

export function ensureSeeded() {
  if (seeded) return;
  const count = (db().prepare("SELECT COUNT(*) AS c FROM merchants").get() as { c: number }).c;
  if (count === 0) seedAll();
  seeded = true;
}

function seedAll() {
  tx(() => {
    for (const t of SEED_TENANTS) {
      merchants.upsert({ id: t.id, slug: t.slug, name: t.name, timezone: t.timezone, currency: t.currency, policy: t.policy, config: t.config, isSeed: true });
      for (const item of t.catalog) {
        catalog.upsert(t.id, { ...item, currency: "RUB", active: true });
      }
      // The live MCP token is referenced (never copied) from the server environment for the main demo tenant.
      const secretRef = t.id === env().DEMO_TENANT_ID ? "env:YOOKASSA_MCP_TOKEN" : t.mcpSecretRef;
      integrations.setSecret(t.id, secretRef, null);
    }
  });
}

/** Staff-only: wipe all operational data and restore seed tenants (for demo rehearsal). */
export function resetDemoData() {
  const d = db();
  tx(() => {
    for (const table of [
      "mcp_traces",
      "experiment_events",
      "timeline_events",
      "agent_actions",
      "agent_runs",
      "refunds",
      "payments",
      "promise_items",
      "promises",
      "carts",
      "conversations",
      "customer_sessions",
      "catalog_items",
      "merchant_integrations",
      "merchants",
    ]) {
      d.exec(`DELETE FROM ${table}`);
    }
  });
  seeded = false;
  ensureSeeded();
}
