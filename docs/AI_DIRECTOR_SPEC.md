# AKBEL AI Director — Technical Specification

**Status:** Phase 0 / foundation  
**Branch:** feature/akbel-ai-director  
**Production impact:** none. This branch is isolated; no production deployment or existing CRM edits are authorized.

## 1. Product objective
Build an AI Director for AKBEL that reads verified operational data, explains business performance, identifies risks and opportunities, prepares operational actions, and executes only actions allowed by explicit policy. The owner uses Telegram for command/approval and a web dashboard for reports, audit and settings. Existing warehouse/CRM functions remain the system of record.

### Success criteria
- Daily sales, gross margin, receivables, cash flow and stock reports reconcile to approved source transactions.
- Every AI tool call has an actor, purpose, input/output summary, timestamp and result.
- Mutations are idempotent and auditable.
- High-impact actions cannot run without a valid, unexpired owner approval.
- AI cannot invent missing figures: unknown source values are shown as unknown, not silently estimated.
- No production data is copied to model training or external analytics.

## 2. Scope and agent roles
One orchestrator (AI Director) delegates to bounded domain agents. Domain agents are logical roles, not independent privileged processes.

1. **Sales & customer agent** — customer segmentation, dormant-client detection, order drafts, follow-up message drafts.
2. **Finance agent** — approved sales, payments, receivables, cash-flow and margin analysis; reconciliation warnings. No bank transfer or cash disbursement capability.
3. **Warehouse agent** — stock position, stock movement anomalies, reorder forecasts and expiry/quality alerts where source data exists.
4. **Procurement agent** — supplier settlement calendar, purchase planning and supplier comparison; purchase/payment proposals only.
5. **Logistics agent** — delivery planning and route proposals; no dispatch or driver reassignment without approval.
6. **Marketing agent** — Uzbek Cyrillic, Uzbek Latin and Russian customer campaigns; draft-first, consent-aware.
7. **Executive analyst** — daily/weekly reports, target tracking, scenario analysis and recommendations.

## 3. User surfaces

### Telegram
- Owner-only private chat for executive commands and approval callbacks.
- Staff/customer bot experiences remain separate; never expose owner financial reports to customer chats.
- Commands: /today, /sales, /debt, /stock, /risks, /approvals, /help.
- Natural-language questions are routed to read-only tools first.
- Approval messages show exact action, target, amount/quantity, reason, expiry and a one-time approval token.

### Web
- Dashboard: KPIs, trends, alerts and recommended actions.
- Approval inbox: inspect, approve, reject, expire and audit.
- Agent activity: tool calls, errors, model usage and cost.
- Settings: role access, action policy, business thresholds, notification schedule and retention.
- Reports: daily close, customer cohort, receivables ageing, stock forecast, supplier obligations.

### Existing CRM / warehouse
- Existing warehouse application is the operational system of record.
- Integrate through a narrow server-side adapter around existing domain functions and authenticated APIs.
- Do not edit or replace the separate CRM website or existing customer/warehouse screens in this phase.
- Do not read or write the unrelated getdressai.com learning-app repository.
- No direct SQL writes to existing operational tables/state. Use existing business functions so invariants, approvals and notifications remain intact.

## 4. Proposed architecture

~~~text
Telegram Owner Bot ─┐
                    ├─> Auth / Role Gate ─> AI Director Orchestrator
Web Dashboard ──────┘                         │
                                              ├─ Intent + policy engine
                                              ├─ Context builder (minimise PII)
                                              ├─ Domain agents
                                              ├─ Read-only warehouse adapter
                                              ├─ Approval queue ──> Owner confirmation
                                              └─ Audit + usage telemetry
                                                     │
                                   OpenAI API (server-side, budget-limited)
                                                     │
                       PostgreSQL: isolated akbel_ai schema
~~~

Recommended deployment: add a separate service process/container beside the current Node.js warehouse app. The first integration uses the existing app's trusted internal adapter or signed private API. It must not expose a public unauthenticated endpoint. Keep the existing app and its deployment unchanged until staging tests and owner acceptance.

## 5. Data-source contract
Initial source of truth is the existing warehouse state and its approved domain functions:
- customers and customer Telegram linkage;
- approved sales, payments, returns and transaction statuses;
- pricing by cash/transfer;
- stock and warehouse receipts;
- orders, staff, seller cash handoffs and delivery/location data if present.

The current app includes a PostgreSQL-backed state store, existing API route handler, Telegram bot and AI forecaster. The agent must not treat pending/unapproved transactions as realised sales or profit. Before reporting profit, confirm that cost price, delivery/operating expenses and period allocation are available. Otherwise label the result gross contribution or incomplete estimate.

### Known business inputs (must be confirmed against live data before production use)
Historical planning figures included 1,400 kg/day sales and 3,000 UZS/kg net contribution, but these are not assumed to be current. Historical pricing/cost records changed over time. The agent must use current approved settings/transactions, with effective dates and provenance.

