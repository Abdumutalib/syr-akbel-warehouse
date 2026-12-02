import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";



export const DEFAULT_PRICE_PER_KG = Number(process.env.WAREHOUSE_PRICE_PER_KG) || 10000;
export const DEFAULT_TRANSFER_VAT_RATE = 0.12;
export const STAFF_PERMISSION_KEYS = ["seller", "customers", "cash", "transfer", "admin_panel", "orders", "write_cash_sale", "write_transfer_sale"];

const HASH_ITERATIONS = 100000;
const HASH_KEY_LENGTH = 32;
const HASH_DIGEST = "sha256";
const HASH_SALT_BYTES = 16;

function hashCredential(value) {
  const salt = crypto.randomBytes(HASH_SALT_BYTES).toString("hex");
  const hash = crypto.pbkdf2Sync(String(value), salt, HASH_ITERATIONS, HASH_KEY_LENGTH, HASH_DIGEST).toString("hex");
  return `pbkdf2:${salt}:${hash}`;
}

function verifyCredentialHash(value, stored) {
  if (!stored) return false;
  if (!String(stored).startsWith("pbkdf2:")) {
    // Legacy plaintext comparison
    return String(stored) === String(value);
  }
  const [, salt, expectedHash] = String(stored).split(":");
  if (!salt || !/^[a-f0-9]{64}$/i.test(expectedHash || "")) return false;
  const hash = crypto.pbkdf2Sync(String(value), salt, HASH_ITERATIONS, HASH_KEY_LENGTH, HASH_DIGEST).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(expectedHash, "hex"));
}

function isHashedCredential(value) {
  return Boolean(value && String(value).startsWith("pbkdf2:"));
}

function migrateCredentialIfNeeded(account, field, value) {
  if (account[field] && !isHashedCredential(account[field]) && String(account[field]) === String(value)) {
    account[field] = hashCredential(value);
    return true;
  }
  return false;
}

function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function defaultTransferPrice(cashPricePerKg) {
  return Math.round(Number(cashPricePerKg || DEFAULT_PRICE_PER_KG) * (1 + DEFAULT_TRANSFER_VAT_RATE));
}

function sanitizePricePerKg(value, message = "Narx noto'g'ri") {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(message);
  }
  return Math.round(amount);
}

function normalizeWarehousePricingInput(input, fallbackCashPricePerKg = DEFAULT_PRICE_PER_KG) {
  if (typeof input === "number") {
    const pricePerKg = sanitizePricePerKg(input);
    return {
      cashPricePerKg: pricePerKg,
      transferPricePerKg: pricePerKg,
    };
  }
  const source = input && typeof input === "object" ? input : {};
  const fallbackCash = sanitizePricePerKg(fallbackCashPricePerKg);
  const cashPricePerKg = source.cashPricePerKg == null
    ? fallbackCash
    : sanitizePricePerKg(source.cashPricePerKg, "Naqd narx noto'g'ri");
  const transferPricePerKg = source.transferPricePerKg == null
    ? defaultTransferPrice(cashPricePerKg)
    : sanitizePricePerKg(source.transferPricePerKg, "O'tkazma narx noto'g'ri");
  return {
    cashPricePerKg,
    transferPricePerKg,
  };
}

function resolveWarehousePricing(pricingInput, state = null) {
  if (pricingInput !== undefined) {
    return normalizeWarehousePricingInput(pricingInput);
  }
  const warehousePricing = state?.warehouse || {};
  return normalizeWarehousePricingInput(warehousePricing);
}

function normalizeTransactionPriceType(value) {
  const priceType = String(value || "").trim().toLocaleLowerCase("en-US");
  if (!priceType) {
    return null;
  }
  if (priceType !== "cash" && priceType !== "transfer") {
    throw new Error("Narx turi noto'g'ri");
  }
  return priceType;
}

function resolveTransactionPriceType(payload = {}, user = null) {
  const explicitType = normalizeTransactionPriceType(payload.priceType);
  if (explicitType) {
    return explicitType;
  }
  const cashPaidAmount = Number(payload.cashPaidAmount || 0);
  const transferPaidAmount = Number(payload.transferPaidAmount || 0);
  if (transferPaidAmount > 0 && cashPaidAmount <= 0) {
    return "transfer";
  }
  if (cashPaidAmount > 0 && transferPaidAmount <= 0) {
    return "cash";
  }
  const paymentCategories = normalizeCustomerPaymentCategories(
    user?.paymentCategories || payload.paymentCategories || []
  );
  if (paymentCategories.length === 1) {
    return paymentCategories[0];
  }
  return "cash";
}

function getTransactionPricePerKg(pricing, priceType) {
  return priceType === "transfer"
    ? pricing.transferPricePerKg
    : pricing.cashPricePerKg;
}

function calculateTransactionTotalPrice(entry, pricing, user = null) {
  if (Number(entry.amountKg || 0) <= 0) {
    return 0;
  }
  const effectivePricing = resolveCustomerPricing(user, pricing);
  const priceType = resolveTransactionPriceType(entry, user);
  return Math.round(Number(entry.amountKg || 0) * getTransactionPricePerKg(effectivePricing, priceType));
}


  function resolveSummaryDateKey(input) {
    if (typeof input === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
      return input.trim();
    }
    return new Date().toISOString().slice(0, 10);
  }

  function matchesSummaryDate(entry, dateKey) {
    const timestamp = String(entry?.approvedAt || entry?.createdAt || entry?.receivedAt || "").trim();
    return Boolean(timestamp) && timestamp.slice(0, 10) === dateKey;
  }

  function matchesOperatorActivity(entry, operator) {
    if (!operator || typeof operator !== "object") {
      return true;
    }
    if (operator.id != null && Number(entry?.operatorId) === Number(operator.id)) {
      return true;
    }
    const username = normalizeUsername(operator.username);
    return Boolean(username) && normalizeUsername(entry?.operatorUsername) === username;
  }

  export function summarizeOperatorDailyActivity(state, operator, options = {}) {
    const pricing = resolveWarehousePricing(options.pricing, state);
    const dateKey = resolveSummaryDateKey(options.dateKey);
    const approvedTransactions = (Array.isArray(state.transactions) ? state.transactions : [])
      .filter((entry) => entry.status === "approved")
      .filter((entry) => matchesSummaryDate(entry, dateKey))
      .filter((entry) => matchesOperatorActivity(entry, operator));

    const summary = approvedTransactions.reduce((result, entry) => {
      const user = state.users.find((candidate) => candidate.id === entry.userId) || null;
      const priceType = resolveTransactionPriceType(entry, user);
      const totalPrice = calculateTransactionTotalPrice(entry, pricing, user);
      const blocks = Number(entry.blockCount || 0);

      if (((entry.kind || "sale") === "sale" || entry.kind === "return") && Number(entry.amountKg || 0) > 0) {
        const isReturn = entry.kind === "return";
        const mult = isReturn ? -1 : 1;
        result.totalBlocks += blocks * mult;
        result.totalSales += totalPrice * mult;
        if (priceType === "transfer") {
          result.transferBlocks += blocks * mult;
          result.transferSales += totalPrice * mult;
        } else {
          result.cashBlocks += blocks * mult;
          result.cashSales += totalPrice * mult;
        }
      }
      return result;
    }, {
      dateKey,
      cashBlocks: 0,
      transferBlocks: 0,
      totalBlocks: 0,
      cashSales: 0,
      transferSales: 0,
      totalSales: 0,
      cashSubmitted: 0,
      transferSubmitted: 0,
      submittedTotal: 0,
      difference: 0,
    });

    const handoffs = (Array.isArray(state.sellerCashHandoffs) ? state.sellerCashHandoffs : [])
      .filter((entry) => matchesSummaryDate(entry, dateKey))
      .filter((entry) => matchesOperatorActivity(entry, operator));

    for (const handoff of handoffs) {
      const amount = Number(handoff.amount || 0);
      summary.cashSubmitted += amount;
      summary.submittedTotal += amount;
    }

    summary.difference = Math.round(summary.totalSales - summary.submittedTotal);
    return summary;
  }
function initialState() {
  return {
    users: [],
    deletedCustomers: [],
    staffAccounts: [],
    orders: [],
    transactions: [],
    telegramMessages: [],
    idempotencyRequests: [],
    sellerCashHandoffs: [],
    stockReceipts: [],
    warehouse: {
      currentStockKg: 0,
      cashPricePerKg: DEFAULT_PRICE_PER_KG,
      transferPricePerKg: defaultTransferPrice(DEFAULT_PRICE_PER_KG),
    },
    lastIds: {
      handoff: 0,
      receipt: 0,
      staff: 0,
      user: 0,
      order: 0,
      transaction: 0,
      telegramMsg: 0,
    },
  };
}

