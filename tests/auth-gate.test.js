import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createStaffAccessLink,
  createStaffAccount,
  loadWarehouseState,
  saveWarehouseState,
  seedWarehouseStock,
  upsertCustomer,
} from "../lib/warehouse-bot.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const tempPaths = [];
const childProcesses = [];

afterEach(async () => {
  while (childProcesses.length) {
    const child = childProcesses.pop();
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 3000);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
  while (tempPaths.length) {
    fs.rmSync(tempPaths.pop(), { recursive: true, force: true });
  }
});

function makeTempDir(prefix = "warehouse-auth-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempPaths.push(dir);
  return dir;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
    server.on("error", reject);
  });
}

function requestWithHost(port, requestPath, host) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        headers: { Host: host },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response));
      }
    );
    request.once("error", reject);
  });
}

async function waitForServer(url) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      if (response.status >= 200 && response.status < 500) {
        return;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not become ready: ${url}`);
}

async function startServer(options = {}) {
  const port = await getFreePort();
  const dataDir = makeTempDir();
  const statePath = path.join(dataDir, "warehouse.json");
  const state = loadWarehouseState(statePath);
  if (typeof options.seedState === "function") {
    options.seedState(state);
    saveWarehouseState(statePath, state);
  }

  const env = {
    ...process.env,
    PORT: String(port),
    WAREHOUSE_STATE_FILE: statePath,
    WAREHOUSE_SITE_TOKEN: "test-site-token",
    WAREHOUSE_ALLOWED_ORIGIN: options.allowedOrigin || "",
    WAREHOUSE_ADMIN_USERNAME: options.adminUsername || "admin1",
    WAREHOUSE_ADMIN_PASSWORD: options.adminPassword || "adminpass1",
    TELEGRAM_WEBHOOK_SECRET: options.telegramWebhookSecret || "",
    TELEGRAM_ADMIN_USER_ID: options.telegramAdminUserId || "",
    WAREHOUSE_BUSINESS_MESSAGE_TOKEN: options.businessMessageToken || "",
  };

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  childProcesses.push(child);

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });

  await waitForServer(`http://127.0.0.1:${port}/warehouse-register`);

  return {
    port,
    statePath,
    child,
    getStderr() {
      return stderr;
    },
  };
}