## 6. Data model — isolated akbel_ai schema
Migration creates only AI-specific tables:
- conversations: Telegram/web session metadata, user and locale.
- messages: user/assistant messages, provider/model and redacted payload metadata.
- tool_runs: each read/action tool execution, status, duration and result digest.
- approval_requests: action JSON, risk class, requester, expiry, decision and idempotency key.
- insights: recommendations with evidence references, confidence and lifecycle.
- alerts: operational/financial alert, severity, dedupe key and acknowledgement.
- daily_reports: immutable generated report snapshots with source watermark.
- settings: model, budgets, thresholds and policy version; secrets stay in environment/secret manager.
- usage_events: token/cost counters and rate-limit accounting.

All money values are integer UZS (or explicit currency code + minor units); weights are decimal kg. Store timestamps in UTC; display in Asia/Tashkent. Never use floating point for money.

## 7. Action policy

### Automatic (allowlisted)
- Read dashboards and approved records.
- Calculate metrics and produce forecasts with assumptions.
- Draft messages, orders, purchase requests and route plans.
- Create internal insights and non-destructive alerts.
- Send owner-only reports and approval notifications.

### Approval required
- Send customer-facing campaigns/messages (unless a separately approved opt-in campaign rule is introduced).
- Create, edit or cancel an order.
- Change price, discounts, credit limit or customer terms.
- Approve pending sales/payments/returns or change stock.
- Assign drivers, confirm dispatch, alter supplier orders.
- Export customer data or change integrations/policy.

### Never delegated to AI
- Transfer money, initiate bank payments, withdraw cash or change bank credentials.
- Delete customer/financial history, bypass accounting controls or change owner/admin access.
- Execute arbitrary SQL, shell commands, arbitrary URLs or code.
- Approve its own proposed action.

Approvals are bound to a canonical payload hash, actor, expiry and one-time idempotency key. Any payload change invalidates the approval.

## 8. API / tool contracts
Internal tool registry (server-side only):
- get_daily_summary({date})
- get_sales_summary({from,to,status:"approved"})
- get_customer_summary({customerId})
- get_receivables_aging({asOf})
- get_stock_snapshot()
- get_supplier_obligations({asOf})
- get_order_status({orderId})
- draft_customer_message({customerId,language,purpose})
- create_approval_request({actionType,payload,reason,evidenceRefs})
- execute_approved_action({approvalId,approvalToken})

All input is schema-validated, scoped to the caller and bounded by row/time limits. The model may select only registered tools; it never receives raw credentials or arbitrary network/SQL access.

## 9. Security and privacy
- Owner allowlist by immutable Telegram user ID plus web account MFA.
- Role-based access: owner, finance, sales manager, warehouse operator, auditor.
- Server-side secrets only; rotate Telegram/OpenAI/API credentials.
- HMAC-signed internal requests, TLS, strict origin/CSRF protection and rate limits.
- PostgreSQL least-privilege role; AI schema separated from operational schema.
- PII minimisation: use customer IDs and aggregates unless a message draft needs a name/contact.
- Prompt-injection defence: customer messages, uploaded files and CRM notes are untrusted data, never policy.
- Tool allowlist, JSON schema validation, output sanitisation, no arbitrary browsing/SQL/shell.
- Append-only audit for approvals and execution; tamper-evident hashes.
- Retention configurable; redact/delete chat content while retaining legally required financial audit records.
- Backups, restore drills, secret scanning and dependency scanning before release.

## 10. Observability and guardrails
- Track model/provider, prompt version, tokens, cost, latency, tool errors and approval outcomes.
- Daily budget ceiling and per-user rate limit; fail closed if exceeded.
- Report source watermark, transaction count and reconciliation status.
- Alerts for stale data, negative/implausible stock, duplicate transactions, unusual debt changes and low confidence.
- Confidence labels: verified, calculated, forecast, incomplete.
- No automatic customer outreach until consent and campaign rules are configured.

## 11. Delivery plan
**Phase 0 — safety foundation (current branch):** specification, isolated migration, action policy and unit tests.  
**Phase 1 — read-only MVP:** source adapter, owner authentication, Telegram /today and /risks, web dashboard, daily report.  
**Phase 2 — approval workflow:** durable approvals, signed one-time tokens, approve/reject and audit.  
**Phase 3 — controlled execution:** draft orders/messages, execute approved actions via existing domain functions.  
**Phase 4 — domain intelligence:** customer retention, receivables ageing, stock forecasting, supplier planning and delivery optimisation.  
**Phase 5 — production hardening:** load/security tests, backup/restore, monitoring, staged rollout and owner sign-off.

## 12. Acceptance tests
- Unauthenticated user cannot access any owner command, web report or approval.
- Customer/staff chat cannot query another customer's balance or owner KPIs.
- Pending transactions never appear as approved revenue.
- Missing cost/expense fields never produce a false net-profit claim.
- Expired, replayed, altered or self-approved action is rejected.
- Duplicate webhook/update does not duplicate a business transaction.
- Every execution has an audit record and references the source transaction.
- Existing warehouse tests and smoke tests remain green.
- No production deployment, database rebuild or existing UI change occurs without separate approval.