export function normalizeWarehouseState(parsed = {}) {
  const transactions = Array.isArray(parsed.transactions)
    ? parsed.transactions.map(normalizeStoredTransaction)
    : [];
  const inferredCustomerOwner = new Map();
  for (const entry of transactions) {
    if (entry?.operatorRole !== "seller") {
      continue;
    }
    const operatorId = Number(entry?.operatorId);
    if (!Number.isFinite(operatorId) || operatorId <= 0) {
      continue;
    }
    inferredCustomerOwner.set(Number(entry.userId), {
      ownerOperatorId: operatorId,
      ownerOperatorUsername: String(entry?.operatorUsername || "").trim() || null,
      ownerOperatorFullName: String(entry?.operatorFullName || "").trim() || null,
    });
  }
  const warehousePricing = normalizeWarehousePricingInput(parsed.warehouse || {});
  const parsedStock = Array.isArray(parsed.stock) ? parsed.stock : [];
  const cheeseStock = parsedStock.find((item) => item?.id === "cheese") || null;
  const rawWarehouseStock = parsed.warehouse?.currentStockKg;
  const warehouseStock = rawWarehouseStock == null || rawWarehouseStock === "" ? NaN : Number(rawWarehouseStock);
  const stockFallback = cheeseStock?.quantity == null || cheeseStock?.quantity === "" ? NaN : Number(cheeseStock.quantity);
  const currentStockKg = Number.isFinite(warehouseStock)
    ? warehouseStock
    : (Number.isFinite(stockFallback) ? stockFallback : 0);
  const stockItems = parsedStock.length
    ? parsedStock.map((item) => item?.id === "cheese" ? { ...item, quantity: currentStockKg } : item)
    : [{ id: "cheese", name: "Pishloq", quantity: currentStockKg }];
  if (!stockItems.some((item) => item?.id === "cheese")) {
    stockItems.unshift({ id: "cheese", name: "Pishloq", quantity: currentStockKg });
  }
  return {
    ...initialState(),
    ...parsed,
    stock: stockItems,
    users: Array.isArray(parsed.users)
      ? parsed.users.map((user) => {
          const normalizedUser = {
            ...normalizeCustomerProfile(user),
            paymentCategories: normalizeCustomerPaymentCategories(user?.paymentCategories || []),
          };
          const inferredOwner = inferredCustomerOwner.get(Number(normalizedUser.id));
          if (normalizedUser.ownerOperatorId == null && inferredOwner) {
            normalizedUser.ownerOperatorId = inferredOwner.ownerOperatorId;
            normalizedUser.ownerOperatorUsername = inferredOwner.ownerOperatorUsername;
            normalizedUser.ownerOperatorFullName = inferredOwner.ownerOperatorFullName;
          }
          const pricing = normalizeWarehousePricingInput(parsed.warehouse || {});
          const debtInfo = recalculateDebtBreakdown({ transactions, users: [] }, normalizedUser.id, pricing);
          return {
            ...normalizedUser,
            _debtCache: debtInfo,
          };
        })
      : [],
    deletedCustomers: Array.isArray(parsed.deletedCustomers)
      ? parsed.deletedCustomers.map((entry) => ({
          ...entry,
          customer: {
            ...normalizeCustomerProfile(entry.customer || {}),
            paymentCategories: normalizeCustomerPaymentCategories(entry?.customer?.paymentCategories || []),
          },
          transactions: Array.isArray(entry.transactions)
            ? entry.transactions.map(normalizeStoredTransaction)
            : [],
          restoredStockKg: Number(entry?.restoredStockKg || 0),
          deletedAt: entry?.deletedAt || null,
        }))
      : [],
    stockReceipts: Array.isArray(parsed.stockReceipts)
      ? parsed.stockReceipts.map(normalizeStoredReceipt).filter((entry) => entry.id > 0)
      : [],
    sellerCashHandoffs: Array.isArray(parsed.sellerCashHandoffs)
      ? parsed.sellerCashHandoffs.map(normalizeStoredSellerCashHandoff).filter((entry) => entry.id > 0)
      : [],
    orders: Array.isArray(parsed.orders)
      ? parsed.orders.map(normalizeStoredOrder).filter((entry) => entry.id > 0)
      : [],
    telegramMessages: Array.isArray(parsed.telegramMessages)
      ? parsed.telegramMessages
      : [],
    transactions,
    idempotencyRequests: Array.isArray(parsed.idempotencyRequests)
      ? parsed.idempotencyRequests
          .map(normalizeStoredIdempotencyEntry)
          .filter(Boolean)
      : [],
    warehouse: {
      ...initialState().warehouse,
      ...(parsed.warehouse || {}),
      currentStockKg,
      cashPricePerKg: warehousePricing.cashPricePerKg,
      transferPricePerKg: warehousePricing.transferPricePerKg,
    },
    lastIds: {
      ...initialState().lastIds,
      ...(parsed.lastIds || {}),
    },
  };
}

function normalizeStoredOrder(entry) {
  return {
    id: Number(entry?.id || 0),
    customerName: String(entry?.customerName || '').trim() || null,
    organizationName: String(entry?.organizationName || '').trim() || null,
    taxId: String(entry?.taxId || '').trim() || null,
    phone: String(entry?.phone || '').trim() || null,
    note: String(entry?.note || '').trim(),
    createdAt: entry?.createdAt || null,
    operatorId: entry?.operatorId == null ? null : Number(entry.operatorId),
    operatorUsername: String(entry?.operatorUsername || '').trim() || null,
    operatorFullName: String(entry?.operatorFullName || '').trim() || null,
    operatorRole: String(entry?.operatorRole || '').trim().toLocaleLowerCase('en-US') || null,
  };
}

function normalizeStoredReceipt(entry) {
  const amountKg = Number(entry?.amountKg || 0);
  const rawBlockCount = Number(entry?.blockCount);
  const rawPricePerKg = Number(entry?.pricePerKg);
  const pricePerKg = Number.isFinite(rawPricePerKg) && rawPricePerKg > 0
    ? Math.round(rawPricePerKg)
    : null;
  const rawTotalPrice = Number(entry?.totalPrice);
  return {
    id: Number(entry?.id || 0),
    amountKg,
    blockCount: Number.isFinite(rawBlockCount) && rawBlockCount > 0 ? Math.round(rawBlockCount) : 0,
    pricePerKg,
    totalPrice: pricePerKg == null
      ? null
      : (Number.isFinite(rawTotalPrice) && rawTotalPrice > 0
          ? Math.round(rawTotalPrice)
          : Math.round(amountKg * pricePerKg)),
    note: String(entry?.note || "").trim(),
    receivedAt: entry?.receivedAt || null,
    kind: entry?.kind || "receipt",
  };
}

function normalizeStoredSellerCashHandoff(entry) {
  return {
    id: Number(entry?.id || 0),
    amount: Math.max(0, Math.round(Number(entry?.amount || 0))),
    note: String(entry?.note || "").trim(),
    receivedAt: entry?.receivedAt || null,
    ...normalizeTransactionOperator(entry),
  };
}

function normalizeStoredIdempotencyEntry(entry) {
  const key = String(entry?.key || "").trim();
  const fingerprint = String(entry?.fingerprint || "").trim();
  if (!key || !fingerprint) {
    return null;
  }
  const statusCode = Number(entry?.statusCode || 0);
  return {
    key,
    fingerprint,
    statusCode: Number.isFinite(statusCode) && statusCode > 0 ? Math.round(statusCode) : 200,
    responseBody:
      entry && typeof entry.responseBody === "object" && entry.responseBody !== null
        ? entry.responseBody
        : { ok: true },
    createdAt: entry?.createdAt || new Date().toISOString(),
  };
}

function normalizePaymentBreakdown(input) {
  if (input != null && typeof input === "object" && !Array.isArray(input)) {
    const cashPaidAmount = Number(input.cashPaidAmount || 0);
    const transferPaidAmount = Number(input.transferPaidAmount || 0);
    if (!Number.isFinite(cashPaidAmount) || cashPaidAmount < 0) {
      throw new Error("Naqd summa noto'g'ri");
    }
    if (!Number.isFinite(transferPaidAmount) || transferPaidAmount < 0) {
      throw new Error("O'tkazma summasi noto'g'ri");
    }
    return {
      cashPaidAmount: Math.round(cashPaidAmount),
      transferPaidAmount: Math.round(transferPaidAmount),
    };
  }

  const paidAmount = Number(input || 0);
  if (!Number.isFinite(paidAmount) || paidAmount < 0) {
    throw new Error("To'lov summasi noto'g'ri");
  }
  return {
    cashPaidAmount: Math.round(paidAmount),
    transferPaidAmount: 0,
  };
}

function sanitizeTransactionPhoto(photo) {
  if (!photo || typeof photo !== "object") {
    return null;
  }
  const id = String(photo.id || "").trim();
  const originalName = String(photo.originalName || "").trim();
  const mimeType = String(photo.mimeType || "").trim().toLocaleLowerCase("en-US");
  const url = String(photo.url || photo.dataUrl || "").trim();
  const fileName = String(photo.fileName || originalName || id || "").trim();
  if (!fileName || !mimeType || !url) {
    return null;
  }
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mimeType) ||
      !/^(?:\/warehouse\/uploads\/[a-z0-9_-]+\.(?:jpg|jpeg|png|webp|gif)|data:image\/(?:jpeg|png|webp|gif);base64,[a-z0-9+/=\s]+)$/i.test(url)) {
    return null;
  }
  const sizeBytes = Number(photo.sizeBytes || 0);
  return {
    id: id || fileName,
    fileName,
    mimeType,
    originalName: originalName || null,
    sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? Math.round(sizeBytes) : 0,
    capturedAt: photo.capturedAt || null,
    url,
  };
}

function sanitizeTransactionPhotos(input) {
  const source = Array.isArray(input) ? input : [input];
  return source
    .map((entry) => sanitizeTransactionPhoto(entry))
    .filter(Boolean);
}

function normalizeCustomerPaymentCategories(input) {
  const values = Array.isArray(input) ? input : [input];
  const categories = new Set();
  for (const value of values) {
    const normalized = String(value || "").trim().toLocaleLowerCase("en-US");
    if (!normalized) {
      continue;
    }
    if (normalized === "cash") {
      categories.add("cash");
      continue;
    }
    if (normalized === "transfer") {
      categories.add("transfer");
      continue;
    }
    if (normalized === "both") {
      categories.add("cash");
      categories.add("transfer");
      continue;
    }
    throw new Error("Mijoz toifasi noto'g'ri");
  }
  return Array.from(categories).sort();
}

function hasOwn(payload, key) {
  return Object.prototype.hasOwnProperty.call(payload, key);
}

export function extractNameAndAmount(text) {
  const input = String(text || "").trim();
  const kgMatch = input.match(/(\d+(?:[.,]\d+)?)\s*(?:kg|кг|кило)/i);
  if (!kgMatch) {
    throw new Error("Kg topilmadi");
  }
  const amountKg = Number(kgMatch[1].replace(",", "."));
  if (!Number.isFinite(amountKg) || amountKg <= 0) {
    throw new Error("Kg noto'g'ri");
  }

  const nameMatch = input.match(/^([\p{L}\s]+?)\s*(?:\d+(?:[.,]\d+)?\s*(?:kg|кг|кило))/iu);
  let name = "Номаълум";
  if (nameMatch?.[1]) {
    name = nameMatch[1].trim().replace(/(га|ка|нинг|дан)$/iu, "").trim();
  } else {
    const afterMatch = input.match(/(?:kg|кг|кило)\s+([\p{L}\s]+)/iu);
    if (afterMatch?.[1]) {
      name = afterMatch[1].trim();
    }
  }

  return {
    name,
    amountKg,
  };
}

function normalizeStoredTransaction(entry) {
  const amountKg = Number(entry?.amountKg || 0);
  const rawTotalPrice = Number(entry?.totalPrice);
  const totalPrice = Number.isFinite(rawTotalPrice) && rawTotalPrice >= 0
    ? Math.round(rawTotalPrice)
    : null;
  const rawPricePerKg = Number(entry?.pricePerKg);
  const pricePerKg = Number.isFinite(rawPricePerKg) && rawPricePerKg > 0
    ? Math.round(rawPricePerKg)
    : (amountKg > 0 && totalPrice != null
        ? Math.round(totalPrice / amountKg)
        : null);
  const legacyPaid = Number(entry?.paidAmount || 0);
  const cashPaidAmount = Number(entry?.cashPaidAmount ?? legacyPaid);
  const transferPaidAmount = Number(entry?.transferPaidAmount || 0);
  const rawBlockCount = Number(entry?.blockCount);
  return {
    ...entry,
    operatorId: entry?.operatorId == null ? null : Number(entry.operatorId),
    operatorUsername: String(entry?.operatorUsername || "").trim() || null,
    operatorFullName: String(entry?.operatorFullName || "").trim() || null,
    operatorRole: String(entry?.operatorRole || "").trim().toLocaleLowerCase("en-US") || null,
    photos: sanitizeTransactionPhotos(entry?.photos || entry?.photo || []),
    photo: sanitizeTransactionPhotos(entry?.photos || entry?.photo || [])[0] || null,
    pricePerKg,
    totalPrice: totalPrice != null
      ? totalPrice
      : (amountKg > 0 && pricePerKg != null ? Math.round(amountKg * pricePerKg) : 0),
    cashPaidAmount: Number.isFinite(cashPaidAmount) ? cashPaidAmount : 0,
    transferPaidAmount: Number.isFinite(transferPaidAmount)
      ? transferPaidAmount
      : 0,
    blockCount: Number.isFinite(rawBlockCount)
      ? Math.max(0, Math.round(rawBlockCount))
      : ((entry?.kind || "sale") === "sale" && Number(entry?.amountKg || 0) > 0 ? 1 : 0),
    paidAmount:
      (Number.isFinite(cashPaidAmount) ? cashPaidAmount : 0) +
      (Number.isFinite(transferPaidAmount) ? transferPaidAmount : 0),
  };
}