describe("warehouse auth gate", () => {
  test("redirects public IP page requests to the configured domain", async () => {
    const server = await startServer({
      allowedOrigin: "https://akbelim.com",
    });

    const pageResponse = await requestWithHost(
      server.port,
      "/warehouse/seller/sale/cash?access=test-token",
      "178.218.207.161"
    );

    assert.equal(pageResponse.statusCode, 302);
    assert.equal(
      pageResponse.headers.location,
      "https://akbelim.com/warehouse/seller/sale/cash?access=test-token"
    );

    const healthResponse = await requestWithHost(server.port, "/healthz", "178.218.207.161");
    assert.equal(healthResponse.statusCode, 200);
    assert.equal(server.getStderr(), "");
  });

  test("renders admin login form and guidance text", async () => {
    const server = await startServer();
    const firstResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      redirect: "manual",
    });

    assert.equal(firstResponse.status, 302);
    const location = firstResponse.headers.get("location");
    assert.match(location || "", /^\/warehouse-register\?__v=/);

    const response = await fetch(`http://127.0.0.1:${server.port}${location}`, {
      redirect: "manual",
    });
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.match(body, /Admin login va parolni kiriting/);
    assert.match(body, /Xodimlar admin bergan maxsus havola orqali PIN bilan kiradi/);
    assert.equal(server.getStderr(), "");
  });

  test("accepts valid admin login and rejects missing credentials", async () => {
    const server = await startServer();

    const successBody = new URLSearchParams({
      username: "admin1",
      password: "adminpass1",
    });
    const success = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      body: successBody,
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });

    assert.equal(success.status, 302);
    assert.equal(success.headers.get("location"), "/warehouse/admin");
    const siteCookie = success.headers.get("set-cookie") || "";
    assert.match(siteCookie, /warehouse-site=/);

    const adminPage = await fetch(`http://127.0.0.1:${server.port}/warehouse/admin`, {
      redirect: "manual",
      headers: { Cookie: siteCookie.split(";")[0] },
    });
    assert.equal(adminPage.status, 200);
    assert.match(await adminPage.text(), /Admin/);

    const failureBody = new URLSearchParams({ username: "admin1" });
    const failure = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      body: failureBody,
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });

    assert.equal(failure.status, 302);
    assert.equal(failure.headers.get("location"), "/warehouse-register?error=missing_credentials");
    assert.equal(server.getStderr(), "");
  });

  test("cash sale customer response returns the authenticated operator profile", async () => {
    const server = await startServer({
      seedState(state) {
        createStaffAccount(state, {
          username: "sale-seller",
          password: "sellerpass1",
          fullName: "Sale Seller",
          role: "seller",
          permissions: ["write_cash_sale"],
        });
      },
    });

    async function fetchCustomerProfile(username, password) {
      const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
      const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/customers`, {
        headers: {
          Authorization: authorization,
          "X-Warehouse-Authorization": authorization,
        },
      });
      assert.equal(response.status, 200);
      return (await response.json()).operator;
    }

    assert.deepEqual(await fetchCustomerProfile("admin1", "adminpass1"), {
      role: "admin",
      username: "admin1",
      fullName: "Admin",
      permissions: [],
    });
    assert.deepEqual(await fetchCustomerProfile("sale-seller", "sellerpass1"), {
      role: "seller",
      username: "sale-seller",
      fullName: "Sale Seller",
      permissions: ["write_cash_sale"],
    });
    assert.equal(server.getStderr(), "");
  });

  test("allows same-host browser origin even when allowed origin is configured for another domain", async () => {
    const server = await startServer({
      allowedOrigin: "https://akbelim.com",
    });

    const sameHostOrigin = `http://127.0.0.1:${server.port}`;
    const sameHostResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/staff`, {
      headers: {
        Origin: sameHostOrigin,
      },
    });

    assert.equal(sameHostResponse.status, 401);

    const foreignOriginResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/staff`, {
      headers: {
        Origin: "http://evil.example",
      },
    });

    assert.equal(foreignOriginResponse.status, 403);
    assert.equal(server.getStderr(), "");
  });

  test("protects legacy sales, forecast, webhook and business-message routes", async () => {
    const server = await startServer();

    const salesResponse = await fetch(`http://127.0.0.1:${server.port}/api/sales`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    const salesForeignOriginResponse = await fetch(`http://127.0.0.1:${server.port}/api/sales`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({}),
    });
    const forecastResponse = await fetch(`http://127.0.0.1:${server.port}/api/forecast`);
    const webhookResponse = await fetch(`http://127.0.0.1:${server.port}/api/telegram/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: { text: "/ha", chat: { id: 1 }, from: { id: 1 } } }),
    });
    const businessMessageResponse = await fetch(`http://127.0.0.1:${server.port}/api/warehouse/business-message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Ali 12 kg" }),
    });

    assert.equal(salesResponse.status, 401);
    assert.equal(salesForeignOriginResponse.status, 403);
    assert.equal(forecastResponse.status, 401);
    assert.equal(webhookResponse.status, 503);
    assert.equal(businessMessageResponse.status, 503);
    assert.equal(server.getStderr(), "");
  });

  test("requires the configured Telegram webhook secret and admin sender ID", async () => {
    const server = await startServer({
      telegramWebhookSecret: "a-test-telegram-secret",
      telegramAdminUserId: "12345",
    });
    const url = `http://127.0.0.1:${server.port}/api/telegram/webhook`;
    const requestBody = JSON.stringify({
      message: { text: "/ha", chat: { id: 67890 }, from: { id: 67890 } },
    });
    const unauthorizedSender = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "a-test-telegram-secret",
      },
      body: requestBody,
    });

    assert.equal(unauthorizedSender.status, 403, server.getStderr());

    const configuredAdmin = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "a-test-telegram-secret",
      },
      body: JSON.stringify({
        message: { text: "/ha", chat: { id: 67890 }, from: { id: 12345 } },
      }),
    });
    assert.equal(configuredAdmin.status, 200, server.getStderr());
    assert.equal(server.getStderr(), "");
  });

  test("allows transfer access links to write transfer sales", async () => {
    let token = "";
    let customerId = 0;
    const server = await startServer({
      seedState(state) {
        seedWarehouseStock(state, 100);
        const customer = upsertCustomer(state, {
          fullName: "Transfer mijoz",
          paymentCategories: ["transfer"],
        });
        customerId = customer.id;
        const account = createStaffAccount(state, {
          username: "transfer1",
          password: "secret1",
          fullName: "Transfer One",
          role: "seller",
          permissions: ["seller", "write_transfer_sale"],
        });
        const link = createStaffAccessLink(state, account.id, "write_transfer_sale");
        token = link.token;
      },
    });

    const pageResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller/sale/transfer?access=${token}`, {
      redirect: "manual",
    });
    assert.equal(pageResponse.status, 200);
    const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/seller-sale`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "transfer-sale-test",
        "X-Warehouse-Access": token,
      },
      body: JSON.stringify({
        userId: customerId,
        amountKg: 1,
        blockCount: 1,
        priceType: "transfer",
        transferPaidAmount: 0,
      }),
    });
    const body = await response.json();

    assert.equal(response.status, 201);
    assert.equal(body.transaction.priceType, "transfer");
    assert.equal(server.getStderr(), "");
  });

  test("persists stock after admin receipt and staff access-link sale", async () => {
    let customerId = 0;
    const server = await startServer({
      seedState(state) {
        seedWarehouseStock(state, 100);
        const customer = upsertCustomer(state, { fullName: "API zanjir mijozi" });
        customerId = customer.id;
      },
    });

    const loginBody = new URLSearchParams({
      username: "admin1",
      password: "adminpass1",
    });
    const login = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      body: loginBody,
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    const adminCookie = (login.headers.get("set-cookie") || "").split(";")[0];
    assert.equal(login.status, 302);
    assert.match(adminCookie, /warehouse-site=/);

    const receipt = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/receipts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": adminCookie,
        "Idempotency-Key": "api-chain-receipt",
      },
      body: JSON.stringify({ amountKg: 25, blockCount: 2, kind: "receipt", note: "api chain" }),
    });
    const receiptBody = await receipt.json();
    const afterReceiptState = loadWarehouseState(server.statePath);

    assert.equal(receipt.status, 201);
    assert.equal(receiptBody.stockKg, 125);
    assert.equal(afterReceiptState.warehouse.currentStockKg, 125);
    assert.equal(afterReceiptState.stock.find((item) => item.id === "cheese").quantity, 125);

    const staffResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/staff`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": adminCookie,
      },
      body: JSON.stringify({
        username: "api-chain-seller",
        password: "secret1",
        fullName: "API Chain Seller",
        role: "seller",
        permissions: ["seller", "write_cash_sale"],
      }),
    });
    const staffBody = await staffResponse.json();
    assert.equal(staffResponse.status, 201);

    const linkResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/staff/${staffBody.staff.id}/access-links`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Cookie": adminCookie,
      },
      body: JSON.stringify({ permission: "all" }),
    });
    const linkBody = await linkResponse.json();
    const token = linkBody.link?.token || "";
    assert.equal(linkResponse.status, 201);
    assert.ok(token);

    const staffPage = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
    });
    assert.equal(staffPage.status, 200);
    assert.match(staffPage.headers.get("set-cookie") || "", /warehouse-staff-link=/);

    const sale = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/seller-sale`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "api-chain-sale",
        "X-Warehouse-Access": token,
      },
      body: JSON.stringify({
        userId: customerId,
        amountKg: 7,
        blockCount: 1,
        priceType: "cash",
        cashPaidAmount: 0,
      }),
    });
    const saleBody = await sale.json();
    const afterSaleState = loadWarehouseState(server.statePath);

    assert.equal(sale.status, 201);
    assert.equal(saleBody.stockKg, 118);
    assert.equal(afterSaleState.warehouse.currentStockKg, 118);
    assert.equal(afterSaleState.stock.find((item) => item.id === "cheese").quantity, 118);
    assert.equal(server.getStderr(), "");
  });

  test("keeps access-link permissions scoped to the granted permission", () => {
    const state = loadWarehouseState();
    const seller = createStaffAccount(state, {
      username: "scoped-seller",
      password: "secret1",
      fullName: "Scoped Seller",
      role: "seller",
      permissions: ["seller", "transfer"],
    });

    const sellerLink = createStaffAccessLink(state, seller.id, "seller");
    const transferLink = createStaffAccessLink(state, seller.id, "transfer");

    assert.equal(sellerLink.permission, "seller");
    assert.equal(transferLink.permission, "transfer");
    assert.notEqual(sellerLink.token, transferLink.token);
    assert.equal(transferLink.permission, "transfer");
  });

  test("rejects seller-only access links for transfer sales", async () => {
    let token = "";
    let customerId = 0;
    const server = await startServer({
      seedState(state) {
        seedWarehouseStock(state, 100);
        const customer = upsertCustomer(state, { fullName: "Naqd xodim mijozi" });
        customerId = customer.id;
        const account = createStaffAccount(state, {
          username: "seller-only",
          password: "secret1",
          fullName: "Seller Only",
          role: "seller",
          permissions: ["seller"],
        });
        const link = createStaffAccessLink(state, account.id, "seller");
        token = link.token;
      },
    });

    const pageResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller/sale/transfer?access=${token}`, {
      redirect: "manual",
    });
    assert.equal(pageResponse.status, 302);
    assert.equal(pageResponse.headers.get("location"), "/warehouse-register?error=link_revoked");
    const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/seller-sale`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "seller-transfer-denied-test",
        "X-Warehouse-Access": token,
      },
      body: JSON.stringify({
        userId: customerId,
        amountKg: 1,
        blockCount: 1,
        priceType: "transfer",
      }),
    });

    assert.equal(response.status, 401);
    assert.equal(server.getStderr(), "");
  });
  test("allows staff access links and sets the staff cookie", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "seller1",
          password: "secret1",
          fullName: "Seller One",
          role: "seller",
          permissions: ["seller", "customers"],
        });
        const link = createStaffAccessLink(state, account.id, "seller");
        token = link.token;
      },
    });

    assert.ok(token);

    const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller?access=${token}`, {
      redirect: "manual",
    });

    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie") || "", /warehouse-staff-link=/);
    assert.match(response.headers.get("content-type") || "", /text\/html/);
    assert.equal(server.getStderr(), "");
  });

  test("keeps staff device access for eight hours and blocks it after admin revokes the link", async () => {
    let token = "";
    let linkId = "";
    let staffId = 0;
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "persistent-device-seller",
          password: "secret1",
          fullName: "Persistent Device Seller",
          role: "seller",
          permissions: ["seller"],
        });
        staffId = account.id;
        const link = createStaffAccessLink(state, account.id, "seller");
        token = link.token;
        linkId = link.id;
      },
    });

    const firstOpen = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
    });
    const staffCookie = firstOpen.headers.get("set-cookie") || "";

    assert.equal(firstOpen.status, 200);
    assert.match(staffCookie, /warehouse-staff-link=/);
    assert.match(staffCookie, /Max-Age=28800/);

    const loginBody = new URLSearchParams({ username: "admin1", password: "adminpass1" });
    const login = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      body: loginBody,
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    const adminCookie = (login.headers.get("set-cookie") || "").split(";")[0];
    assert.equal(login.status, 302);

    const revoke = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/staff/${staffId}/access-links/${linkId}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    });
    assert.equal(revoke.status, 200);

    const staleCookieOpen = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller`, {
      redirect: "manual",
      headers: { Cookie: staffCookie.split(";")[0] },
    });

    assert.equal(staleCookieOpen.status, 302);
    assert.equal(staleCookieOpen.headers.get("location"), "/warehouse-register?error=link_revoked");
    assert.match(staleCookieOpen.headers.get("set-cookie") || "", /warehouse-staff-link=; Path=\/; Max-Age=0/);
    assert.equal(server.getStderr(), "");
  });

  test("scopes staff links to their assigned page and keeps the session token out of referers", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "seller-scope",
          password: "secret1",
          fullName: "Seller Scope",
          role: "seller",
          permissions: ["seller"],
        });
        token = createStaffAccessLink(state, account.id, "seller").token;
      },
    });

    const pageResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
      headers: { "X-Forwarded-Proto": "https" },
    });
    const setCookie = pageResponse.headers.get("set-cookie") || "";
    assert.equal(pageResponse.status, 200);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /Max-Age=28800/);
    assert.equal(pageResponse.headers.get("referrer-policy"), "no-referrer");
    assert.match(pageResponse.headers.get("cache-control") || "", /no-store/);

    const cookie = setCookie.split(";")[0];
    const forbiddenPage = await fetch(`http://127.0.0.1:${server.port}/warehouse/customers`, {
      redirect: "manual",
      headers: { Cookie: cookie },
    });
    assert.equal(forbiddenPage.status, 302);
    assert.match(forbiddenPage.headers.get("location") || "", /error=link_revoked/);

    const cookieAuthStatus = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/auth-status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(cookieAuthStatus.status, 200);
    assert.equal((await cookieAuthStatus.json()).username, "seller-scope");
    assert.equal(server.getStderr(), "");
  });

  test("cash-sale-only links cannot open the admin cash report", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "cash-sale-only",
          password: "secret1",
          fullName: "Cash Sale Only",
          role: "seller",
          permissions: ["write_cash_sale"],
        });
        token = createStaffAccessLink(state, account.id, "write_cash_sale").token;
      },
    });

    const salePage = await fetch(
      `http://127.0.0.1:${server.port}/warehouse/seller/sale/cash?access=${encodeURIComponent(token)}`,
      { redirect: "manual" },
    );
    assert.equal(salePage.status, 200);
    const cookie = (salePage.headers.get("set-cookie") || "").split(";")[0];
    assert.match(cookie, /^warehouse-staff-link=/);

    const saleCustomers = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/customers`, {
      headers: { "X-Warehouse-Access": token },
    });
    assert.equal(saleCustomers.status, 200);

    const reportPage = await fetch(`http://127.0.0.1:${server.port}/warehouse/admin/cash`, {
      redirect: "manual",
      headers: { Cookie: cookie },
    });
    assert.equal(reportPage.status, 302);
    assert.match(reportPage.headers.get("location") || "", /error=link_revoked/);

    const reportApi = await fetch(
      `http://127.0.0.1:${server.port}/warehouse/api/warehouse/approved?paymentType=cash`,
      { headers: { "X-Warehouse-Access": token } },
    );
    assert.equal(reportApi.status, 401);
    assert.equal(server.getStderr(), "");
  });

  test("admin-created seller and accountant links enforce PIN, page scope, and revocation", async () => {
    const server = await startServer();
    const base = `http://127.0.0.1:${server.port}`;
    const staffApi = "/warehouse/api/warehouse/staff";
    const loginForm = (fields) => fetch(base + "/warehouse-register", {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams(fields),
    });
    const admin = await loginForm({ username: "admin1", password: "adminpass1" });
    const adminCookie = (admin.headers.get("set-cookie") || "").split(";")[0];
    assert.equal(admin.status, 302);
    assert.match(adminCookie, /^warehouse-site=/);

    const adminRequest = (route, method, body) => fetch(base + route, {
      method,
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const staffCases = [
      { role: "seller", permission: "seller", page: "/warehouse/seller", denied: "/warehouse/admin/cash" },
      { role: "accountant", permission: "cash", page: "/warehouse/admin/cash", denied: "/warehouse/admin/transfer" },
    ];
    for (const { role, permission, page, denied } of staffCases) {
      const pin = "0586";
      const details = {
        fullName: `Release test ${role}`,
        username: `release-test-${role}`,
        password: "fixture-password",
        role,
        permissions: [permission],
      };
      const invalid = await adminRequest(staffApi, "POST", { ...details, pin: "bad-pin" });
      assert.equal(invalid.status, 400);
      const created = await adminRequest(staffApi, "POST", { ...details, pin });
      assert.equal(created.status, 201);
      const { staff } = await created.json();
      assert.equal(staff.username, details.username);
      assert.equal(staff.hasPin, true);

      const linksPath = `${staffApi}/${staff.id}/access-links`;
      const linked = await adminRequest(linksPath, "POST", { permission });
      assert.equal(linked.status, 201);
      const { link } = await linked.json();
      const entry = await fetch(`${base}${page}?access=${encodeURIComponent(link.token)}`, { redirect: "manual" });
      assert.equal(entry.status, 302);
      assert.equal(new URL(entry.headers.get("location"), base).searchParams.get("error"), "pin_required");

      const rejected = await loginForm({ access: link.token, pin: "8475", next: page });
      assert.equal(rejected.status, 302);
      assert.equal(new URL(rejected.headers.get("location"), base).searchParams.get("error"), "pin_invalid");
      assert.equal(rejected.headers.get("set-cookie"), null);

      const session = await loginForm({ access: link.token, pin, next: page });
      assert.equal(session.status, 302);
      assert.equal(session.headers.get("location"), page);
      const staffCookie = (session.headers.get("set-cookie") || "").split(";")[0];
      assert.match(staffCookie, /^warehouse-staff-link=/);
      const staffPage = (route) => fetch(base + route, {
        redirect: "manual",
        headers: { Cookie: staffCookie },
      });
      assert.equal((await staffPage(page)).status, 200);
      const forbidden = await staffPage(denied);
      assert.ok([302, 401, 403].includes(forbidden.status), `${role}: unexpected ${forbidden.status} for ${denied}`);

      const revoked = await adminRequest(`${linksPath}/${link.id}`, "DELETE");
      assert.equal(revoked.status, 200);
      const stale = await staffPage(page);
      assert.equal(stale.status, 302);
      assert.equal(new URL(stale.headers.get("location"), base).searchParams.get("error"), "link_revoked");
    }
  });

  test("blocks route access until a staff PIN is verified", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "pin-route-user",
          password: "secret1",
          fullName: "Pin Route User",
          role: "seller",
          permissions: ["seller"],
          pin: "1234",
        });
        const link = createStaffAccessLink(state, account.id, "seller");
        token = link.token;
      },
    });

    const pageResponse = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
    });

    assert.equal(pageResponse.status, 302);
    const redirectLocation = pageResponse.headers.get("location") || "";
    assert.match(redirectLocation, /^\/warehouse-register\?/);
    const redirectUrl = new URL(`http://127.0.0.1:${server.port}${redirectLocation}`);
    assert.equal(redirectUrl.searchParams.get("error"), "pin_required");
    assert.equal(redirectUrl.searchParams.get("access"), token);
    assert.equal(server.getStderr(), "");
  });

  test("requires and unlocks a PIN for staff access links", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "pin-user",
          password: "secret1",
          fullName: "Pin User",
          role: "seller",
          permissions: ["seller"],
          pin: "1234",
        });
        const link = createStaffAccessLink(state, account.id, "seller");
        token = link.token;
      },
    });

    assert.ok(token);

    const authStatus = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/auth-status?access=${encodeURIComponent(token)}`);
    const authJson = await authStatus.json();

    assert.equal(authStatus.status, 200);
    assert.equal(authJson.hasPin, true);
    assert.equal(authJson.isUnlocked, false);
    assert.equal(authJson.isWaitingForPin, true);

    const badPin = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/verify-pin?access=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "9999" }),
    });
    assert.equal(badPin.status, 401);

    const goodPin = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/verify-pin?access=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin: "1234" }),
    });
    const unlocked = await goodPin.json();

    assert.equal(goodPin.status, 200);
    assert.equal(unlocked.isUnlocked, true);
    assert.equal(unlocked.role, "seller");
    assert.equal(server.getStderr(), "");
  });

  test("opens seller link PIN form and redirects to seller after PIN login", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "pin-form-user",
          password: "secret1",
          fullName: "Pin Form User",
          role: "seller",
          permissions: ["seller"],
          pin: "1234",
        });
        token = createStaffAccessLink(state, account.id, "seller").token;
      },
    });

    const entry = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
    });
    const entryLocation = entry.headers.get("location") || "";
    const entryUrl = new URL(`http://127.0.0.1:${server.port}${entryLocation}`);
    const loginPage = await fetch(`http://127.0.0.1:${server.port}${entryLocation}`);
    const loginHtml = await loginPage.text();

    assert.equal(entry.status, 302);
    assert.equal(entryUrl.searchParams.get("error"), "pin_required");
    assert.match(loginHtml, /name="pin"/);
    assert.match(loginHtml, /name="access"/);

    const pinLogin = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        access: token,
        pin: "1234",
        next: "/warehouse/seller?access=" + encodeURIComponent(token),
      }),
    });

    assert.equal(pinLogin.status, 302);
    assert.equal(pinLogin.headers.get("location"), "/warehouse/seller");
    assert.match(pinLogin.headers.get("set-cookie") || "", /warehouse-staff-link=/);

    const sellerPage = await fetch(`http://127.0.0.1:${server.port}${pinLogin.headers.get("location")}`, {
      redirect: "manual",
      headers: { Cookie: (pinLogin.headers.get("set-cookie") || "").split(";")[0] },
    });
    assert.equal(sellerPage.status, 200);
    assert.equal(server.getStderr(), "");
  });

  test("admin PIN link can navigate to other admin pages", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "pin-admin",
          password: "secret1",
          fullName: "PIN Admin",
          role: "admin",
          permissions: ["admin_panel"],
          pin: "1234",
        });
        token = createStaffAccessLink(state, account.id, "admin_panel").token;
      },
    });

    const entry = await fetch(`http://127.0.0.1:${server.port}/warehouse/admin?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
    });
    const entryUrl = new URL(`http://127.0.0.1:${server.port}${entry.headers.get("location")}`);
    assert.equal(entry.status, 302);
    assert.equal(entryUrl.searchParams.get("error"), "pin_required");

    const pinLogin = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        access: token,
        pin: "1234",
        next: "/warehouse/admin?access=" + encodeURIComponent(token),
      }),
    });
    assert.equal(pinLogin.status, 302);
    assert.equal(pinLogin.headers.get("location"), "/warehouse/admin");

    const adminCashPage = await fetch(`http://127.0.0.1:${server.port}/warehouse/admin/cash`, {
      redirect: "manual",
      headers: { Cookie: (pinLogin.headers.get("set-cookie") || "").split(";")[0] },
    });
    assert.equal(adminCashPage.status, 200);
    assert.match(await adminCashPage.text(), /Naqd/);
    assert.equal(server.getStderr(), "");
  });

  test("keeps legacy unassigned customers visible to sellers", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        upsertCustomer(state, { fullName: "Legacy unassigned customer" });
        const account = createStaffAccount(state, {
          username: "legacy-seller",
          password: "secret1",
          fullName: "Legacy Seller",
          role: "seller",
          permissions: ["seller", "customers"],
        });
        token = createStaffAccessLink(state, account.id, "seller").token;
      },
    });

    const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/customers`, {
      headers: { "X-Warehouse-Access": token },
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.customers.some((customer) => customer.fullName === "Legacy unassigned customer"), true);
    assert.equal(server.getStderr(), "");
  });

  test("opens PIN-protected transfer sale links for sellers with transfer-sale permission", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const account = createStaffAccount(state, {
          username: "transfer-pin-seller",
          password: "secret1",
          fullName: "Transfer PIN Seller",
          role: "seller",
          permissions: ["seller", "write_transfer_sale"],
          pin: "1234",
        });
        token = createStaffAccessLink(state, account.id, "write_transfer_sale").token;
      },
    });

    const entry = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller/sale/transfer?access=${encodeURIComponent(token)}`, {
      redirect: "manual",
    });
    const entryLocation = entry.headers.get("location") || "";
    const entryUrl = new URL(`http://127.0.0.1:${server.port}${entryLocation}`);
    assert.equal(entry.status, 302);
    assert.equal(entryUrl.searchParams.get("error"), "pin_required");
    assert.equal(entryUrl.searchParams.get("access"), token);
    assert.equal(entryUrl.searchParams.get("next"), `/warehouse/seller/sale/transfer?access=${token}`);

    const pinLogin = await fetch(`http://127.0.0.1:${server.port}/warehouse-register`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        access: token,
        pin: "1234",
        next: `/warehouse/seller/sale/transfer?access=${token}`,
      }),
    });
    assert.equal(pinLogin.status, 302);
    assert.equal(pinLogin.headers.get("location"), "/warehouse/seller/sale/transfer");

    const transferPage = await fetch(`http://127.0.0.1:${server.port}${pinLogin.headers.get("location")}`, {
      redirect: "manual",
      headers: { Cookie: (pinLogin.headers.get("set-cookie") || "").split(";")[0] },
    });
    assert.equal(transferPage.status, 200);
    assert.match(await transferPage.text(), /Перечисление/);
    assert.equal(server.getStderr(), "");
  });

  test("accepts write_transfer_sale as transfer-sale access for legacy seller permissions", async () => {
    let token = "";
    let customerId = 0;
    const server = await startServer({
      seedState(state) {
        seedWarehouseStock(state, 100);
        customerId = upsertCustomer(state, { fullName: "Write transfer customer" }).id;
        const account = createStaffAccount(state, {
          username: "write-transfer-seller",
          password: "secret1",
          fullName: "Write Transfer Seller",
          role: "seller",
          permissions: ["seller", "write_transfer_sale"],
        });
        token = createStaffAccessLink(state, account.id, "write_transfer_sale").token;
      },
    });

    const page = await fetch(`http://127.0.0.1:${server.port}/warehouse/seller/sale/transfer?access=${token}`);
    assert.equal(page.status, 200);
    const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/seller-sale`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "write-transfer-sale-test",
        "X-Warehouse-Access": token,
      },
      body: JSON.stringify({ userId: customerId, amountKg: 1, priceType: "transfer", transferPaidAmount: 0 }),
    });
    assert.equal(response.status, 201);
    assert.equal(server.getStderr(), "");
  });

  test("returns customers with paymentCategories for frontend filtering", async () => {
    let token = "";
    const server = await startServer({
      seedState(state) {
        const cashCustomer = upsertCustomer(state, {
          fullName: "Cash Only Customer",
          paymentCategories: ["cash"],
        });
        const transferCustomer = upsertCustomer(state, {
          fullName: "Transfer Only Customer",
          paymentCategories: ["transfer"],
        });
        const dualCustomer = upsertCustomer(state, {
          fullName: "Dual Payment Customer",
          paymentCategories: ["cash", "transfer"],
        });
        const account = createStaffAccount(state, {
          username: "payment-seller",
          password: "secret1",
          fullName: "Payment Filter Seller",
          role: "seller",
          permissions: ["seller"],
        });
        token = createStaffAccessLink(state, account.id, "seller").token;
      },
    });

    const response = await fetch(`http://127.0.0.1:${server.port}/warehouse/api/warehouse/customers`, {
      headers: { "X-Warehouse-Access": token },
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(Array.isArray(body.customers), true);

    const cashCustomer = body.customers.find((c) => c.fullName === "Cash Only Customer");
    const transferCustomer = body.customers.find((c) => c.fullName === "Transfer Only Customer");
    const dualCustomer = body.customers.find((c) => c.fullName === "Dual Payment Customer");

    assert.ok(cashCustomer, "Cash only customer should be in list");
    assert.deepEqual(cashCustomer.paymentCategories, ["cash"], "Cash customer should have cash category");

    assert.ok(transferCustomer, "Transfer only customer should be in list");
    assert.deepEqual(transferCustomer.paymentCategories, ["transfer"], "Transfer customer should have transfer category");

    assert.ok(dualCustomer, "Dual payment customer should be in list");
    assert.deepEqual(dualCustomer.paymentCategories, ["cash", "transfer"], "Dual customer should have both categories");

    assert.equal(server.getStderr(), "");
  });
});
