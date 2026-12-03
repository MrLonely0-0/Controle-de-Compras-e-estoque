import { z } from "zod";
export type Role = "ADM_MASTER" | "ADM" | "OPERADOR" | "COMPRADOR" | "NUTRICIONISTA";
export type User = {
  id: string;
  name: string;
  role: Role;
  email?: string;
  active?: boolean;
  branch_ids?: string[];
};
export type Branch = {
  id: string;
  name: string;
  kind: "MATRIZ" | "FILIAL";
  address: string;
  logo_url: string;
  brand_color: string;
  active: boolean;
};
export type Item = {
  id: string;
  name: string;
  pdv_code?: string | null;
  category: string;
  unit: string;
  current_stock: string;
  min_stock: string;
  ideal_stock: string;
  deduction_mode: "AUTO" | "MANUAL";
  active: boolean;
  updated_at: string;
};
export type Req = {
  id: string;
  item_id: string;
  priority: string;
  status: string;
  requested_by: string;
  claimed_by_user_id: string | null;
  reported_remaining_qty: string | null;
  suggested_qty: string;
  notes: string;
  created_at: string;
};
export type Location = {
  id: string;
  name: string;
  type: string;
  neighborhood_city: string;
  notes: string;
  address?: string;
  latitude?: number | null;
  longitude?: number | null;
};
export type Price = {
  id: string;
  item_id: string;
  location_id: string;
  location_name: string;
  unit: string;
  unit_price_cents: number;
  created_at: string;
};
export type Purchase = {
  id: string;
  location_name: string;
  total_cents: number;
  completed_at: string;
  stock_updated: boolean;
};
export type Recipe = {
  id: string;
  name: string;
  consumer_code: string;
  review_required: boolean;
  additional_cost_cents: number | null;
  yield_quantity: number | string | null;
  sale_price_cents: number | null;
  items: { item_id: string; quantity: number; cost_cents?: number | null }[];
};
export type CatalogProduct = { id: string; name: string; pdv_code: string; price_cents: number | null; kind: "PRODUCT" | "COMBO"; active: boolean; options: { product_id: string; price_cents: number | null }[] };
export type StockMovement = {
  id: string;
  item_id: string;
  item_name: string;
  unit: string;
  user_id: string | null;
  user_name: string;
  user_role: Role;
  operation_id: string;
  movement_type: "INITIAL" | "MANUAL_ADJUSTMENT" | "MANUAL_DEDUCTION" | "SALE_DEDUCTION" | "PURCHASE_IN" | "STOCK_COUNT" | "IMPORT_IN";
  quantity: string;
  stock_before: string;
  stock_after: string;
  reason: string;
  source_id: string | null;
  created_at: string;
};
export type Audit = {
  id: string;
  user_name: string;
  user_role: Role;
  action: string;
  entity_type: string;
  entity_name: string;
  old_data: Record<string, unknown> | null;
  new_data: Record<string, unknown> | null;
  device_type: string;
  created_at: string;
};
export type Registration = {
  id: string;
  name: string;
  email: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  created_at: string;
  reviewed_at: string | null;
  approved_role: Role | null;
};
export type State = {
  categories: string[];
  branches: Branch[];
  active_branch: Branch | null;
  branch_required: boolean;
  branch_read_only: boolean;
  unassigned_selected: boolean;
  has_unassigned_data: boolean;
  unassigned_count: number;
  registrations: Registration[];
  user: User;
  settings: { auto_min_requests: boolean; allow_manual_in_sales: boolean };
  items: Item[];
  requests: Req[];
  locations: Location[];
  history: Price[];
  purchases: Purchase[];
  recipes: Recipe[];
  catalog: CatalogProduct[];
  audit: Audit[];
  movements: StockMovement[];
  users: User[];
};
export type Line = {
  requestId: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  total: number;
  priceBasis: "unit" | "total";
};
export type Operation = {
  type: string;
  data: unknown;
  operationId: string;
  userId: string;
  branchId?: string;
};
export const categories = [
  "Embalagens",
  "Proteínas",
  "Hortifrúti",
  "Mercearia",
  "Bebidas",
  "Molhos",
  "Limpeza",
  "Descartáveis",
];
export const units = ["un", "kg", "g", "L", "ml", "cx", "pct"];
const measurementUnits: Record<string, { family: "mass" | "volume"; factor: number }> = {
  g: { family: "mass", factor: 1 },
  kg: { family: "mass", factor: 1000 },
  ml: { family: "volume", factor: 1 },
  L: { family: "volume", factor: 1000 },
};
export const purchaseUnits = (stockUnit: string) =>
  stockUnit === "g" || stockUnit === "kg"
    ? ["kg", "g"]
    : stockUnit === "ml" || stockUnit === "L"
      ? ["L", "ml"]
      : [stockUnit];
