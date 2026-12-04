import crypto from "node:crypto";
import { forecaster } from "../lib/ai-forecaster.mjs";

export async function handleWarehouseApiRoute(req, res, u, apiPath, deps) {
  const {
    assertWarehouseAdmin,
    assertWarehouseOperator,
    buildDebtReply,
    buildPendingReply,
    createStaffAccessLink,
    createStaffAccount,
    createWarehouseOrder,
    createWarehouseTransaction,
    currentWarehousePricing,
    clearCustomerHistory,
    deleteCustomer,
    deleteStaffAccount,
    getCustomerDetail,
    groupCustomersByPaymentType,
    listApprovedTransactions,
    listCustomerSummaries,
    listDeletedCustomers,
    listPendingTransactions,
    listSellerCashHandoffs,
    listWarehouseOrders,
    listWarehouseReceipts,
    permanentlyDeleteCustomer,
    recordWarehouseReceipt,
    readConfiguredAdminCredentials,
    listStaffAccounts,
    loadWarehouse,
    withWarehouseRead,
    withWarehouseWrite,
    normalizeApprovalPayment,
    readPostJson,
    recordApprovedSale,
    recordCustomerPayment,
    recordCustomerReturn,
    recordSellerCashHandoff,
    restoreDeletedCustomer,
    revokeStaffAccessLink,
    saveWarehouse,
    setConfiguredAdminCredentials,
    seedWarehouseStock,
    sendApiJson,
    sendTelegramMessage,
    sendTelegramChannelMessage,
    sendTelegramCashChannelMessage,
    sendTelegramTransferChannelMessage,
    sendTransactionPhotosToChannels,
    sendTelegramAdminDm,
    buildChannelSaleMsg,
    buildChannelPaymentMsg,
    buildChannelApprovalMsg,
    buildChannelNewOrderMsg,
    buildAdminNewOrderMsg,
    buildCustomerSaleMsg,
    buildCustomerPaymentMsg,
    buildChannelReturnMsg,
    buildCustomerReturnMsg,
    summarizeApprovedTransactions,
    summarizeCustomers,
    summarizeWarehouseReceipts,
    approveTransaction,
    updateStaffAccountPermissions,
    updateWarehousePricing,
    updateWarehouseOrder,
    deleteWarehouseOrder,
    extractWarehouseAccessToken,
    upsertCustomer,
    verifyStaffPin,
    authenticateStaffAccessToken,
    authenticateRequestStaff,
    issueStaffSession,
  } = deps;

  const readWarehouse =
    typeof withWarehouseRead === "function"
      ? withWarehouseRead
      : (handler) => handler(loadWarehouse());
  const writeWarehouse =
    typeof withWarehouseWrite === "function"
      ? withWarehouseWrite
      : async (handler) => {
          const state = loadWarehouse();
          const result = await handler(state);
          saveWarehouse(state);
          return result;
        };

  const isAdminOperator = (operator) =>
    Boolean(
      operator &&
      (String(operator.kind || "").trim().toLocaleLowerCase("en-US") === "admin" ||
        String(operator.role || "").trim().toLocaleLowerCase("en-US") === "admin")
    );

  const canAccessCustomer = (operator, customer) => {
    if (isAdminOperator(operator)) {
      return true;
    }
    const operatorId = Number(operator?.id);
    if (!Number.isFinite(operatorId) || operatorId <= 0) {
      return false;
    }
    const ownerOperatorId = Number(customer?.ownerOperatorId);
    // Legacy customers created before seller ownership was introduced remain unassigned.
    // Keep them visible to sellers while preserving isolation for assigned customers.
    return !Number.isFinite(ownerOperatorId) || ownerOperatorId <= 0 || ownerOperatorId === operatorId;
  };

  const financialKeys = ["cashSales", "transferSales", "totalSales", "cashPaid", "transferPaid", "totalPaid", "cashDebt", "transferDebt", "currentDebt", "totalTakenKg"];
  const canViewBalance = (operator, customer) => isAdminOperator(operator) || (operator?.role !== "seller") || customer?.sellerCanViewBalance === true;
  const safeCustomer = (customer, operator) => {
    if (!customer) return customer;
    const { _debtCache, ...result } = customer;
    if (!canViewBalance(operator, customer)) financialKeys.forEach(key => { result[key] = null; });
    return result;
  };
  const assertCustomerWriteAccess = (state, body, operator) => {
    const id = Number(body.userId ?? body.customerId ?? 0);
    if (id > 0 && !canAccessCustomer(operator, getCustomerDetail(state, id).customer)) {
      const error = new Error("Bu mijozga ruxsat yo'q"); error.statusCode = 403; throw error;
    }
  };

  const isStrongPassword = (value) => /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/.test(String(value || ""));

  const parseAdminCredentialsBody = (body) => {
    if (!body || typeof body !== "object") {
      throw new Error("JSON formati noto'g'ri");
    }
    const username = String(body.username || "").trim();
    const password = String(body.password || "").trim();
    if (!username || !password) {
      throw new Error("Username va password majburiy");
    }
    if (username.length < 3) {
      throw new Error("Username kamida 3 ta belgi bo'lishi kerak");
    }
    if (!isStrongPassword(password)) {
      throw new Error("Password kamida 8 ta belgi, katta-kichik harf va raqam bo'lishi kerak");
    }
    return { username, password };
  };

  const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
  const IDEMPOTENCY_MAX_ENTRIES = 2000;
  const extractIdempotencyKey = (request) => {
    const value = request.headers["idempotency-key"] || request.headers["Idempotency-Key"];
    if (typeof value !== "string") {
      return "";
    }
    return value.trim().slice(0, 128);
  };

  const buildIdempotencyFingerprint = (requestPath, body, operator) => {
    const actor = {
      id: operator?.id ?? null,
      username: operator?.username ?? null,
      role: operator?.role ?? null,
      kind: operator?.kind ?? null,
    };
    const serialized = JSON.stringify({
      method: req.method,
      path: requestPath,
      actor,
      body: body ?? null,
    });
    return crypto.createHash("sha256").update(serialized).digest("hex");
  };

  const pruneIdempotencyEntries = (state) => {
    if (!Array.isArray(state.idempotencyRequests)) {
      state.idempotencyRequests = [];
      return;
    }
    const now = Date.now();
    state.idempotencyRequests = state.idempotencyRequests.filter((entry) => {
      const createdAt = new Date(entry?.createdAt || 0).getTime();
      if (!Number.isFinite(createdAt) || createdAt <= 0) {
        return false;
      }
      return now - createdAt <= IDEMPOTENCY_RETENTION_MS;
    });
    if (state.idempotencyRequests.length > IDEMPOTENCY_MAX_ENTRIES) {
      state.idempotencyRequests = state.idempotencyRequests.slice(0, IDEMPOTENCY_MAX_ENTRIES);
    }
  };

  const getIdempotencyHit = (state, key, fingerprint) => {
    if (!key) {
      return { type: "miss" };
    }
    pruneIdempotencyEntries(state);
    const hit = (state.idempotencyRequests || []).find((entry) => entry.key === key);
    if (!hit) {
      return { type: "miss" };
    }
    if (hit.fingerprint !== fingerprint) {
      return { type: "conflict" };
    }
    return {
      type: "replay",
      statusCode: Number(hit.statusCode || 200),
      responseBody: hit.responseBody || { ok: true },
    };
  };

  const saveIdempotencyResult = (state, key, fingerprint, statusCode, responseBody) => {
    if (!key) {
      return;
    }
    pruneIdempotencyEntries(state);
    const nowIso = new Date().toISOString();
    state.idempotencyRequests = (state.idempotencyRequests || []).filter((entry) => entry.key !== key);
    state.idempotencyRequests.unshift({
      key,
      fingerprint,
      statusCode,
      responseBody,
      createdAt: nowIso,
    });
    if (state.idempotencyRequests.length > IDEMPOTENCY_MAX_ENTRIES) {
      state.idempotencyRequests = state.idempotencyRequests.slice(0, IDEMPOTENCY_MAX_ENTRIES);
    }
  };
  const usesTransferFlow = (body = {}) => {
    const priceType = String(body.priceType || '').trim().toLocaleLowerCase('en-US');
    const transferPaidAmount = Number(body.transferPaidAmount || 0);
    return priceType === 'transfer' || (Number.isFinite(transferPaidAmount) && transferPaidAmount > 0);
  };

  const assertSellerWriteOperator = (body, message) => assertWarehouseOperator(req, res, {
    allowAdmin: true,
    realm: usesTransferFlow(body) ? 'warehouse-accountant' : 'warehouse-seller',
    permission: usesTransferFlow(body)
      ? 'write_transfer_sale'
      : 'write_cash_sale',
    message,
  });
  if (apiPath === "/api/telegram/webhook" && req.method === "POST") {
    const webhookAuth = deps.authorizeTelegramWebhook?.(req) ?? 503;
    if (webhookAuth !== true) {
      sendApiJson(
        res,
        webhookAuth === 503 ? 503 : 401,
        { error: webhookAuth === 503 ? "Telegram webhook secret sozlanmagan" : "Telegram webhook ruxsati yo'q" }
      );
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const payload = deps.extractTelegramMessage(body);

    // Telegram Business bot ulanganda/uzilganda xabar
    if (payload?.type === "business_connection") {
      const statusMsg = payload.isConnected
        ? `✅ Telegram Business ulandi!\n👤 ${payload.userName || "Foydalanuvchi"} bilan ulanish o'rnatildi.`
        : `⚠️ Telegram Business uzildi.\n👤 ${payload.userName || "Foydalanuvchi"} bilan ulanish uzildi.`;
      await sendTelegramAdminDm(statusMsg);
      sendApiJson(res, 200, { ok: true, type: "business_connection" });
      return true;
    }

    if (!payload || !payload.text) {
      sendApiJson(res, 200, { ok: true, ignored: true });
      return true;
    }

    const txt = payload.text.toLowerCase();
    const isAdminCommand =
      txt === "/ha" || txt === "ha" ||
      txt === "/yoq" || txt === "yoq" ||
      txt === "/eslatma";
    if (isAdminCommand && !deps.isTelegramAdmin?.(payload)) {
      sendApiJson(res, 403, { error: "Telegram admin buyrug'i uchun ruxsat yo'q" });
      return true;
    }

    // Kiruvchi xabarni saqlash (admin panel uchun)
    if (deps.recordTelegramMessage) {
      const msgType =
        payload.text.toLowerCase() === "qarz" || payload.text.toLowerCase() === "/qarz" || payload.text.toLowerCase() === "qarzdorlik"
          ? "debt"
          : payload.text.toLowerCase().startsWith("/start") || payload.text.toLowerCase() === "/yordam" || payload.text.toLowerCase() === "/help"
          ? "help"
          : payload.text.toLowerCase() === "/ha" || payload.text.toLowerCase() === "/yoq" || payload.text.toLowerCase() === "/eslatma" || payload.text.toLowerCase() === "ha" || payload.text.toLowerCase() === "yoq"
          ? "admin"
          : "order";
      await deps.recordTelegramMessage({
        telegramId: payload.telegramId,
        text: payload.text,
        type: msgType,
      });
    }

    // /start yoki /yordam — botni tanishtirish
    if (
      txt === "/start" ||
      txt.startsWith("/start ") ||
      txt === "/yordam" ||
      txt === "/help"
    ) {
      const helpMsg = [
        "🧀 Сыр АКБЕЛ — savdo botiga xush kelibsiz!",
        "",
        "📦 Buyurtma berish uchun:",
        "Ism va kilogramni yozing.",
        "Misol: Ali aka 12 kg",
        "",
        "💰 Qarzingizni bilish uchun:",
        "qarz — deb yozing",
        "",
        "ℹ️ Buyurtmangiz admin tasdiqlaganidan keyin kuchga kiradi.",
      ].join("\n");
      await sendTelegramMessage(payload.telegramId, helpMsg);
      sendApiJson(res, 200, { ok: true });
      return true;
    }

    // qarz — mijozning qarzini ko'rsatish
    if (txt === "qarz" || txt === "/qarz" || txt === "qarzdorlik") {
      try {
        const customerInfo = withWarehouseRead((state) => {
          const pricing = currentWarehousePricing(state);
          const allCustomers = listCustomerSummaries(state, pricing);
          return allCustomers.find(
            (c) => c.telegramId != null && Number(c.telegramId) === Number(payload.telegramId)
          );
        });
        if (customerInfo) {
          await sendTelegramMessage(
            payload.telegramId,
            buildDebtReply(customerInfo.fullName, customerInfo.currentDebt ?? 0)
          );
        } else {
          await sendTelegramMessage(
            payload.telegramId,
            "Sizning hisobingiz topilmadi. Avval buyurtma bering."
          );
        }
      } catch {
        await sendTelegramMessage(
          payload.telegramId,
          "Qarzni aniqlashda xatolik yuz berdi."
        );
      }
      sendApiJson(res, 200, { ok: true });
      return true;
    }

    // /ha — admin qarz eslatmasini tasdiqlaydi
    if (txt === "/ha" || txt === "ha") {
      if (deps.getSchedulerState && deps.getSchedulerState().pendingDebtReminderApproval) {
        try {
          await deps.sendDebtRemindersToAll();
        } catch (e) {
          await sendTelegramAdminDm(`❌ Eslatma yuborishda xatolik: ${e.message}`);
        }
      } else {
        await sendTelegramAdminDm("ℹ️ Hozir tasdiqlash kutilayotgan eslatma yo'q.");
      }
      sendApiJson(res, 200, { ok: true });
      return true;
    }

    // /yoq — admin qarz eslatmasini bekor qiladi
    if (txt === "/yoq" || txt === "yoq") {
      if (deps.getSchedulerState && deps.getSchedulerState().pendingDebtReminderApproval) {
        deps.cancelPendingDebtReminder();
        await sendTelegramAdminDm("✅ Qarz eslatmasi bekor qilindi.");
      } else {
        await sendTelegramAdminDm("ℹ️ Hozir bekor qilinadigan eslatma yo'q.");
      }
      sendApiJson(res, 200, { ok: true });
      return true;
    }

    // /eslatma — admin qo'lda trigger qiladi
    if (txt === "/eslatma") {
      try {
        await deps.sendDebtReminderApprovalRequest();
      } catch (e) {
        await sendTelegramAdminDm(`❌ Xatolik: ${e.message}`);
      }
      sendApiJson(res, 200, { ok: true });
      return true;
    }

    // Buyurtma qabul qilish (misol: Ali aka 12 kg)
    try {
      const result = await createWarehouseTransaction(payload);
      await sendTelegramMessage(payload.telegramId, buildPendingReply(result));
      await sendTelegramAdminDm(
        buildAdminNewOrderMsg(
          result.user?.fullName || "Noma'lum",
          result.transaction.amountKg,
          result.transaction.totalPrice,
          result.user?.telegramUsername || null
        )
      );
      await sendTelegramChannelMessage(
        buildChannelNewOrderMsg(
          result.user?.fullName || "Noma'lum",
          result.transaction.amountKg,
          result.transaction.totalPrice,
          result.user?.telegramUsername || null
        )
      );
      sendApiJson(res, 200, { ok: true, transactionId: result.transaction.id });
    } catch (e) {
      await sendTelegramMessage(
        payload.telegramId,
        [
          "❌ Xabar formati noto'g'ri.",
          "Misol: Ali aka 12 kg",
          "",
          "/start — yordam ko'rish",
        ].join("\n")
      );
      sendApiJson(res, 200, {
        ok: true,
        error: e.message || "Xabarni tahlil qilib bo'lmadi",
      });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/business-message" && req.method === "POST") {
    const businessMessageAuth = deps.authorizeBusinessMessage?.(req) ?? 503;
    if (businessMessageAuth !== true) {
      sendApiJson(
        res,
        businessMessageAuth === 503 ? 503 : 401,
        { error: businessMessageAuth === 503 ? "Business message token sozlanmagan" : "Business message ruxsati yo'q" }
      );
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const result = await createWarehouseTransaction(body);
      sendApiJson(res, 201, {
        ok: true,
        transactionId: result.transaction.id,
        user: result.user.fullName,
        amountKg: result.transaction.amountKg,
        totalPrice: result.transaction.totalPrice,
      });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Xabar formati noto'g'ri" });
    }
    return true;
  }

  if (apiPath === "/api/telegram/messages" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) return true;
    const limit = Math.min(Number(new URL(req.url || "/", "http://x").searchParams.get("limit")) || 50, 200);
    const messages = readWarehouse((state) =>
      (Array.isArray(state.telegramMessages) ? state.telegramMessages : []).slice(0, limit)
    );
    sendApiJson(res, 200, { ok: true, messages });
    return true;
  }

  if (apiPath === "/api/warehouse/pending" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const { pending, stockKg, pricing } = readWarehouse((state) => {
      const pricing = currentWarehousePricing(state);
      return {
        pending: listPendingTransactions(state, pricing),
        stockKg: state.warehouse.currentStockKg,
        pricing,
      };
    });
    sendApiJson(res, 200, {
      ok: true,
      pending,
      stockKg,
      pricing,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/customers" && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      realm: "warehouse-seller",
      permission: ["seller", "customers", "write_cash_sale", "write_transfer_sale"],
      message: "Mijoz qo'shish uchun sotuvchi ruxsati kerak",
    });
    if (!operator) {
      return true;
    }
    const { customers, stockKg, pricing } = readWarehouse((state) => {
      const pricing = currentWarehousePricing(state);
      const allCustomers = listCustomerSummaries(state, pricing);
      return {
        customers: allCustomers.filter((customer) => canAccessCustomer(operator, customer)).map(customer => safeCustomer(customer, operator)),
        stockKg: state.warehouse.currentStockKg,
        pricing,
      };
    });
    sendApiJson(res, 200, {
      ok: true,
      customers,
      summary: isAdminOperator(operator) ? summarizeCustomers(customers) : { count: customers.length },
      stockKg,
      pricing,
      operator: {
        role: operator.role,
        username: operator.username,
        fullName: operator.fullName,
        permissions: Array.isArray(operator.permissions) ? operator.permissions : [],
      },
    });
    return true;
  }

  if (apiPath === "/api/warehouse/customer-catalog" && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: ["customers", "seller"],
      message: "Mijozlar sahifasi uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const catalog = readWarehouse((state) => {
      const grouped = groupCustomersByPaymentType(state, currentWarehousePricing(state));
      const filterCustomers = (list) => list.filter((customer) => canAccessCustomer(operator, customer)).map(customer => safeCustomer(customer, operator));
      return {
        cashCustomers: filterCustomers(grouped.cashCustomers || []),
        transferCustomers: filterCustomers(grouped.transferCustomers || []),
        otherCustomers: filterCustomers(grouped.otherCustomers || []),
      };
    });
    sendApiJson(res, 200, {
      ok: true,
      operator,
      ...catalog,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/order-customer-directory" && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: ["orders", "customers"],
      message: "Zakaz sahifasi uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const customers = readWarehouse((state) => {
      const pricing = currentWarehousePricing(state);
      const allCustomers = listCustomerSummaries(state, pricing);
      return allCustomers.filter((customer) => canAccessCustomer(operator, customer)).map(customer => safeCustomer(customer, operator));
    });
    sendApiJson(res, 200, {
      ok: true,
      customers,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/orders" && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: "orders",
      message: "Zakazlar sahifasi uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const orders = readWarehouse((state) => {
      const allOrders = listWarehouseOrders(state);
      if (isAdminOperator(operator)) {
        return allOrders;
      }
      const operatorId = Number(operator?.id);
      if (!Number.isFinite(operatorId) || operatorId <= 0) {
        return [];
      }
      return allOrders.filter((entry) => Number(entry.operatorId) === operatorId);
    });
    sendApiJson(res, 200, {
      ok: true,
      orders,
      operator,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/orders" && req.method === "POST") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: "orders",
      message: "Zakaz yozish uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, operator);
    try {
      const outcome = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return { replay: true, statusCode: hit.statusCode, responseBody: hit.responseBody };
        }
        const order = createWarehouseOrder(state, body, operator);
        const responseBody = { ok: true, order };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody };
      });
      sendApiJson(res, outcome.statusCode, outcome.responseBody);
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Zakazni saqlab bo'lmadi" });
    }
    return true;
  }

  const orderDetailMatch = apiPath.match(/^\/api\/warehouse\/orders\/(\d+)$/);
  if (orderDetailMatch && req.method === "PUT") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: "orders",
      message: "Zakazni tahrirlash uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const orderId = Number(orderDetailMatch[1]);
      const order = await writeWarehouse((state) => {
        const existing = (state.orders || []).find((e) => e.id === orderId);
        if (!existing) {
          const err = new Error("Zakaz topilmadi");
          err.statusCode = 404;
          throw err;
        }
        if (!isAdminOperator(operator) && Number(existing.operatorId) !== Number(operator.id)) {
          const err = new Error("Bu zakazni tahrirlash uchun ruxsat yo'q");
          err.statusCode = 403;
          throw err;
        }
        return updateWarehouseOrder(state, orderId, body, operator);
      });
      sendApiJson(res, 200, { ok: true, order });
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Zakazni yangilab bo'lmadi" });
    }
    return true;
  }

  if (orderDetailMatch && req.method === "DELETE") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: "orders",
      message: "Zakazni o'chirish uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    try {
      const orderId = Number(orderDetailMatch[1]);
      const result = await writeWarehouse((state) => {
        const existing = (state.orders || []).find((e) => e.id === orderId);
        if (!existing) {
          const err = new Error("Zakaz topilmadi");
          err.statusCode = 404;
          throw err;
        }
        if (!isAdminOperator(operator) && Number(existing.operatorId) !== Number(operator.id)) {
          const err = new Error("Bu zakazni o'chirish uchun ruxsat yo'q");
          err.statusCode = 403;
          throw err;
        }
        return deleteWarehouseOrder(state, orderId);
      });
      sendApiJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Zakazni o'chirib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/customers" && req.method === "POST") {
    const operator = assertWarehouseOperator(req, res, {
      permission: "customers",
      allowAdmin: true,
      realm: "warehouse-seller",
      message: "Mijoz qo'shish учун sotuvchi yoki admin ruxsati kerak",
    });
    if (!operator) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, operator);
    try {
      const outcome = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return { replay: true, statusCode: hit.statusCode, responseBody: hit.responseBody };
        }
        assertCustomerWriteAccess(state, body, operator);
        const customer = upsertCustomer(state, body, { actor: operator });
        const responseBody = { ok: true, customer: safeCustomer(customer, operator) };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody };
      });
      sendApiJson(res, outcome.statusCode, outcome.responseBody);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Mijozni saqlab bo'lmadi" });
    }
    return true;
  }

  const customerDetailMatch = apiPath.match(/^\/api\/warehouse\/customers\/(\d+)$/);
  if (customerDetailMatch && req.method === "PUT") {
    const operator = assertWarehouseOperator(req, res, {
      permission: "customers",
      allowAdmin: true,
      realm: "warehouse-seller",
      message: "Mijozni tahrirlash учун sotuvchi yoki admin ruxsati kerak",
    });
    if (!operator) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const outcome = await writeWarehouse((state) => {
        const customerId = Number(customerDetailMatch[1]);
        const detail = getCustomerDetail(state, customerId, currentWarehousePricing(state));
        if (!canAccessCustomer(operator, detail?.customer || null)) {
          const err = new Error("Bu mijozga ruxsat yo'q");
          err.statusCode = 403;
          throw err;
        }
        const customer = upsertCustomer(state, { ...body, userId: customerId }, { actor: operator });
        return { ok: true, customer: safeCustomer(customer, operator) };
      });
      sendApiJson(res, 200, outcome);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Mijozni yangilab bo'lmadi" });
    }
    return true;
  }

  if (customerDetailMatch && req.method === "DELETE") {
    const operator = assertWarehouseOperator(req, res, {
      permission: "customers",
      allowAdmin: true,
      realm: "warehouse-seller",
      message: "Mijozni o'chirish учун sotuvchi yoki admin ruxsati kerak",
    });
    if (!operator) {
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        const detail = getCustomerDetail(state, Number(customerDetailMatch[1]), currentWarehousePricing(state));
        if (!canAccessCustomer(operator, detail?.customer || null)) {
          const err = new Error("Bu mijozga ruxsat yo'q");
          err.statusCode = 403;
          throw err;
        }
        return deleteCustomer(state, Number(customerDetailMatch[1]));
      });
      sendApiJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, e.statusCode || 404, { error: e.message || "Mijozni o'chirib bo'lmadi" });
    }
    return true;
  }

  const clearHistoryMatch = apiPath.match(/^\/api\/warehouse\/customers\/(\d+)\/clear-history$/);
  if (clearHistoryMatch && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        return clearCustomerHistory(state, Number(clearHistoryMatch[1]));
      });
      sendApiJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Tarixni tozalab bo'lmadi" });
    }
    return true;
  }

  if (customerDetailMatch && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      permission: ["customers", "seller"],
      message: "Mijoz sahifasi uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    try {
      const detail = readWarehouse((state) =>
        getCustomerDetail(state, Number(customerDetailMatch[1]), currentWarehousePricing(state))
      );
      if (!canAccessCustomer(operator, detail?.customer || null)) {
        sendApiJson(res, 403, { error: "Bu mijozga ruxsat yo'q" });
        return true;
      }
      sendApiJson(res, 200, {
        ok: true,
        ...detail,
        operator,
        balanceVisible: canViewBalance(operator, detail.customer),
        summary: safeCustomer(detail.summary, operator),
        history: canViewBalance(operator, detail.customer) ? detail.history : [],
      });
    } catch (e) {
      sendApiJson(res, 404, { error: e.message || "Mijoz topilmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/staff-directory" && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-staff",
      message: "Xodimlar ro'yxatini ko'rish uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const staff = readWarehouse((state) =>
      listStaffAccounts(state)
        .filter((entry) => entry && entry.active !== false)
        .map((entry) => ({
          id: entry.id,
          username: entry.username,
          fullName: entry.fullName,
          role: entry.role,
          permissions: Array.isArray(entry.permissions) ? entry.permissions : [],
        }))
    );
    sendApiJson(res, 200, {
      ok: true,
      staff,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/auth-status" && req.method === "GET") {
    const token = extractWarehouseAccessToken(req)
      || (new URL(req.url || "/", "http://x").searchParams.get("access") || "").trim();
    if (!token) {
      sendApiJson(res, 401, { error: "Token topilmadi" });
      return true;
    }
    const operator = authenticateRequestStaff(req, token);
    if (!operator) {
      sendApiJson(res, 401, { error: "Token noto'g'ri" });
      return true;
    }
    sendApiJson(res, 200, {
      ok: true,
      username: operator.username,
      fullName: operator.fullName,
      role: operator.role,
      permissions: operator.hasPin && !operator.isUnlocked ? [] : operator.permissions || [],
      hasPin: operator.hasPin,
      isUnlocked: operator.isUnlocked,
      isWaitingForPin: operator.hasPin && !operator.isUnlocked,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/verify-pin" && req.method === "POST") {
    const token = extractWarehouseAccessToken(req) || (new URL(req.url || "/", "http://x").searchParams.get("access") || "").trim();
    if (!token) {
      sendApiJson(res, 401, { error: "Token topilmadi" });
      return true;
    }
    const body = await readPostJson(req);
    if (!body || !body.pin) {
      sendApiJson(res, 400, { error: "PIN киритинг" });
      return true;
    }
    try {
      await writeWarehouse((state) => verifyStaffPin(state, token, body.pin));
      // After verification, look up the now-unlocked operator to return full profile
      issueStaffSession(req, res, token);
      const unlockedOperator = readWarehouse((state) => authenticateStaffAccessToken(state, token));
      sendApiJson(res, 200, {
        ok: true,
        username: unlockedOperator?.username || '',
        fullName: unlockedOperator?.fullName || '',
        role: unlockedOperator?.role || 'seller',
        permissions: unlockedOperator?.permissions || [],
        isUnlocked: true,
      });
    } catch (e) {
      deps.recordFailedStaffAuth?.();
      sendApiJson(res, 401, { error: e.message || "PIN noto'g'ri" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/staff" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const staff = readWarehouse((state) => listStaffAccounts(state));
    sendApiJson(res, 200, {
      ok: true,
      staff,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/deleted-customers" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const customers = readWarehouse((state) => listDeletedCustomers(state));
    sendApiJson(res, 200, {
      ok: true,
      customers,
    });
    return true;
  }

  const deletedCustomerMatch = apiPath.match(/^\/api\/warehouse\/deleted-customers\/(\d+)\/restore$/);
  if (deletedCustomerMatch && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      const result = await writeWarehouse((state) => restoreDeletedCustomer(state, Number(deletedCustomerMatch[1])));
      const customers = readWarehouse((state) => listDeletedCustomers(state));
      sendApiJson(res, 200, {
        ok: true,
        ...result,
        customers,
      });
    } catch (e) {
      sendApiJson(res, 404, { error: e.message || "Mijozni tiklab bo'lmadi" });
    }
    return true;
  }
  const deletedCustomerPermanentMatch = apiPath.match(/^\/api\/warehouse\/deleted-customers\/(\d+)$/);
  if (deletedCustomerPermanentMatch && req.method === "DELETE") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      const result = await writeWarehouse((state) => permanentlyDeleteCustomer(state, Number(deletedCustomerPermanentMatch[1])));
      const customers = readWarehouse((state) => listDeletedCustomers(state));
      sendApiJson(res, 200, {
        ok: true,
        ...result,
        customers,
      });
    } catch (e) {
      sendApiJson(res, 404, { error: e.message || "Mijozni butunlay ўчириб бўлмади" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/staff" && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        const staff = createStaffAccount(state, body);
        return { staff, allStaff: listStaffAccounts(state) };
      });
      sendApiJson(res, 201, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Xodimni saqlab bo'lmadi" });
    }
    return true;
  }

  const staffPermissionsMatch = apiPath.match(/^\/api\/warehouse\/staff\/(\d+)\/permissions$/);
  if (staffPermissionsMatch && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        const staff = updateStaffAccountPermissions(state, Number(staffPermissionsMatch[1]), body.permissions);
        return { staff, allStaff: listStaffAccounts(state) };
      });
      sendApiJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Ruxsatlarni saqlab bo'lmadi" });
    }
    return true;
  }

  const staffAccessLinksMatch = apiPath.match(/^\/api\/warehouse\/staff\/(\d+)\/access-links$/);
  if (staffAccessLinksMatch && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        const link = createStaffAccessLink(state, Number(staffAccessLinksMatch[1]), body.permission);
        return { link, allStaff: listStaffAccounts(state) };
      });
      sendApiJson(res, 201, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Link yaratib bo'lmadi" });
    }
    return true;
  }

  const staffAccessLinkRevokeMatch = apiPath.match(/^\/api\/warehouse\/staff\/(\d+)\/access-links\/([^/]+)$/);
  if (staffAccessLinkRevokeMatch && req.method === "DELETE") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        const link = revokeStaffAccessLink(state, Number(staffAccessLinkRevokeMatch[1]), staffAccessLinkRevokeMatch[2]);
        return { link, allStaff: listStaffAccounts(state) };
      });
      sendApiJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Linkni bekor qilib bo'lmadi" });
    }
    return true;
  }

  const staffDeleteMatch = apiPath.match(/^\/api\/warehouse\/staff\/(\d+)$/);
  if (staffDeleteMatch && req.method === "DELETE") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      const result = await writeWarehouse((state) => {
        const staff = deleteStaffAccount(state, Number(staffDeleteMatch[1]));
        return { staff, allStaff: listStaffAccounts(state) };
      });
      sendApiJson(res, 200, { ok: true, ...result });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Xodimni o'chirib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/approved" && req.method === "GET") {
    const paymentType = u.searchParams.get("paymentType") || "all";
    if (!["cash", "transfer", "all"].includes(paymentType)) { sendApiJson(res, 400, { error: "Hisobot turi noto'g'ri" }); return true; }
    if (paymentType === "all" && !assertWarehouseAdmin(req, res)) return true;
    const requiredPermission = paymentType === "transfer" ? "transfer" : "cash";
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-accountant",
      permission: requiredPermission,
      message: "Hisobot sahifasi uchun ruxsat kerak",
    });
    if (!operator) {
      return true;
    }
    const { approved, pricing, handoffs } = readWarehouse((state) => {
      const pricing = currentWarehousePricing(state);
      return {
        approved: listApprovedTransactions(state, paymentType, pricing),
        pricing,
        handoffs: listSellerCashHandoffs(state),
      };
    });
    const handoffSummary = Object.values(handoffs.reduce((groups, handoff) => {
      const sellerName = handoff.operatorFullName || handoff.operatorUsername || "Noma'lum sotuvchi";
      const current = groups[sellerName] || {
        sellerName,
        count: 0,
        totalAmount: 0,
        lastReceivedAt: null,
      };
      current.count += 1;
      current.totalAmount += Number(handoff.amount || 0);
      if (!current.lastReceivedAt || new Date(handoff.receivedAt || 0) > new Date(current.lastReceivedAt)) {
        current.lastReceivedAt = handoff.receivedAt || null;
      }
      groups[sellerName] = current;
      return groups;
    }, {}));
    sendApiJson(res, 200, {
      ok: true,
      paymentType,
      approved,
      operator: {
        role: operator.role,
        username: operator.username,
        fullName: operator.fullName,
        permissions: Array.isArray(operator.permissions) ? operator.permissions : [],
      },
      summary: summarizeApprovedTransactions(approved),
      handoffs,
      handoffSummary,
      pricing,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/receipts" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const { receipts, summary } = readWarehouse((state) => {
      const receipts = listWarehouseReceipts(state);
      return {
        receipts,
        summary: summarizeWarehouseReceipts(receipts),
      };
    });
    sendApiJson(res, 200, { ok: true, receipts, summary });
    return true;
  }

  if (apiPath === "/api/warehouse/receipts" && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, {
      kind: "admin",
      role: "admin",
      id: 0,
      username: "admin",
    });
    try {
      const { replay, statusCode, responseBody } = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return {
            replay: true,
            statusCode: hit.statusCode,
            responseBody: hit.responseBody,
          };
        }
        const receipt = recordWarehouseReceipt(state, body);
        const responseBody = {
          ok: true,
          receipt,
          stockKg: state.warehouse.currentStockKg,
        };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody };
      });
      sendApiJson(res, statusCode, responseBody);
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Kirimni yozib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/seller-sale" && req.method === "POST") {
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const operator = assertSellerWriteOperator(body, "Savdo yozish uchun mos ruxsat kerak");
    if (!operator) {
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, operator);
    try {
      const { replay, statusCode, responseBody, result } = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return {
            replay: true,
            statusCode: hit.statusCode,
            responseBody: hit.responseBody,
            result: null,
          };
        }
        const pricing = currentWarehousePricing(state);
        assertCustomerWriteAccess(state, body, operator);
        const result = recordApprovedSale(state, body, {
          pricing,
          actor: operator,
        });
        const responseBody = {
          ok: true,
          customer: safeCustomer(result.user, operator),
          debt: canViewBalance(operator, result.user) ? result.debt : null,
          totalPaid: result.totalPaid,
          transaction: result.transaction,
          stockKg: state.warehouse.currentStockKg,
          pricing,
        };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody, result };
      });
      if (replay) {
        sendApiJson(res, statusCode, responseBody);
        return true;
      }
      const saleCashPaid = Number(result.transaction?.cashPaidAmount || 0);
      const saleTransferPaid = Number(result.transaction?.transferPaidAmount || 0);
      const saleMsgText = buildChannelSaleMsg(
        result.user?.fullName || "Noma'lum",
        result.transaction.amountKg,
        result.transaction.totalPrice,
        saleCashPaid,
        saleTransferPaid,
        result.debt
      );
      await sendTelegramChannelMessage(saleMsgText);
      if (saleCashPaid > 0) await sendTelegramCashChannelMessage(saleMsgText);
      if (saleTransferPaid > 0) await sendTelegramTransferChannelMessage(saleMsgText);
      await sendTransactionPhotosToChannels(
        result.transaction?.photos,
        saleCashPaid,
        saleTransferPaid,
        `👤 ${result.user?.fullName || "Noma'lum"} | ${result.transaction.amountKg} kg`
      );
      await sendTelegramMessage(
        result.user?.telegramId,
        buildCustomerSaleMsg(
          result.user?.fullName || "Hurmatli mijoz",
          result.transaction.amountKg,
          result.transaction.totalPrice,
          result.debt
        )
      );
      sendApiJson(res, statusCode, responseBody);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Savdoni yozib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/customer-payment" && req.method === "POST") {
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const operator = assertSellerWriteOperator(body, "To'lov yozish uchun mos ruxsat kerak");
    if (!operator) {
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, operator);
    try {
      const { replay, statusCode, responseBody, result } = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return {
            replay: true,
            statusCode: hit.statusCode,
            responseBody: hit.responseBody,
            result: null,
          };
        }
        const pricing = currentWarehousePricing(state);
        assertCustomerWriteAccess(state, body, operator);
        const result = recordCustomerPayment(state, body, {
          pricing,
          actor: operator,
        });
        const responseBody = {
          ok: true,
          customer: safeCustomer(result.user, operator),
          debt: canViewBalance(operator, result.user) ? result.debt : null,
          totalPaid: result.totalPaid,
          transaction: result.transaction,
          pricing,
        };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody, result };
      });
      if (replay) {
        sendApiJson(res, statusCode, responseBody);
        return true;
      }
      const payCashPaid = Number(result.transaction?.cashPaidAmount || 0);
      const payTransferPaid = Number(result.transaction?.transferPaidAmount || 0);
      const payMsgText = buildChannelPaymentMsg(
        result.user?.fullName || "Noma'lum",
        payCashPaid,
        payTransferPaid,
        result.debt
      );
      await sendTelegramChannelMessage(payMsgText);
      if (payCashPaid > 0) await sendTelegramCashChannelMessage(payMsgText);
      if (payTransferPaid > 0) await sendTelegramTransferChannelMessage(payMsgText);
      await sendTransactionPhotosToChannels(
        result.transaction?.photos,
        payCashPaid,
        payTransferPaid,
        `👤 ${result.user?.fullName || "Noma'lum"} | To'lov`
      );
      await sendTelegramMessage(
        result.user?.telegramId,
        buildCustomerPaymentMsg(
          result.user?.fullName || "Hurmatli mijoz",
          payCashPaid,
          payTransferPaid,
          result.debt
        )
      );
      sendApiJson(res, statusCode, responseBody);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "To'lovni yozib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/customer-return" && req.method === "POST") {
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const operator = assertSellerWriteOperator(body, "Qaytarish yozish uchun mos ruxsat kerak");
    if (!operator) {
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, operator);
    try {
      const { replay, statusCode, responseBody, result } = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return {
            replay: true,
            statusCode: hit.statusCode,
            responseBody: hit.responseBody,
            result: null,
          };
        }
        const pricing = currentWarehousePricing(state);
        assertCustomerWriteAccess(state, body, operator);
        const result = recordCustomerReturn(state, body, {
          pricing,
          actor: operator,
        });
        const responseBody = {
          ok: true,
          customer: safeCustomer(result.user, operator),
          debt: canViewBalance(operator, result.user) ? result.debt : null,
          totalPaid: result.totalPaid,
          transaction: result.transaction,
          stockKg: state.warehouse.currentStockKg,
          pricing,
        };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody, result };
      });
      if (replay) {
        sendApiJson(res, statusCode, responseBody);
        return true;
      }
      const returnMsgText = buildChannelReturnMsg(
        result.user?.fullName || "Noma'lum",
        result.transaction.amountKg,
        result.transaction.totalPrice,
        result.debt
      );
      await sendTelegramChannelMessage(returnMsgText);
      await sendTelegramMessage(
        result.user?.telegramId,
        buildCustomerReturnMsg(
          result.user?.fullName || "Hurmatli mijoz",
          result.transaction.amountKg,
          result.transaction.totalPrice,
          result.debt
        )
      );
      sendApiJson(res, statusCode, responseBody);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Qaytarishni yozib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/seller-cash-handoffs" && req.method === "GET") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-accountant",
      permission: "cash",
      message: "Pul topshirish tarixini ko'rish uchun kassir ruxsati kerak",
    });
    if (!operator) {
      return true;
    }
    const handoffs = readWarehouse((state) => listSellerCashHandoffs(state));
    const handoffSummary = Object.values(handoffs.reduce((groups, handoff) => {
      const sellerName = handoff.operatorFullName || handoff.operatorUsername || "Noma'lum sotuvchi";
      const current = groups[sellerName] || { sellerName, count: 0, totalAmount: 0, lastReceivedAt: null };
      current.count += 1;
      current.totalAmount += Number(handoff.amount || 0);
      if (!current.lastReceivedAt || new Date(handoff.receivedAt || 0) > new Date(current.lastReceivedAt)) {
        current.lastReceivedAt = handoff.receivedAt || null;
      }
      groups[sellerName] = current;
      return groups;
    }, {}));
    sendApiJson(res, 200, { ok: true, handoffs, handoffSummary });
    return true;
  }

  if (apiPath === "/api/warehouse/seller-cash-handoffs" && req.method === "POST") {
    const operator = assertWarehouseOperator(req, res, {
      allowAdmin: true,
      realm: "warehouse-seller",
      permission: "seller",
      message: "Pul topshirishni yozish uchun sotuvchi ruxsati kerak",
    });
    if (!operator) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, operator);
    try {
      const { replay, statusCode, responseBody } = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return {
            replay: true,
            statusCode: hit.statusCode,
            responseBody: hit.responseBody,
          };
        }
        const handoff = recordSellerCashHandoff(state, body, {
          actor: operator,
        });
        const responseBody = {
          ok: true,
          handoff,
        };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 201, responseBody);
        return { replay: false, statusCode: 201, responseBody };
      });
      sendApiJson(res, statusCode, responseBody);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Pul topshirishni yozib bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/pricing" && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const pricing = await writeWarehouse((state) => updateWarehousePricing(state, body));
      sendApiJson(res, 200, { ok: true, pricing });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Narxlarni saqlab bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/admin-credentials" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const credentials = readWarehouse((state) => readConfiguredAdminCredentials(state));
    sendApiJson(res, 200, {
      ok: true,
      username: credentials.username,
      source: credentials.source,
      updatedAt: loadWarehouse()?.adminCredentials?.updatedAt || null,
    });
    return true;
  }

  if (apiPath === "/api/warehouse/admin-credentials" && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const next = parseAdminCredentialsBody(body);
      const saved = await writeWarehouse((state) => {
        setConfiguredAdminCredentials(state, next.username, next.password);
        const effective = readConfiguredAdminCredentials(state);
        return {
          username: effective.username,
          source: effective.source,
          updatedAt: state?.adminCredentials?.updatedAt || null,
        };
      });

      sendApiJson(res, 200, {
        ok: true,
        credentials: saved,
      });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Login/parolni saqlab bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/stock" && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    try {
      const { stockKg, pricing } = await writeWarehouse((state) => {
        const stockKg = seedWarehouseStock(state, body.stockKg);
        return { stockKg, pricing: currentWarehousePricing(state) };
      });
      sendApiJson(res, 200, { ok: true, stockKg, pricing });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Ombor miqdori noto'g'ri" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/clear-history" && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      await writeWarehouse((state) => {
        state.transactions = [];
        state.orders = [];
        state.deletedCustomers = [];
        state.sellerCashHandoffs = [];
        state.telegramMessages = [];
        state.idempotencyRequests = [];
        if (Array.isArray(state.users)) {
          for (const user of state.users) {
            user._debtCache = {
              cashDebt: 0,
              transferDebt: 0,
              currentDebt: 0
            };
          }
        }
      });
      sendApiJson(res, 200, { ok: true });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Tarixni tozalab bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/forecast" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const months = Number(new URL(req.url, "http://localhost").searchParams.get("months") || 3);
    try {
      const forecast = await forecaster.forecast(months);
      sendApiJson(res, 200, { success: true, forecast });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Prognoz hisoblab bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/reorder-suggestions" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    try {
      const suggestions = await forecaster.getReorderSuggestions();
      sendApiJson(res, 200, { success: true, suggestions });
    } catch (e) {
      sendApiJson(res, 400, { error: e.message || "Tavsiyalar olinmadi" });
    }
    return true;
  }

  const approveMatch = apiPath.match(/^\/api\/warehouse\/approve\/(\d+)$/);
  if (approveMatch && req.method === "POST") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const body = await readPostJson(req);
    if (body === null) {
      sendApiJson(res, 400, { error: "JSON formati noto'g'ri" });
      return true;
    }
    const idempotencyKey = extractIdempotencyKey(req);
    const idempotencyFingerprint = buildIdempotencyFingerprint(apiPath, body, {
      kind: "admin",
      role: "admin",
      id: 0,
      username: "admin",
    });
    try {
      const { replay, statusCode, responseBody, result } = await writeWarehouse((state) => {
        const hit = getIdempotencyHit(state, idempotencyKey, idempotencyFingerprint);
        if (hit.type === "conflict") {
          const err = new Error("Idempotency key boshqa so'rov bilan ishlatilgan");
          err.statusCode = 409;
          throw err;
        }
        if (hit.type === "replay") {
          return {
            replay: true,
            statusCode: hit.statusCode,
            responseBody: hit.responseBody,
            result: null,
          };
        }
        const pricing = currentWarehousePricing(state);
        const result = approveTransaction(
          state,
          Number(approveMatch[1]),
          normalizeApprovalPayment(body),
          { pricing }
        );
        const responseBody = {
          ok: true,
          debt: canViewBalance(operator, result.user) ? result.debt : null,
          totalPaid: result.totalPaid,
          cashPaidAmount: result.transaction.cashPaidAmount,
          transferPaidAmount: result.transaction.transferPaidAmount,
          stockKg: state.warehouse.currentStockKg,
          pricing,
        };
        saveIdempotencyResult(state, idempotencyKey, idempotencyFingerprint, 200, responseBody);
        return { replay: false, statusCode: 200, responseBody, result };
      });
      if (replay) {
        sendApiJson(res, statusCode, responseBody);
        return true;
      }
      const approveCashPaid = Number(result.transaction?.cashPaidAmount || 0);
      const approveTransferPaid = Number(result.transaction?.transferPaidAmount || 0);
      const approveMsgText = buildChannelApprovalMsg(
        result.user?.fullName || "Noma'lum",
        result.transaction.amountKg,
        result.transaction.totalPrice,
        approveCashPaid,
        approveTransferPaid,
        result.debt
      );
      await sendTelegramChannelMessage(approveMsgText);
      if (approveCashPaid > 0) await sendTelegramCashChannelMessage(approveMsgText);
      if (approveTransferPaid > 0) await sendTelegramTransferChannelMessage(approveMsgText);
      await sendTransactionPhotosToChannels(
        result.transaction?.photos,
        approveCashPaid,
        approveTransferPaid,
        `👤 ${result.user?.fullName || "Noma'lum"} | Tasdiqlandi`
      );
      await sendTelegramMessage(
        result.user?.telegramId,
        buildDebtReply(result.user?.fullName || "mijoz", result.debt)
      );
      sendApiJson(res, statusCode, responseBody);
    } catch (e) {
      sendApiJson(res, e.statusCode || 400, { error: e.message || "Tranzaksiyani tasdiqlab bo'lmadi" });
    }
    return true;
  }

  if (apiPath === "/api/warehouse/export-csv" && req.method === "GET") {
    if (!assertWarehouseAdmin(req, res)) {
      return true;
    }
    const { csv } = readWarehouse((state) => {
      const pricing = currentWarehousePricing(state);
      const userMap = new Map(state.users.map((u) => [u.id, u.fullName]));
    const KIND_LABELS = { sale: "Savdo", payment: "To'lov", "pending-sale": "Kutilayotgan", return: "Qaytarish" };
    const STATUS_LABELS = { approved: "Tasdiqlangan", pending: "Kutilayotgan" };
    const SEP = ";";
    const csvEscape = (v) => {
      const s = String(v == null ? "" : v);
      return s.includes(SEP) || s.includes('"') || s.includes("\n") ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = ["Mijoz ismi", "Tur", "Holat", "Sana", "kg", "Summa (so'm)", "Naqd to'lov", "O'tkazma to'lov"].join(SEP);
    const rows = state.transactions
      .slice()
      .sort((a, b) => new Date(a.approvedAt || a.createdAt || 0) - new Date(b.approvedAt || b.createdAt || 0))
      .map((tx) => {
        const name = userMap.get(tx.userId) || "Noma'lum";
        const kind = KIND_LABELS[tx.kind || (tx.status === "pending" ? "pending-sale" : "sale")] || tx.kind || "";
        const status = STATUS_LABELS[tx.status] || tx.status || "";
        const date = tx.approvedAt || tx.createdAt || "";
        const dateStr = date ? new Date(date).toLocaleDateString("ru-RU") : "";
        const kg = Number(tx.amountKg || 0);
        const total = Number(tx.totalPrice || 0);
        const cash = Number(tx.cashPaidAmount || 0);
        const transfer = Number(tx.transferPaidAmount || 0);
        return [name, kind, status, dateStr, kg, total, cash, transfer].map(csvEscape).join(SEP);
      });
      return {
        csv: [header, ...rows].join("\r\n"),
      };
    });
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="akbel-export.csv"',
    });
    res.end("\uFEFF" + csv);
    return true;
  }

  return false;
}