function normalizeTransactionOperator(actor) {
  if (!actor || typeof actor !== "object") {
    return {
      operatorId: null,
      operatorUsername: null,
      operatorFullName: null,
      operatorRole: null,
    };
  }

  const operatorId = actor.id == null ? null : Number(actor.id);
  return {
    operatorId: Number.isFinite(operatorId) ? operatorId : null,
    operatorUsername: String(actor.username || "").trim() || null,
    operatorFullName: String(actor.fullName || actor.username || "").trim() || null,
    operatorRole: String(actor.role || "").trim().toLocaleLowerCase("en-US") || null,
  };
}

function normalizeBlockCount(value, message = "Blok soni noto'g'ri") {
  const blockCount = Number(value);
  if (!Number.isFinite(blockCount) || blockCount <= 0) {
    throw new Error(message);
  }
  return Math.round(blockCount);
}

export function loadWarehouseState(dbPath) {
  const resolvedPath = String(dbPath || process.env.WAREHOUSE_STATE_FILE || "data/warehouse.json");
  if (!fs.existsSync(resolvedPath)) {
    ensureParentDir(resolvedPath);
    const seed = initialState();
    saveWarehouseState(resolvedPath, seed);
    return seed;
  }
  const raw = fs.readFileSync(resolvedPath, "utf8");
  if (!raw.trim()) {
    return initialState();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const backupPath = `${resolvedPath}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(resolvedPath, backupPath); } catch {}
    try { fs.renameSync(resolvedPath, `${resolvedPath}.broken-${Date.now()}`); } catch {}
    console.error(`[FATAL] warehouse.json parse failed — backed up to ${backupPath}. Starting with empty state.`, err);
    return initialState();
  }
  return normalizeWarehouseState(parsed);
}

export function saveWarehouseState(dbPath, state) {
  const resolvedPath = String(dbPath || process.env.WAREHOUSE_STATE_FILE || "data/warehouse.json");
  ensureParentDir(resolvedPath);
  const serializableState = state && typeof state === "object" ? state : {};
  if (serializableState.warehouse) {
    const currentStockKg = Number(serializableState.warehouse.currentStockKg || 0);
    if (!Array.isArray(serializableState.stock)) {
      serializableState.stock = [];
    }
    const cheese = serializableState.stock.find((item) => item?.id === "cheese");
    if (cheese) {
      cheese.quantity = currentStockKg;
    } else {
      serializableState.stock.unshift({ id: "cheese", name: "Pishloq", quantity: currentStockKg });
    }
  }
  const tempPath = `${resolvedPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = JSON.stringify(serializableState, null, 2);
  fs.writeFileSync(tempPath, payload, "utf8");
  fs.renameSync(tempPath, resolvedPath);
}

const TELEGRAM_MESSAGES_MAX = 200;

export function recordTelegramMessage(state, { telegramId, customerName, text, type, result }) {
  if (!Array.isArray(state.telegramMessages)) {
    state.telegramMessages = [];
  }
  if (!state.lastIds) state.lastIds = {};
  state.lastIds.telegramMsg = (Number(state.lastIds.telegramMsg) || 0) + 1;
  state.telegramMessages.unshift({
    id: state.lastIds.telegramMsg,
    telegramId: telegramId ?? null,
    customerName: customerName ?? null,
    text: String(text || ""),
    type: type || "unknown",
    result: result || "ok",
    receivedAt: new Date().toISOString(),
  });
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  state.telegramMessages = state.telegramMessages.filter((msg) => msg.receivedAt >= twoDaysAgo);
  if (state.telegramMessages.length > TELEGRAM_MESSAGES_MAX) {
    state.telegramMessages = state.telegramMessages.slice(0, TELEGRAM_MESSAGES_MAX);
  }
}

export function listTelegramMessages(state, limit = 50) {
  if (!Array.isArray(state.telegramMessages)) return [];
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  return state.telegramMessages.filter((msg) => msg.receivedAt >= twoDaysAgo).slice(0, limit);
}

function normalizeName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleLowerCase("ru-RU");
}

function normalizeUsername(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, "")
    .toLocaleLowerCase("en-US");
}

function normalizeSellerBalanceVisibility(value) {
  return value === true;
}

function attachCustomerOwner(user, actor) {
  if (!user || !actor || typeof actor !== "object") {
    return;
  }
  if (String(actor.kind || "").trim().toLocaleLowerCase("en-US") === "admin") {
    return;
  }
  const role = String(actor.role || "").trim().toLocaleLowerCase("en-US");
  if (role !== "seller") {
    return;
  }
  const actorId = Number(actor.id);
  if (!Number.isFinite(actorId) || actorId <= 0) {
    throw new Error("Sotuvchi identifikatori topilmadi");
  }
  if (user.ownerOperatorId == null) {
    user.ownerOperatorId = actorId;
    user.ownerOperatorUsername = String(actor.username || "").trim() || null;
    user.ownerOperatorFullName = String(actor.fullName || actor.username || "").trim() || null;
    return;
  }
  if (Number(user.ownerOperatorId) !== actorId) {
    throw new Error("Bu mijoz boshqa sotuvchiga biriktirilgan");
  }
}

function normalizeCustomerTextList(input) {
  const source = Array.isArray(input) ? input : [input];
  const seen = new Set();
  const values = [];
  for (const entry of source) {
    const value = String(entry || "").trim();
    if (!value) {
      continue;
    }
    const key = value.toLocaleLowerCase("ru-RU");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    values.push(value);
  }
  return values;
}

function normalizeCustomerTelegramIds(input) {
  const source = Array.isArray(input) ? input : [input];
  const seen = new Set();
  const values = [];
  for (const entry of source) {
    if (entry == null || entry === "") {
      continue;
    }
    const value = Number(entry);
    if (!Number.isFinite(value)) {
      throw new Error("Telegram ID noto'g'ri");
    }
    const normalized = Math.trunc(value);
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    values.push(normalized);
  }
  return values;
}

function normalizeCustomerOrganizationName(value) {
  return String(value || "").trim() || null;
}

function normalizeCustomerTaxId(value) {
  return String(value || "").trim() || null;
}

function normalizeCustomerPricePerKg(value, message = "Mijoz narxi noto'g'ri") {
  if (value == null || value === "") {
    return null;
  }
  return sanitizePricePerKg(value, message);
}

function resolveCustomerPricing(user, pricingInput, state = null) {
  const pricing = resolveWarehousePricing(pricingInput, state);
  return {
    cashPricePerKg: user?.customCashPricePerKg ?? pricing.cashPricePerKg,
    transferPricePerKg: user?.customTransferPricePerKg ?? pricing.transferPricePerKg,
    customCashPricePerKg: user?.customCashPricePerKg ?? null,
    customTransferPricePerKg: user?.customTransferPricePerKg ?? null,
  };
}

function normalizeCustomerProfile(user = {}) {
  const fullNames = normalizeCustomerTextList(
    Array.isArray(user?.fullNames) && user.fullNames.length > 0
      ? user.fullNames
      : [user?.fullName]
  );
  const phones = normalizeCustomerTextList(
    Array.isArray(user?.phones) && user.phones.length > 0
      ? user.phones
      : [user?.phone]
  );
  const telegramIds = normalizeCustomerTelegramIds(
    Array.isArray(user?.telegramIds) && user.telegramIds.length > 0
      ? user.telegramIds
      : [user?.telegramId]
  );
  const ownerOperatorId =
    user?.ownerOperatorId == null
      ? null
      : Number(user.ownerOperatorId);
  return {
    ...user,
    organizationName: normalizeCustomerOrganizationName(user?.organizationName),
    taxId: normalizeCustomerTaxId(user?.taxId),
    customCashPricePerKg: normalizeCustomerPricePerKg(user?.customCashPricePerKg, "Mijozning naqd narxi noto'g'ri"),
    customTransferPricePerKg: normalizeCustomerPricePerKg(user?.customTransferPricePerKg, "Mijozning o'tkazma narxi noto'g'ri"),
    fullNames,
    phones,
    telegramIds,
    fullName: fullNames[0] || String(user?.fullName || "").trim() || "Номаълум",
    phone: phones[0] || null,
    telegramId: telegramIds[0] ?? null,
    telegramUsername: String(user?.telegramUsername || "").trim() || null,
    telegramFirstName: String(user?.telegramFirstName || "").trim() || null,
    ownerOperatorId: Number.isFinite(ownerOperatorId) ? ownerOperatorId : null,
    ownerOperatorUsername: String(user?.ownerOperatorUsername || "").trim() || null,
    ownerOperatorFullName: String(user?.ownerOperatorFullName || "").trim() || null,
    sellerCanViewBalance: normalizeSellerBalanceVisibility(user?.sellerCanViewBalance),
  };
}

function readCustomerFullNames(payload = {}) {
  const fullNames = normalizeCustomerTextList(
    hasOwn(payload, "fullNames") ? payload.fullNames : [payload.fullName]
  );
  if (!fullNames.length) {
    throw new Error("Mijoz ismini kiriting");
  }
  return fullNames;
}

function readCustomerPhones(payload = {}) {
  return normalizeCustomerTextList(
    hasOwn(payload, "phones") ? payload.phones : [payload.phone]
  );
}

function readCustomerTelegramIds(payload = {}) {
  return normalizeCustomerTelegramIds(
    hasOwn(payload, "telegramIds") ? payload.telegramIds : [payload.telegramId]
  );
}

function preferCustomerList(listValue, fallbackValue) {
  return Array.isArray(listValue) && listValue.length > 0
    ? listValue
    : [fallbackValue];
}

function userHasName(user, fullName) {
  const normalized = normalizeName(fullName);
  return normalizeCustomerTextList(user?.fullNames || [user?.fullName]).some(
    (entry) => normalizeName(entry) === normalized
  );
}

function nextId(state, kind) {
  state.lastIds[kind] += 1;
  return state.lastIds[kind];
}

function normalizeOptionalOrderText(value) {
  return String(value || '').trim() || null;
}

