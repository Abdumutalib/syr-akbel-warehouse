import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const topNavSource = fs.readFileSync(
  new URL("../public/warehouse-top-nav.js", import.meta.url),
  "utf8",
);

async function renderTopNav(profile, pathname) {
  const renderedNavs = [];

  function createElement(tagName) {
    return {
      tagName,
      children: [],
      classList: {
        add() {},
      },
      appendChild(child) {
        this.children.push(child);
      },
      addEventListener() {},
      setAttribute() {},
      remove() {},
    };
  }

  const shell = {
    querySelector() {
      return {};
    },
    insertBefore(nav) {
      renderedNavs.push(nav);
    },
    prepend(nav) {
      renderedNavs.push(nav);
    },
  };
  const document = {
    readyState: "complete",
    head: { appendChild() {} },
    createElement,
    getElementById() {
      return null;
    },
    querySelector(selector) {
      return selector === ".shell" ? shell : null;
    },
  };
  const window = {
    location: { pathname, href: pathname },
    localStorage: { getItem: () => null },
    sessionStorage: { getItem: () => null },
    getWarehouseOperatorProfile: () => profile,
    addEventListener() {},
    removeEventListener() {},
    fetch: async () => ({
      ok: true,
      json: async () => ({ customers: [] }),
    }),
  };

  vm.runInNewContext(topNavSource, { document, window, fetch: window.fetch, btoa: () => "" });
  await new Promise((resolve) => setImmediate(resolve));

  const nav = renderedNavs.at(-1);
  const list = nav.children[0].children[0];
  return list.children.map((link) => ({ href: link.href, label: link.textContent }));
}

test("seller sees only permitted cash and cashless sale links on sale pages", async () => {
  const links = await renderTopNav({
    role: "seller",
    permissions: ["seller", "customers", "orders", "cash", "transfer", "write_cash_sale", "write_transfer_sale"],
  }, "/warehouse/seller/sale/cash");

  assert.deepEqual(links.map((link) => link.href), [
    "/warehouse/seller",
    "/warehouse/seller/sale/cash",
    "/warehouse/seller/sale/transfer",
  ]);
});

test("role home is available from every permitted secondary page", async () => {
  const roles = [
    {
      profile: { role: "admin", permissions: [] },
      home: "/warehouse/admin",
      pages: ["dashboard", "ledger", "admin/cash", "admin/transfer", "seller", "seller/sale/cash", "seller/sale/transfer", "customers", "customers/42", "orders"],
    },
    {
      profile: { role: "seller", permissions: ["seller", "customers", "orders", "write_cash_sale", "write_transfer_sale"] },
      home: "/warehouse/seller",
      pages: ["seller/sale/cash", "seller/sale/transfer", "customers", "customers/42", "orders"],
    },
    {
      profile: { role: "accountant", permissions: ["transfer", "customers", "orders"] },
      home: "/warehouse/admin/transfer",
      pages: ["customers", "customers/42", "orders"],
    },
    {
      profile: { role: "accountant", permissions: ["cash", "transfer", "customers", "orders"] },
      home: "/warehouse/admin/cash",
      pages: ["admin/transfer", "customers", "customers/42", "orders"],
    },
  ];

  for (const { profile, home, pages } of roles) {
    for (const page of pages) {
      const links = await renderTopNav(profile, "/warehouse/" + page);
      assert.deepEqual(links[0], { href: home, label: "Bosh sahifa" }, profile.role + " / " + page);
      if (profile.role !== "admin") assert.ok(!links.some(({ href }) => href === "/warehouse/admin"));
    }
  }
});

test("a single-page link does not expose a home outside its scope", async () => {
  const links = await renderTopNav({ role: "seller", permissions: ["write_transfer_sale"] }, "/warehouse/seller/sale/transfer");
  assert.deepEqual(links.map(({ href }) => href), ["/warehouse/seller/sale/transfer"]);
});

test("admin sees all navigation links on sale pages", async () => {
  const links = await renderTopNav({ role: "admin", permissions: [] }, "/warehouse/seller/sale/transfer");

  assert.equal(links.length, 9);
  assert.ok(links.some((link) => link.href === "/warehouse/admin"));
  assert.ok(links.some((link) => link.href === "/warehouse/seller/sale/cash"));
  assert.ok(links.some((link) => link.href === "/warehouse/seller/sale/transfer"));
});

test('navigation starts closed and exposes only the seller account permissions', async () => {
  assert.deepEqual(await renderTopNav(null, '/warehouse/seller'), []);
  const links = await renderTopNav({ role: 'seller', permissions: ['seller', 'write_cash_sale'] }, '/warehouse/seller');
  assert.deepEqual(links.map(link => link.href), ['/warehouse/seller', '/warehouse/seller/sale/cash']);
});