export const preferredPurchaseUnit = (stockUnit: string) => purchaseUnits(stockUnit)[0];
export const convertQuantity = (quantity: number, from: string, to: string) => {
  if (from === to) return quantity;
  const source = measurementUnits[from], target = measurementUnits[to];
  if (!source || !target || source.family !== target.family)
    throw new Error(`Não é possível converter ${from} para ${to}.`);
  return quantity * source.factor / target.factor;
};
export const convertUnitPrice = (priceCents: number, from: string, to: string) =>
  priceCents / convertQuantity(1, from, to);
export const historyInUnit = (history: Price[], stockUnit: string, targetUnit: string) =>
  history.map((price) => ({
    ...price,
    unit_price_cents: convertUnitPrice(price.unit_price_cents, price.unit || stockUnit, targetUnit),
    unit: targetUnit,
  }));
export const roleNames: Record<Role, string> = {
  ADM_MASTER: "ADM Master",
  ADM: "Administrador",
  OPERADOR: "Operador",
  COMPRADOR: "Comprador",
  NUTRICIONISTA: "Nutricionista",
};
export const money = (v: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(
    v / 100,
  );
export const num = (v: string | number) =>
  Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 3 });
export const date = (v: string) =>
  new Date(v).toLocaleString("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
  });
export const readMoney = (s: string) => {
  const m = s.trim().match(/^(\d+)(?:[,.](\d{1,2}))?$/);
  return m
    ? Number(m[1]) * 100 + Number((m[2] || "").padEnd(2, "0"))
    : s.trim() === ""
      ? 0
      : NaN;
};
export const status = (i: Item) =>
  !i.active
    ? "Inativo"
    : Number(i.current_stock) === 0
      ? "Zerado"
      : Number(i.current_stock) < Number(i.min_stock)
        ? "Abaixo do mínimo"
        : "Normal";
export const minimum = (history: Price[]) =>
  history.reduce<Price | undefined>(
    (a, b) => (!a || b.unit_price_cents < a.unit_price_cents ? b : a),
    undefined,
  );
export const forms = {
  text: z.string().trim().min(1, "Preencha os campos obrigatórios."),
  reason: z.string().trim().min(1, "Informe o motivo da movimentação.").max(500, "O motivo pode ter até 500 caracteres."),
  quantity: z.coerce
    .number()
    .min(0, "Quantidade inválida.")
    .max(1000000)
    .refine(
      (n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 0.00001,
      "Use até três casas decimais.",
    ),
  price: z.number().int().min(0).max(100000000),
};
export async function api<T>(url: string, body?: unknown, branchId?: string): Promise<T> {
  const selectedBranch = branchId ?? read<string>("branch_id", "");
  const headers: Record<string, string> = {};
  if (selectedBranch) headers["X-Branch-ID"] = selectedBranch;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(
    `/api/${url}`,
    body === undefined
      ? { headers }
      : {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        },
  );
  if (!r.ok) {
    const j = await r.json().catch(() => null);
    throw Object.assign(new Error(j?.error || "Servidor indisponível."), {
      status: r.status,
    });
  }
  return r.json();
}
export function read<T>(k: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(k) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export const store = (k: string, v: unknown) =>
  localStorage.setItem(k, JSON.stringify(v));