function normalizeOrderIdentity(payload = {}) {
  const customerName = normalizeOptionalOrderText(payload.customerName);
  const organizationName = normalizeOptionalOrderText(payload.organizationName);
  const taxId = normalizeOptionalOrderText(payload.taxId);
  if (!customerName && !organizationName && !taxId) {
    throw new Error("Mijoz nomi, tashkilot nomi yoki INN kiriting");
  }
  return {
    customerName,
    organizationName,
    taxId,
  };
}

function normalizeOrderPhone(value) {
  return String(value || '').trim() || null;
}

function normalizeOrderNote(value) {
  const note = String(value || '').trim();
  if (!note) {
    throw new Error("Zakaz matnini kiriting");
  }
  return note;
}

function sanitizeWarehouseOrder(entry) {
  return {
    id: entry.id,
    customerName: entry.customerName,
    organizationName: entry.organizationName || null,
    taxId: entry.taxId || null,
    phone: entry.phone,
    note: entry.note,
    createdAt: entry.createdAt,
    operatorId: entry.operatorId ?? null,
    operatorUsername: entry.operatorUsername || null,
    operatorFullName: entry.operatorFullName || null,
    operatorRole: entry.operatorRole || null,
  };
}

export function listWarehouseOrders(state) {
  return (Array.isArray(state.orders) ? state.orders : [])
    .map(sanitizeWarehouseOrder)
    .sort((left, right) => {
      const leftTime = new Date(left.createdAt || 0).getTime();
      const rightTime = new Date(right.createdAt || 0).getTime();
      return rightTime - leftTime || right.id - left.id;
    });
}

export function createWarehouseOrder(state, payload = {}, actor = null) {
  const identity = normalizeOrderIdentity(payload);
  const order = {
    id: nextId(state, 'order'),
    customerName: identity.customerName,
    organizationName: identity.organizationName,
    taxId: identity.taxId,
    phone: normalizeOrderPhone(payload.phone),
    note: normalizeOrderNote(payload.note),
    createdAt: new Date().toISOString(),
    ...normalizeTransactionOperator(actor),
  };
  if (!Array.isArray(state.orders)) {
    state.orders = [];
  }
  state.orders.push(order);
  return sanitizeWarehouseOrder(order);
}

export function updateWarehouseOrder(state, orderId, payload = {}, actor = null) {
  if (!Array.isArray(state.orders)) {
    throw new Error("Zakaz topilmadi");
  }
  const order = state.orders.find((entry) => entry.id === Number(orderId));
  if (!order) {
    throw new Error("Zakaz topilmadi");
  }
  if (hasOwn(payload, 'customerName') || hasOwn(payload, 'organizationName') || hasOwn(payload, 'taxId')) {
    const identity = normalizeOrderIdentity({
      customerName: hasOwn(payload, 'customerName') ? payload.customerName : order.customerName,
      organizationName: hasOwn(payload, 'organizationName') ? payload.organizationName : order.organizationName,
      taxId: hasOwn(payload, 'taxId') ? payload.taxId : order.taxId,
    });
    order.customerName = identity.customerName;
    order.organizationName = identity.organizationName;
    order.taxId = identity.taxId;
  }
  if (hasOwn(payload, 'phone')) {
    order.phone = normalizeOrderPhone(payload.phone);
  }
  if (hasOwn(payload, 'note')) {
    order.note = normalizeOrderNote(payload.note);
  }
  return sanitizeWarehouseOrder(order);
}

export function deleteWarehouseOrder(state, orderId) {
  if (!Array.isArray(state.orders)) {
    throw new Error("Zakaz topilmadi");
  }
  const idx = state.orders.findIndex((entry) => entry.id === Number(orderId));
  if (idx === -1) {
    throw new Error("Zakaz topilmadi");
  }
  const [order] = state.orders.splice(idx, 1);
  return { id: order.id, customerName: order.customerName };
}

function findOrCreateUser(state, fullName, telegramId = null, telegramUsername = null, telegramFirstName = null) {
  const normalized = normalizeName(fullName);
  let user = state.users.find((entry) => userHasName(entry, fullName));
  if (!user) {
    user = normalizeCustomerProfile({
      id: nextId(state, "user"),
      telegramId: telegramId ?? null,
      telegramUsername: telegramUsername ?? null,
      telegramFirstName: telegramFirstName ?? null,
      fullName,
      phone: null,
      location: null,
      paymentCategories: [],
      sellerCanViewBalance: false,
      createdAt: new Date().toISOString(),
    });
    state.users.push(user);
  } else {
    if (telegramId && !user.telegramId) {
      user.telegramId = telegramId;
      user.telegramIds = normalizeCustomerTelegramIds([...(user.telegramIds || []), telegramId]);
    }
    if (telegramUsername && !user.telegramUsername) {
      user.telegramUsername = telegramUsername;
    }
    if (telegramFirstName && !user.telegramFirstName) {
      user.telegramFirstName = telegramFirstName;
    }
  }
  return user;
}

function getUserById(state, userId) {
  return state.users.find((entry) => entry.id === Number(userId)) || null;
}

function normalizeStaffRole(value) {
  const role = String(value || "").trim().toLocaleLowerCase("en-US");
  if (role !== "seller" && role !== "accountant" && role !== "admin") {
    throw new Error("Rol faqat seller, accountant yoki admin bo'lishi mumkin");
  }
  return role;
}

function defaultPermissionsForRole(role) {
  if (role === "admin") {
    return [...STAFF_PERMISSION_KEYS];
  }
  if (role === "seller") {
    return ["seller", "customers", "orders", "write_cash_sale", "write_transfer_sale"];
  }
  if (role === "accountant") {
    return ["cash", "transfer", "customers", "orders"];
  }
  return [];
}

function normalizeStaffPermissions(input, role) {
  const source = Array.isArray(input) ? input : defaultPermissionsForRole(role);
  const deduped = [];
  for (const entry of source) {
    const permission = String(entry || "").trim().toLocaleLowerCase("en-US");
    if (!STAFF_PERMISSION_KEYS.includes(permission)) {
      throw new Error("Sahifa ruxsati noto'g'ri");
    }
    if (!deduped.includes(permission)) {
      deduped.push(permission);
    }
  }
  return deduped;
}

function hasEquivalentPermission(permissions, requiredPermission) {
  const permissionSet = new Set(Array.isArray(permissions)
    ? permissions.map((entry) => String(entry || "").trim().toLocaleLowerCase("en-US"))
    : []);
  const target = String(requiredPermission || "").trim().toLocaleLowerCase("en-US");
  if (!target) {
    return true;
  }
  if (permissionSet.has(target)) {
    return true;
  }
  return false;
}

function getAccountPermissions(account) {
  // Admin role always has full access to all permission keys
  if (String(account?.role || "").trim().toLocaleLowerCase("en-US") === "admin") {
    return [...STAFF_PERMISSION_KEYS];
  }
  return normalizeStaffPermissions(account?.permissions, account?.role);
}

function normalizeLinkPermission(value, role) {
  const permission = String(value || "").trim().toLocaleLowerCase("en-US");
  if (!permission || permission === "all" || permission === "universal") {
    return "all";
  }
  return normalizeStaffPermissions([permission], role)[0];
}

function sanitizeAccessLink(link) {
  return {
    id: link.id,
    permission: link.permission,
    token: link.token,
    createdAt: link.createdAt,
    revokedAt: link.revokedAt || null,
    unlockedAt: link.unlockedAt || null,
  };
}

function listAccountAccessLinks(account) {
  return (Array.isArray(account?.accessLinks) ? account.accessLinks : []).map(sanitizeAccessLink);
}

function sanitizeStaffAccount(account) {
  return {
    id: account.id,
    fullName: account.fullName,
    username: account.username,
    role: account.role,
    permissions: getAccountPermissions(account),
    accessLinks: listAccountAccessLinks(account),
    hasPin: Boolean(account.pin),
    createdAt: account.createdAt,
    createdBy: account.createdBy || "admin",
  };
}

export function listStaffAccounts(state) {
  return (Array.isArray(state.staffAccounts) ? state.staffAccounts : [])
    .map(sanitizeStaffAccount)
    .sort((left, right) => {
      if (left.role !== right.role) {
        return left.role.localeCompare(right.role, "en");
      }
      return left.fullName.localeCompare(right.fullName, "ru");
    });
}

export function createStaffAccount(state, payload = {}) {
  const fullName = String(payload.fullName || "").trim();
  const username = normalizeUsername(payload.username);
  const password = String(payload.password || "").trim();
  const role = normalizeStaffRole(payload.role);
  const permissions = normalizeStaffPermissions(payload.permissions, role);

  if (!fullName) {
    throw new Error("Xodim ismini kiriting");
  }
  if (!username) {
    throw new Error("Login kiriting");
  }
  if (password.length < 4) {
    throw new Error("Parol kamida 4 ta belgidan iborat bo'lsin");
  }
  const existing = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => normalizeUsername(entry.username) === username
  );
  if (existing) {
    throw new Error("Bu login band");
  }

  const normalizedPin = String(payload.pin || "").trim();
  if (normalizedPin && !/^\d{4,6}$/.test(normalizedPin)) {
    throw new Error("PIN 4-6 ta raqam bo\'lishi kerak");
  }
  const account = {
    id: nextId(state, "staff"),
    fullName,
    username,
    password: hashCredential(password),
    pin: normalizedPin ? hashCredential(normalizedPin) : null,
    role: role,
    permissions,
    accessLinks: [],
    createdAt: new Date().toISOString(),
    createdBy: String(payload.createdBy || "admin"),
  };
  state.staffAccounts.push(account);
  return sanitizeStaffAccount(account);
}

export function updateStaffAccountPin(state, staffId, pin) {
  const account = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => entry.id === Number(staffId)
  );
  if (!account) {
    throw new Error("Xodim topilmadi");
  }
  const normalizedPin = String(pin || "").trim();
  if (normalizedPin && !/^\d{4,6}$/.test(normalizedPin)) {
    throw new Error("PIN 4-6 ta raqam bo'lishi kerak");
  }
  if (normalizedPin && /^(\d)\1+$/.test(normalizedPin)) {
    throw new Error("PIN bir xil raqamlardan iborat bo'lmasligi kerak (masalan, 0000 yoki 1111)");
  }
  if (normalizedPin && /^(0123|1234|2345|3456|4567|5678|6789|9876|8765|7654|6543|5432|4321|3210)\d*$/.test(normalizedPin)) {
    throw new Error("PIN juda oddiy ketma-ketlikdan iborat bo'lmasligi kerak (masalan, 1234)");
  }
  account.pin = normalizedPin ? hashCredential(normalizedPin) : null;
  return sanitizeStaffAccount(account);
}

export function updateStaffAccountPermissions(state, staffId, permissions) {
  const account = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => entry.id === Number(staffId)
  );
  if (!account) {
    throw new Error("Xodim topilmadi");
  }
  account.permissions = normalizeStaffPermissions(permissions, account.role);
  return sanitizeStaffAccount(account);
}

export function deleteStaffAccount(state, staffId) {
  const index = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).findIndex(
    (entry) => entry.id === Number(staffId)
  );
  if (index < 0) {
    throw new Error("Xodim topilmadi");
  }
  const [removed] = state.staffAccounts.splice(index, 1);
  return sanitizeStaffAccount(removed);
}

export function createStaffAccessLink(state, staffId, permission) {
  const account = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => entry.id === Number(staffId)
  );
  if (!account) {
    throw new Error("Xodim topilmadi");
  }
  const normalizedPermission = normalizeLinkPermission(permission, account.role);
  const accountPermissions = getAccountPermissions(account);
  if (normalizedPermission !== "all" && !hasEquivalentPermission(accountPermissions, normalizedPermission)) {
    throw new Error("Xodimda bu sahifa uchun ruxsat yo'q");
  }
  if (!accountPermissions.length) {
    throw new Error("Xodimga avval kamida bitta ruxsat bering");
  }
  const link = {
    id: crypto.randomUUID(),
    permission: normalizedPermission,
    token: crypto.randomBytes(24).toString("hex"),
    createdAt: new Date().toISOString(),
    revokedAt: null,
  };
  if (!Array.isArray(account.accessLinks)) {
    account.accessLinks = [];
  }
  account.accessLinks.unshift(link);
  return sanitizeAccessLink(link);
}

export function revokeStaffAccessLink(state, staffId, linkId) {
  const account = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => entry.id === Number(staffId)
  );
  if (!account) {
    throw new Error("Xodim topilmadi");
  }
  const link = (Array.isArray(account.accessLinks) ? account.accessLinks : []).find(
    (entry) => String(entry.id) === String(linkId)
  );
  if (!link) {
    throw new Error("Link topilmadi");
  }
  link.revokedAt = new Date().toISOString();
  return sanitizeAccessLink(link);
}

export function authenticateStaffAccessToken(state, token, permission) {
  const normalizedToken = String(token || "").trim();
  if (!normalizedToken) {
    return null;
  }
  const normalizedPermission = permission ? normalizeLinkPermission(permission) : null;
  for (const account of Array.isArray(state.staffAccounts) ? state.staffAccounts : []) {
    const link = (Array.isArray(account.accessLinks) ? account.accessLinks : []).find(
      (entry) => entry.token === normalizedToken && !entry.revokedAt
    );
    if (!link) {
      continue;
    }
    const isAdmin = String(account.role || "").trim().toLocaleLowerCase("en-US") === "admin";
    if (!isAdmin && normalizedPermission && link.permission !== "all" && !hasEquivalentPermission([link.permission], normalizedPermission)) {
      return null;
    }
    const accountPermissions = getAccountPermissions(account);
    if (normalizedPermission && !hasEquivalentPermission(accountPermissions, normalizedPermission)) {
      return null;
    }
    if (!isAdmin && link.permission !== "all" && !hasEquivalentPermission(accountPermissions, link.permission)) {
      return null;
    }
    const { accessLinks, ...identity } = sanitizeStaffAccount(account);
    const effectivePermissions = isAdmin || link.permission === "all" ? accountPermissions : [link.permission];
    return {
      ...identity,
      permissions: effectivePermissions,
      authKind: "access-link",
      hasPin: Boolean(account.pin),
      isUnlocked: !account.pin,
    };
  }
  return null;
}

export function authenticateStaffAccount(state, username, password, options = {}) {
  const normalizedUsername = normalizeUsername(username);
  const normalizedRoles = Array.isArray(options)
    ? options.map((role) => normalizeStaffRole(role))
    : Array.isArray(options.roles)
      ? options.roles.map((role) => normalizeStaffRole(role))
      : [];
  const requiredPermission =
    options && !Array.isArray(options) && options.permission
      ? String(options.permission).trim().toLocaleLowerCase("en-US")
      : null;
  const account = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => normalizeUsername(entry.username) === normalizedUsername && verifyCredentialHash(password, entry.password)
  );
  if (account) {
    migrateCredentialIfNeeded(account, "password", password);
  }
  if (!account) {
    return null;
  }
  if (normalizedRoles.length > 0 && !normalizedRoles.includes(account.role)) {
    return null;
  }
  if (requiredPermission && !getAccountPermissions(account).includes(requiredPermission)) {
    return null;
  }
  const { accessLinks, ...identity } = sanitizeStaffAccount(account);
  return identity;
}

export function verifyStaffPin(state, token, pin) {
  const account = authenticateStaffAccessToken(state, token);
  if (!account) {
    throw new Error("Ruxsat berilmagan");
  }
  const realAccount = (Array.isArray(state.staffAccounts) ? state.staffAccounts : []).find(
    (entry) => entry.id === account.id
  );
  if (!realAccount || !realAccount.pin) {
    throw new Error("PIN o'rnatilmagan");
  }
  if (!verifyCredentialHash(String(pin || "").trim(), realAccount.pin)) {
    throw new Error("PIN noto'g'ri");
  }
  migrateCredentialIfNeeded(realAccount, "pin", String(pin || "").trim());

  // PIN validation does not unlock a bearer link globally. The HTTP layer issues a browser session.
  return true;
}

function getOrCreateUserFromPayload(state, payload = {}, options = {}) {
  const actor = options.actor || null;
  const isAdmin = !actor || actor.kind === "admin" || actor.role === "admin";
  if (!isAdmin && ["customCashPricePerKg", "customTransferPricePerKg", "sellerCanViewBalance", "ownerOperatorId"].some(key => hasOwn(payload, key))) {
    const error = new Error("Bu sozlamalarni faqat admin o'zgartiradi"); error.statusCode = 403; throw error;
  }
  const paymentCategories = normalizeCustomerPaymentCategories(payload.paymentCategories || []);
  if (payload.userId != null) {
    const user = getUserById(state, payload.userId);
    if (!user) {
      throw new Error("Mijoz topilmadi");
    }
    attachCustomerOwner(user, actor);
    if (hasOwn(payload, "fullName") || hasOwn(payload, "fullNames")) {
      const fullNames = readCustomerFullNames(payload);
      const fullName = fullNames[0];
      const duplicate = state.users.find(
        (entry) => entry.id !== user.id && userHasName(entry, fullName)
      );
      if (duplicate) {
        throw new Error("Bu nomdagi mijoz allaqachon bor");
      }
      user.fullNames = fullNames;
      user.fullName = fullName;
    }
    if (hasOwn(payload, "telegramId") || hasOwn(payload, "telegramIds")) {
      const telegramIds = readCustomerTelegramIds(payload);
      user.telegramIds = telegramIds;
      user.telegramId = telegramIds[0] ?? null;
    }
    if (hasOwn(payload, "phone") || hasOwn(payload, "phones")) {
      const phones = readCustomerPhones(payload);
      user.phones = phones;
      user.phone = phones[0] || null;
    }
    if (hasOwn(payload, "location")) {
      user.location = String(payload.location || "").trim() || null;
    }
    if (hasOwn(payload, "organizationName")) {
      user.organizationName = normalizeCustomerOrganizationName(payload.organizationName);
    }
    if (hasOwn(payload, "taxId")) {
      user.taxId = normalizeCustomerTaxId(payload.taxId);
    }
    if (hasOwn(payload, "customCashPricePerKg")) {
      user.customCashPricePerKg = normalizeCustomerPricePerKg(payload.customCashPricePerKg, "Mijozning naqd narxi noto'g'ri");
    }
    if (hasOwn(payload, "customTransferPricePerKg")) {
      user.customTransferPricePerKg = normalizeCustomerPricePerKg(payload.customTransferPricePerKg, "Mijozning o'tkazma narxi noto'g'ri");
    }
    if (paymentCategories.length > 0) {
      user.paymentCategories = paymentCategories;
    }
    if (hasOwn(payload, "sellerCanViewBalance")) {
      user.sellerCanViewBalance = normalizeSellerBalanceVisibility(payload.sellerCanViewBalance);
    }
    attachCustomerOwner(user, actor);
    return user;
  }
  const fullNames = readCustomerFullNames(payload);
  const telegramIds = readCustomerTelegramIds(payload);
  const phones = readCustomerPhones(payload);
  const user = findOrCreateUser(state, fullNames[0], telegramIds[0] ?? null);
  attachCustomerOwner(user, actor);
  user.fullNames = fullNames;
  user.fullName = fullNames[0];
  user.phones = phones;
  user.phone = phones[0] || null;
  user.telegramIds = telegramIds;
  user.telegramId = telegramIds[0] ?? null;
  if (hasOwn(payload, "location")) {
    user.location = String(payload.location || "").trim() || null;
  }
  if (hasOwn(payload, "organizationName")) {
    user.organizationName = normalizeCustomerOrganizationName(payload.organizationName);
  }
  if (hasOwn(payload, "taxId")) {
    user.taxId = normalizeCustomerTaxId(payload.taxId);
  }
  if (hasOwn(payload, "customCashPricePerKg")) {
    user.customCashPricePerKg = normalizeCustomerPricePerKg(payload.customCashPricePerKg, "Mijozning naqd narxi noto'g'ri");
  }
  if (hasOwn(payload, "customTransferPricePerKg")) {
    user.customTransferPricePerKg = normalizeCustomerPricePerKg(payload.customTransferPricePerKg, "Mijozning o'tkazma narxi noto'g'ri");
  }
  if (paymentCategories.length > 0) {
    user.paymentCategories = paymentCategories;
  }
  if (hasOwn(payload, "sellerCanViewBalance")) {
    user.sellerCanViewBalance = normalizeSellerBalanceVisibility(payload.sellerCanViewBalance);
  }
  attachCustomerOwner(user, actor);
  return user;
}

function normalizeTransactionTimestamp(input) {
  if (input == null || input === "") {
    return new Date().toISOString();
  }
  const value = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return `${value}T12:00:00.000Z`;
  }
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error("Sana noto'g'ri");
  }
  return timestamp.toISOString();
}

function normalizeReceiptTimestamp(input) {
  if (input == null || input === "") {
    return new Date().toISOString();
  }
  const value = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const now = new Date();
    const [year, month, day] = value.split("-").map(Number);
    const localDateTime = new Date(
      year,
      month - 1,
      day,
      now.getHours(),
      now.getMinutes(),
      now.getSeconds(),
      now.getMilliseconds()
    );
    return localDateTime.toISOString();
  }
  return normalizeTransactionTimestamp(value);
}

function createApprovedTransaction(state, payload, options = {}) {
  const user = getOrCreateUserFromPayload(state, payload, { actor: options.actor || null });
  const pricing = resolveWarehousePricing(options.pricing ?? options.pricePerKg, state);
  const breakdown = normalizePaymentBreakdown(payload);
  const amountKg = Number(payload.amountKg || 0);
  if (!Number.isFinite(amountKg) || amountKg < 0) {
    throw new Error("Kg miqdori noto'g'ri");
  }
  const priceType = resolveTransactionPriceType(
    {
      ...payload,
      cashPaidAmount: breakdown.cashPaidAmount,
      transferPaidAmount: breakdown.transferPaidAmount,
    },
    user
  );
  const effectivePricing = resolveCustomerPricing(user, pricing);
  const pricePerKg = getTransactionPricePerKg(effectivePricing, priceType);
  const totalPrice = Math.round(amountKg * pricePerKg);
  const note = String(payload.note || "").trim();
  const transactionTimestamp = normalizeTransactionTimestamp(payload.transactionDate);
  const tx = {
    id: nextId(state, "transaction"),
    userId: user.id,
    kind: payload.kind || "sale",
    amountKg,
    photos: sanitizeTransactionPhotos(payload.photos || payload.photo || []),
    photo: sanitizeTransactionPhotos(payload.photos || payload.photo || [])[0] || null,
    pricePerKg: amountKg > 0 ? pricePerKg : null,
    totalPrice,
    cashPaidAmount: breakdown.cashPaidAmount,
    transferPaidAmount: breakdown.transferPaidAmount,
    paidAmount: breakdown.cashPaidAmount + breakdown.transferPaidAmount,
    priceType,
    status: "approved",
    extractedText: note,
    createdAt: transactionTimestamp,
    approvedAt: transactionTimestamp,
    ...normalizeTransactionOperator(options.actor),
  };
  state.transactions.push(tx);
  return { transaction: tx, user };
}

export function recalculateDebt(state, userId, pricingInput) {
  return recalculateDebtBreakdown(state, userId, pricingInput).currentDebt;
}

function recalculateDebtBreakdown(state, userId, pricingInput) {
  const pricing = resolveWarehousePricing(pricingInput, state);
  const approved = state.transactions.filter(
    (entry) => entry.userId === userId && entry.status === "approved"
  );
  const totals = approved.reduce((summary, entry) => {
    const user = state.users.find((candidate) => candidate.id === entry.userId) || null;
    const priceType = resolveTransactionPriceType(entry, user);
    const totalPrice = calculateTransactionTotalPrice(entry, pricing, user);
    if (Number(entry.amountKg || 0) > 0) {
      const isReturn = entry.kind === "return";
      const mult = isReturn ? -1 : 1;
      if (priceType === "transfer") {
        summary.transferSales += totalPrice * mult;
      } else {
        summary.cashSales += totalPrice * mult;
      }
    }
    const hasSplitAmounts =
      entry.cashPaidAmount != null || entry.transferPaidAmount != null;
    if (hasSplitAmounts) {
      summary.cashPaid += Number(entry.cashPaidAmount || 0);
      summary.transferPaid += Number(entry.transferPaidAmount || 0);
    } else {
      const legacyPaid = Number(entry.paidAmount || 0);
      if (priceType === "transfer") {
        summary.transferPaid += legacyPaid;
      } else {
        summary.cashPaid += legacyPaid;
      }
    }
    return summary;
  }, {
    cashSales: 0,
    transferSales: 0,
    cashPaid: 0,
    transferPaid: 0,
  });

  // Allow negative values (credit) when returns exceed prior sales.
  // A negative debt means the warehouse owes money back to the customer.
  const cashDebt = Math.round(totals.cashSales - totals.cashPaid);
  const transferDebt = Math.round(totals.transferSales - totals.transferPaid);
  const currentDebt = cashDebt + transferDebt;
  return {
    cashSales: totals.cashSales,
    transferSales: totals.transferSales,
    cashPaid: totals.cashPaid,
    transferPaid: totals.transferPaid,
    cashDebt,
    transferDebt,
    currentDebt,
  };
}

export function createPendingTransaction(state, payload, options = {}) {
  const pricing = resolveWarehousePricing(options.pricing ?? options.pricePerKg, state);
  const parsed = extractNameAndAmount(payload.text);
  const user = findOrCreateUser(
    state,
    parsed.name,
    payload.telegramId ?? null,
    payload.telegramUsername ?? null,
    payload.telegramFirstName ?? null
  );
  const priceType = resolveTransactionPriceType(payload, user);
  const tx = {
    id: nextId(state, "transaction"),
    userId: user.id,
    amountKg: parsed.amountKg,
    totalPrice: Math.round(parsed.amountKg * getTransactionPricePerKg(pricing, priceType)),
    cashPaidAmount: 0,
    transferPaidAmount: 0,
    paidAmount: 0,
    priceType,
    status: "pending",
    extractedText: String(payload.text || ""),
    createdAt: new Date().toISOString(),
    approvedAt: null,
  };
  state.transactions.push(tx);
  return {
    transaction: tx,
    user,
  };
}

export function listPendingTransactions(state, pricingInput) {
  const pricing = resolveWarehousePricing(pricingInput, state);
  return state.transactions
    .filter((entry) => entry.status === "pending")
    .sort((left, right) => right.id - left.id)
    .map((entry) => ({
      ...entry,
      totalPrice: calculateTransactionTotalPrice(
        entry,
        pricing,
        state.users.find((user) => user.id === entry.userId) || null
      ),
      user: state.users.find((user) => user.id === entry.userId) || null,
    }));
}

function matchesPaymentType(entry, paymentType) {
  if (paymentType !== "cash" && paymentType !== "transfer") {
    return true;
  }
  const cashPaid = Number(entry.cashPaidAmount || 0);
  const transferPaid = Number(entry.transferPaidAmount || 0);
  const paymentAmount = paymentType === "cash" ? cashPaid : transferPaid;
  const totalPaid = cashPaid + transferPaid;
  const isSale = (entry.kind || "sale") === "sale" && Number(entry.amountKg || 0) > 0;
  if (isSale) {
    return paymentAmount > 0 || (totalPaid <= 0 && entry.priceType === paymentType);
  }
  return paymentAmount > 0;
}

export function listApprovedTransactions(state, paymentType = "all", pricingInput) {
  const pricing = resolveWarehousePricing(pricingInput, state);
  return state.transactions
    .filter((entry) => entry.status === "approved")
    .filter((entry) => matchesPaymentType(entry, paymentType))
    .sort((left, right) => {
      const leftTime = new Date(left.approvedAt || left.createdAt || 0).getTime();
      const rightTime = new Date(right.approvedAt || right.createdAt || 0).getTime();
      return rightTime - leftTime || right.id - left.id;
    })
    .map((entry) => ({
      ...entry,
      totalPrice: calculateTransactionTotalPrice(
        entry,
        pricing,
        state.users.find((user) => user.id === entry.userId) || null
      ),
      user: state.users.find((user) => user.id === entry.userId) || null,
    }));
}

export function approveTransaction(state, txId, paidAmount, options = {}) {
  const pricing = resolveWarehousePricing(options.pricing ?? options.pricePerKg, state);
  const tx = state.transactions.find((entry) => entry.id === txId && entry.status === "pending");
  if (!tx) {
    throw new Error("Tranzaksiya topilmadi");
  }
  const breakdown = normalizePaymentBreakdown(paidAmount);
  tx.status = "approved";
  tx.cashPaidAmount = breakdown.cashPaidAmount;
  tx.transferPaidAmount = breakdown.transferPaidAmount;
  tx.paidAmount = breakdown.cashPaidAmount + breakdown.transferPaidAmount;
  const user = state.users.find((entry) => entry.id === tx.userId) || null;
  tx.priceType = resolveTransactionPriceType(
    {
      ...tx,
      cashPaidAmount: breakdown.cashPaidAmount,
      transferPaidAmount: breakdown.transferPaidAmount,
    },
    user
  );
  tx.totalPrice = calculateTransactionTotalPrice(tx, pricing, user);
  tx.approvedAt = new Date().toISOString();
  state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) - Number(tx.amountKg || 0);

  // Recalculate debt cache from scratch to handle cross-payments and splits correctly.
  if (user) {
    user._debtCache = recalculateDebtBreakdown(state, user.id, pricing);
  }

  return {
    transaction: tx,
    user,
    debt: user?._debtCache?.currentDebt ?? recalculateDebt(state, tx.userId, pricing),
    totalPaid: tx.paidAmount,
  };
}

export function upsertCustomer(state, payload = {}, options = {}) {
  const user = getOrCreateUserFromPayload(state, payload, { actor: options.actor || null });
  return user;
}

export function deleteCustomer(state, userId) {
  const customer = getUserById(state, userId);
  if (!customer) {
    throw new Error("Mijoz topilmadi");
  }

  const relatedTransactions = state.transactions.filter((entry) => entry.userId === customer.id);
  const restoredStockKg = relatedTransactions.reduce((sum, entry) => {
    if (entry.status !== "approved") {
      return sum;
    }
    const stockRestoreMultiplier = entry.kind === "return" ? -1 : 1;
    return sum + Number(entry.amountKg || 0) * stockRestoreMultiplier;
  }, 0);

  state.deletedCustomers.push({
    customer: {
      ...customer,
      paymentCategories: normalizeCustomerPaymentCategories(customer.paymentCategories || []),
    },
    transactions: relatedTransactions.map((entry) => ({ ...entry })),
    restoredStockKg,
    deletedAt: new Date().toISOString(),
  });

  state.transactions = state.transactions.filter((entry) => entry.userId !== customer.id);
  state.users = state.users.filter((entry) => entry.id !== customer.id);
  state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) + restoredStockKg;

  return {
    customer: {
      id: customer.id,
      fullName: customer.fullName,
    },
    deletedTransactions: relatedTransactions.length,
    restoredStockKg,
  };
}

export function clearCustomerHistory(state, userId) {
  const customer = getUserById(state, userId);
  if (!customer) {
    throw new Error("Mijoz topilmadi");
  }

  const relatedTransactions = state.transactions.filter((entry) => entry.userId === customer.id);
  if (!relatedTransactions.length) {
    return {
      customer: { id: customer.id, fullName: customer.fullName },
      clearedTransactions: 0,
      restoredStockKg: 0,
    };
  }

  const restoredStockKg = relatedTransactions.reduce((sum, entry) => {
    if (entry.status !== "approved") return sum;
    const stockRestoreMultiplier = entry.kind === "return" ? -1 : 1;
    return sum + Number(entry.amountKg || 0) * stockRestoreMultiplier;
  }, 0);

  // Archive for audit trail
  if (!Array.isArray(state.deletedCustomers)) {
    state.deletedCustomers = [];
  }
  state.deletedCustomers.push({
    customer: {
      ...customer,
      paymentCategories: normalizeCustomerPaymentCategories(customer.paymentCategories || []),
    },
    transactions: relatedTransactions.map((entry) => ({ ...entry })),
    restoredStockKg,
    deletedAt: new Date().toISOString(),
    clearType: "history-only",
  });

  // Remove all transactions for this customer
  state.transactions = state.transactions.filter((entry) => entry.userId !== customer.id);
  state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) + restoredStockKg;

  return {
    customer: { id: customer.id, fullName: customer.fullName },
    clearedTransactions: relatedTransactions.length,
    restoredStockKg,
  };
}

export function listDeletedCustomers(state) {
  return (Array.isArray(state.deletedCustomers) ? state.deletedCustomers : [])
    .map((entry) => ({
      id: entry.customer?.id,
      fullName: entry.customer?.fullName || "Noma'lum",
      phone: entry.customer?.phone || null,
      telegramId: entry.customer?.telegramId ?? null,
      paymentCategories: normalizeCustomerPaymentCategories(entry.customer?.paymentCategories || []),
      deletedAt: entry.deletedAt || null,
      deletedTransactions: Array.isArray(entry.transactions) ? entry.transactions.length : 0,
      restoredStockKg: Number(entry.restoredStockKg || 0),
    }))
    .sort((left, right) => {
      const leftTime = new Date(left.deletedAt || 0).getTime();
      const rightTime = new Date(right.deletedAt || 0).getTime();
      return rightTime - leftTime || left.fullName.localeCompare(right.fullName, "ru");
    });
}

export function restoreDeletedCustomer(state, userId) {
  const index = (Array.isArray(state.deletedCustomers) ? state.deletedCustomers : []).findIndex(
    (entry) => Number(entry.customer?.id) === Number(userId)
  );
  if (index < 0) {
    throw new Error("Arxivdagi mijoz topilmadi");
  }
  const archive = state.deletedCustomers[index];
  const customer = archive.customer || null;
  if (!customer) {
    throw new Error("Arxivdagi mijoz ma'lumoti buzilgan");
  }
  if (state.users.some((entry) => entry.id === customer.id)) {
    throw new Error("Bu mijoz allaqachon tiklangan");
  }
  const duplicateName = state.users.find((entry) => normalizeName(entry.fullName) === normalizeName(customer.fullName));
  if (duplicateName) {
    throw new Error("Shu nomdagi mijoz allaqachon mavjud");
  }
  const archivedTransactions = Array.isArray(archive.transactions) ? archive.transactions : [];
  const conflictingTransaction = archivedTransactions.find((entry) => state.transactions.some((current) => current.id === entry.id));
  if (conflictingTransaction) {
    throw new Error("Arxivdagi tranzaksiya IDsi band");
  }

  state.users.push({
    ...customer,
    paymentCategories: normalizeCustomerPaymentCategories(customer.paymentCategories || []),
  });
  state.transactions.push(...archivedTransactions.map((entry) => ({ ...entry })));
  state.deletedCustomers.splice(index, 1);
  state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) - Number(archive.restoredStockKg || 0);

  return {
    customer: {
      id: customer.id,
      fullName: customer.fullName,
    },
    restoredTransactions: archivedTransactions.length,
    restoredStockKg: Number(archive.restoredStockKg || 0),
  };
}

export function permanentlyDeleteCustomer(state, customerId) {
  const index = (state.deletedCustomers || []).findIndex((entry) => Number(entry.customer?.id) === Number(customerId));
  if (index === -1) {
    throw new Error("Mijoz o'chirilganlar ro'yxatida topilmadi");
  }
  const archive = state.deletedCustomers[index];
  state.deletedCustomers.splice(index, 1);
  return {
    success: true,
    customerId: Number(customerId),
    fullName: archive.customer?.fullName || "Noma'lum",
  };
}

export function recordApprovedSale(state, payload = {}, options = {}) {
  const pricing = resolveWarehousePricing(options.pricing ?? options.pricePerKg, state);
  const amountKg = Number(payload.amountKg || 0);
  if (!Number.isFinite(amountKg) || amountKg <= 0) {
    throw new Error("Kg miqdori noto'g'ri");
  }
  const blockCount = payload.blockCount == null || payload.blockCount === ""
    ? 1
    : normalizeBlockCount(payload.blockCount, "Sotilgan blok soni noto'g'ri");
  const result = createApprovedTransaction(
    state,
    {
      ...payload,
      kind: "sale",
      amountKg,
      blockCount,
    },
    {
      pricing,
      actor: options.actor,
    }
  );
  result.transaction.blockCount = blockCount;
  state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) - amountKg;
  // Always recalculate from scratch to handle cross-payments correctly
  if (result.user) {
    result.user._debtCache = recalculateDebtBreakdown(state, result.user.id, pricing);
  }
  const debt = result.user?._debtCache?.currentDebt ?? recalculateDebt(state, result.user.id, pricing);
  return {
    ...result,
    debt,
    totalPaid: result.transaction.paidAmount,
  };
}

export function recordCustomerPayment(state, payload = {}, options = {}) {
  const pricing = resolveWarehousePricing(options.pricing ?? options.pricePerKg, state);
  const paymentPreview = normalizePaymentBreakdown(payload);
  if (paymentPreview.cashPaidAmount + paymentPreview.transferPaidAmount <= 0) {
    throw new Error("To'lov summasini kiriting");
  }
  const result = createApprovedTransaction(
    state,
    {
      ...payload,
      kind: "payment",
      amountKg: 0,
    },
    {
      pricing,
      actor: options.actor,
    }
  );
  // Always recalculate from scratch to handle cross-payments correctly
  if (result.user) {
    result.user._debtCache = recalculateDebtBreakdown(state, result.user.id, pricing);
  }
  const debt = result.user?._debtCache?.currentDebt ?? recalculateDebt(state, result.user.id, pricing);
  return {
    ...result,
    debt,
    totalPaid: result.transaction.paidAmount,
  };
}

export function recordCustomerReturn(state, payload = {}, options = {}) {
  const pricing = resolveWarehousePricing(options.pricing ?? options.pricePerKg, state);
  const amountKg = Number(payload.amountKg || 0);
  if (!Number.isFinite(amountKg) || amountKg <= 0) {
    throw new Error("Qaytarilgan kg noto'g'ri");
  }
  const blockCount = payload.blockCount == null || payload.blockCount === ""
    ? 0
    : normalizeBlockCount(payload.blockCount, "Qaytarilgan blok soni noto'g'ri");
  const result = createApprovedTransaction(
    state,
    {
      ...payload,
      kind: "return",
      amountKg,
      blockCount,
    },
    {
      pricing,
      actor: options.actor,
    }
  );
  result.transaction.blockCount = blockCount;
  state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) + amountKg;
  if (result.user) {
    result.user._debtCache = recalculateDebtBreakdown(state, result.user.id, pricing);
  }
  const debt = result.user?._debtCache?.currentDebt ?? recalculateDebt(state, result.user.id, pricing);
  return {
    ...result,
    debt,
    totalPaid: result.transaction.paidAmount,
  };
}

export function setCustomerSellerBalanceVisibility(state, userId, visible) {
  const user = getUserById(state, userId);
  if (!user) {
    throw new Error("Mijoz topilmadi");
  }
  user.sellerCanViewBalance = normalizeSellerBalanceVisibility(visible);
  return user;
}

export function listCustomerSummaries(state, pricingInput) {
  const pricing = resolveWarehousePricing(pricingInput, state);
  return state.users
    .map((user) => {
      const customerPricing = resolveCustomerPricing(user, pricing);
      const approved = state.transactions.filter(
        (entry) => entry.userId === user.id && entry.status === "approved"
      );
      const pending = state.transactions.filter(
        (entry) => entry.userId === user.id && entry.status === "pending"
      );
      const totalTakenKg = approved.reduce((sum, entry) => {
        const isReturn = entry.kind === "return";
        return sum + (isReturn ? -Number(entry.amountKg || 0) : Number(entry.amountKg || 0));
      }, 0);
      const debtSummary = recalculateDebtBreakdown(state, user.id, pricing);
      const cashSales = user._debtCache?.cashSales ?? debtSummary.cashSales;
      const transferSales = user._debtCache?.transferSales ?? debtSummary.transferSales;
      const cashPaid = user._debtCache?.cashPaid ?? debtSummary.cashPaid;
      const transferPaid = user._debtCache?.transferPaid ?? debtSummary.transferPaid;
      return {
        id: user.id,
        ownerOperatorId: user.ownerOperatorId ?? null,
        ownerOperatorUsername: user.ownerOperatorUsername || null,
        ownerOperatorFullName: user.ownerOperatorFullName || null,
        organizationName: user.organizationName || null,
        taxId: user.taxId || null,
        customCashPricePerKg: user.customCashPricePerKg ?? null,
        customTransferPricePerKg: user.customTransferPricePerKg ?? null,
        cashPricePerKg: customerPricing.cashPricePerKg,
        transferPricePerKg: customerPricing.transferPricePerKg,
        fullName: user.fullName,
        fullNames: normalizeCustomerTextList(preferCustomerList(user.fullNames, user.fullName)),
        telegramId: user.telegramId,
        telegramIds: normalizeCustomerTelegramIds(preferCustomerList(user.telegramIds, user.telegramId)),
        phone: user.phone,
        phones: normalizeCustomerTextList(preferCustomerList(user.phones, user.phone)),
        location: user.location || null,
        paymentCategories: normalizeCustomerPaymentCategories(user.paymentCategories || []),
        sellerCanViewBalance: normalizeSellerBalanceVisibility(user.sellerCanViewBalance),
        totalTakenKg,
        cashSales,
        transferSales,
        totalSales: cashSales + transferSales,
        cashPaid,
        transferPaid,
        totalPaid: cashPaid + transferPaid,
        pendingCount: pending.length,
        cashDebt: user._debtCache?.cashDebt ?? debtSummary.cashDebt,
        transferDebt: user._debtCache?.transferDebt ?? debtSummary.transferDebt,
        currentDebt: user._debtCache?.currentDebt ?? debtSummary.currentDebt,
      };
    })
    .sort((left, right) => right.currentDebt - left.currentDebt || left.fullName.localeCompare(right.fullName, "ru"));
}

function hasCashActivity(entries) {
  return entries.some((entry) => Number(entry.cashPaidAmount || 0) > 0);
}

function hasTransferActivity(entries) {
  return entries.some((entry) => Number(entry.transferPaidAmount || 0) > 0);
}

function summarizeCustomerActivity(entries) {
  return {
    hasCashActivity: hasCashActivity(entries),
    hasTransferActivity: hasTransferActivity(entries),
  };
}

function buildCustomerHistoryEntry(entry, pricing, user) {
  const photos = sanitizeTransactionPhotos(entry.photos || entry.photo || []);
  return {
    id: entry.id,
    kind: entry.kind || (entry.status === "pending" ? "pending-sale" : "sale"),
    status: entry.status,
    photos,
    photo: photos[0] || null,
    amountKg: Number(entry.amountKg || 0),
    blockCount: Number(entry.blockCount || 0),
    pricePerKg: Number(entry.pricePerKg || 0) || null,
    totalPrice: calculateTransactionTotalPrice(entry, pricing, user),
    cashPaidAmount: Number(entry.cashPaidAmount || 0),
    transferPaidAmount: Number(entry.transferPaidAmount || 0),
    paidAmount: Number(entry.paidAmount != null ? entry.paidAmount : (Number(entry.cashPaidAmount || 0) + Number(entry.transferPaidAmount || 0))),
    priceType: resolveTransactionPriceType(entry, user),
    note: entry.extractedText || "",
    createdAt: entry.createdAt || null,
    approvedAt: entry.approvedAt || null,
  };
}

export function groupCustomersByPaymentType(state, pricingInput) {
  const summaries = listCustomerSummaries(state, pricingInput);
  const activityMap = new Map(
    state.users.map((user) => {
      const userEntries = state.transactions.filter((entry) => entry.userId === user.id);
      return [user.id, summarizeCustomerActivity(userEntries)];
    })
  );

  const cashCustomers = [];
  const transferCustomers = [];
  const otherCustomers = [];

  for (const summary of summaries) {
    const selectedCategories = normalizeCustomerPaymentCategories(summary.paymentCategories || []);
    const activity = activityMap.get(summary.id) || {
      hasCashActivity: false,
      hasTransferActivity: false,
    };
    const isCashCustomer = activity.hasCashActivity || selectedCategories.includes("cash");
    const isTransferCustomer = activity.hasTransferActivity || selectedCategories.includes("transfer");
    const enriched = {
      ...summary,
      hasCashActivity: isCashCustomer,
      hasTransferActivity: isTransferCustomer,
    };
    if (isCashCustomer) {
      cashCustomers.push(enriched);
    }
    if (isTransferCustomer) {
      transferCustomers.push(enriched);
    }
    if (!isCashCustomer && !isTransferCustomer) {
      otherCustomers.push(enriched);
    }
  }

  return {
    cashCustomers,
    transferCustomers,
    otherCustomers,
  };
}

export function getCustomerDetail(state, userId, pricingInput) {
  const pricing = resolveWarehousePricing(pricingInput, state);
  const user = getUserById(state, userId);
  if (!user) {
    throw new Error("Mijoz topilmadi");
  }

  const customerPricing = resolveCustomerPricing(user, pricing);

  const summary = listCustomerSummaries(state, pricing).find((entry) => entry.id === user.id);
  const entries = state.transactions
    .filter((entry) => entry.userId === user.id)
    .sort((left, right) => {
      const leftTime = new Date(left.approvedAt || left.createdAt || 0).getTime();
      const rightTime = new Date(right.approvedAt || right.createdAt || 0).getTime();
      return rightTime - leftTime || right.id - left.id;
    });

  return {
    customer: {
      id: user.id,
      ownerOperatorId: user.ownerOperatorId ?? null,
      ownerOperatorUsername: user.ownerOperatorUsername || null,
      ownerOperatorFullName: user.ownerOperatorFullName || null,
      organizationName: user.organizationName || null,
      taxId: user.taxId || null,
      customCashPricePerKg: user.customCashPricePerKg ?? null,
      customTransferPricePerKg: user.customTransferPricePerKg ?? null,
      cashPricePerKg: customerPricing.cashPricePerKg,
      transferPricePerKg: customerPricing.transferPricePerKg,
      fullName: user.fullName,
      fullNames: normalizeCustomerTextList(preferCustomerList(user.fullNames, user.fullName)),
      telegramId: user.telegramId,
      telegramIds: normalizeCustomerTelegramIds(preferCustomerList(user.telegramIds, user.telegramId)),
      phone: user.phone,
      phones: normalizeCustomerTextList(preferCustomerList(user.phones, user.phone)),
      location: user.location || null,
      paymentCategories: normalizeCustomerPaymentCategories(user.paymentCategories || []),
      sellerCanViewBalance: normalizeSellerBalanceVisibility(user.sellerCanViewBalance),
      createdAt: user.createdAt,
    },
    summary: summary || {
      id: user.id,
      ownerOperatorId: user.ownerOperatorId ?? null,
      ownerOperatorUsername: user.ownerOperatorUsername || null,
      ownerOperatorFullName: user.ownerOperatorFullName || null,
      organizationName: user.organizationName || null,
      taxId: user.taxId || null,
      customCashPricePerKg: user.customCashPricePerKg ?? null,
      customTransferPricePerKg: user.customTransferPricePerKg ?? null,
      cashPricePerKg: customerPricing.cashPricePerKg,
      transferPricePerKg: customerPricing.transferPricePerKg,
      fullName: user.fullName,
      fullNames: normalizeCustomerTextList(preferCustomerList(user.fullNames, user.fullName)),
      telegramId: user.telegramId,
      telegramIds: normalizeCustomerTelegramIds(preferCustomerList(user.telegramIds, user.telegramId)),
      phone: user.phone,
      phones: normalizeCustomerTextList(preferCustomerList(user.phones, user.phone)),
      location: user.location || null,
      paymentCategories: normalizeCustomerPaymentCategories(user.paymentCategories || []),
      sellerCanViewBalance: normalizeSellerBalanceVisibility(user.sellerCanViewBalance),
      totalTakenKg: 0,
      totalSales: 0,
      totalPaid: 0,
      pendingCount: 0,
      cashDebt: 0,
      transferDebt: 0,
      currentDebt: 0,
    },
    activity: summarizeCustomerActivity(entries),
    history: entries.map((entry) => buildCustomerHistoryEntry(entry, pricing, user)),
  };
}

export function seedWarehouseStock(state, amountKg) {
  const numericAmount = Number(amountKg || 0);
  if (!Number.isFinite(numericAmount)) {
    throw new Error("Invalid stock amount");
  }
  state.warehouse.currentStockKg = numericAmount;
  return state.warehouse.currentStockKg;
}

export function recordWarehouseReceipt(state, payload = {}) {
  const amountKg = Number(payload.amountKg || 0);
  if (!Number.isFinite(amountKg) || amountKg <= 0) {
    throw new Error("Qabul qilingan kg noto'g'ri");
  }
  const blockCount = payload.blockCount == null || payload.blockCount === ""
    ? 0
    : normalizeBlockCount(payload.blockCount, "Qabul blok soni noto'g'ri");
  const pricePerKg = payload.pricePerKg == null || payload.pricePerKg === ""
    ? null
    : sanitizePricePerKg(payload.pricePerKg, "Qabul narxi noto'g'ri");
  const receivedAt = payload.receivedAt == null || payload.receivedAt === ""
    ? new Date().toISOString()
    : normalizeReceiptTimestamp(payload.receivedAt);
  const roundedAmountKg = Math.round(amountKg * 1000) / 1000;
  const kind = payload.kind === "return" ? "return" : "receipt";
  const receipt = {
    id: nextId(state, "receipt"),
    amountKg: roundedAmountKg,
    blockCount,
    pricePerKg,
    totalPrice: pricePerKg == null ? null : Math.round(roundedAmountKg * pricePerKg),
    note: String(payload.note || "").trim(),
    receivedAt,
    kind,
  };
  if (!Array.isArray(state.stockReceipts)) {
    state.stockReceipts = [];
  }
  state.stockReceipts.unshift(receipt);
  if (kind === "return") {
    state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) - receipt.amountKg;
  } else {
    state.warehouse.currentStockKg = Number(state.warehouse.currentStockKg || 0) + receipt.amountKg;
  }
  return receipt;
}

export function recordSellerCashHandoff(state, payload = {}, options = {}) {
  const amount = Math.round(Number(payload.amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Topshirilgan pul summasi noto'g'ri");
  }
  const receivedAt = payload.receivedAt == null || payload.receivedAt === ""
    ? new Date().toISOString()
    : normalizeReceiptTimestamp(payload.receivedAt);
  const handoff = {
    id: nextId(state, "handoff"),
    amount,
    note: String(payload.note || "").trim(),
    receivedAt,
    ...normalizeTransactionOperator(options.actor),
  };
  if (!Array.isArray(state.sellerCashHandoffs)) {
    state.sellerCashHandoffs = [];
  }
  state.sellerCashHandoffs.unshift(handoff);
  return handoff;
}

export function listSellerCashHandoffs(state, options = {}) {
  const dateKey = options.dateKey ? resolveSummaryDateKey(options.dateKey) : null;
  const operator = options.operator || null;
  return (Array.isArray(state.sellerCashHandoffs) ? state.sellerCashHandoffs : [])
    .map(normalizeStoredSellerCashHandoff)
    .filter((entry) => !dateKey || matchesSummaryDate(entry, dateKey))
    .filter((entry) => !operator || matchesOperatorActivity(entry, operator))
    .sort((left, right) => {
      const leftTime = new Date(left.receivedAt || 0).getTime();
      const rightTime = new Date(right.receivedAt || 0).getTime();
      return rightTime - leftTime || right.id - left.id;
    });
}

export function listWarehouseReceipts(state) {
  return (Array.isArray(state.stockReceipts) ? state.stockReceipts : [])
    .map(normalizeStoredReceipt)
    .sort((left, right) => {
      const leftTime = new Date(left.receivedAt || 0).getTime();
      const rightTime = new Date(right.receivedAt || 0).getTime();
      return rightTime - leftTime || right.id - left.id;
    });
}

export function summarizeWarehouseReceipts(receipts = []) {
  return (Array.isArray(receipts) ? receipts : []).reduce(
    (summary, entry) => {
      const isReturn = entry.kind === "return";
      const mult = isReturn ? -1 : 1;
      summary.totalKg += Number(entry.amountKg || 0) * mult;
      summary.totalBlocks += Number(entry.blockCount || 0) * mult;
      summary.totalPrice += Number(entry.totalPrice || 0) * mult;
      return summary;
    },
    {
      totalKg: 0,
      totalBlocks: 0,
      totalPrice: 0,
    }
  );
}

export function getWarehousePricing(state) {
  return resolveWarehousePricing(undefined, state);
}

export function updateWarehousePricing(state, payload = {}) {
  const currentPricing = getWarehousePricing(state);
  if (!hasOwn(payload, "cashPricePerKg") && !hasOwn(payload, "transferPricePerKg")) {
    throw new Error("Kamida bitta narxni kiriting");
  }
  const nextPricing = normalizeWarehousePricingInput(
    {
      cashPricePerKg: hasOwn(payload, "cashPricePerKg")
        ? payload.cashPricePerKg
        : currentPricing.cashPricePerKg,
      transferPricePerKg: hasOwn(payload, "transferPricePerKg")
        ? payload.transferPricePerKg
        : currentPricing.transferPricePerKg,
    },
    currentPricing.cashPricePerKg
  );
  state.warehouse.cashPricePerKg = nextPricing.cashPricePerKg;
  state.warehouse.transferPricePerKg = nextPricing.transferPricePerKg;
  if (Array.isArray(state.users)) {
    for (const user of state.users) {
      user._debtCache = recalculateDebtBreakdown(state, user.id, nextPricing);
    }
  }
  return nextPricing;
}
