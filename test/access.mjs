import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TOTP, Secret } from "otpauth";
import { start } from "../dist/main.js";
import { migrate, pool } from "../dist/platform/postgres.js";
import { open } from "../dist/platform/private-values.js";
import {
  delivery,
  queueMail,
} from "../dist/modules/identity/infrastructure/mail.js";
import { services } from "../dist/bootstrap/wiring.js";
const schema = "access_" + randomUUID().replaceAll("-", "");
let server, base;
before(async () => {
  pool.options.options = "-c search_path=" + schema;
  await pool.query("CREATE SCHEMA " + schema);
  await migrate();
  await migrate();
  server = await start(0);
  base = (await server.getUrl()) + "/v1/";
});
after(async () => {
  await server?.close();
  await pool.query("DROP SCHEMA " + schema + " CASCADE");
  await pool.end();
});
const password = "temporary-" + randomUUID();
const address = () => randomUUID() + "@example.org";
const profile = { name: "Boutique A", currency: "XOF", country: "CI" };
const payment = { kind: "payment", amount: 450, currency: "XOF" };
async function request(path, token, body, tenant, key = randomUUID()) {
  const res = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": key,
      ...(token ? { authorization: "Bearer " + token } : {}),
      ...(tenant ? { "Payrako-Merchant": tenant } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return res.ok ? data : { code: data.code, status: res.status };
}
const auth = (body) => request("auth", null, body);
const ws = (token) => request("workspace", token);
const change = (token, body) => request("organizations", token, body);
const security = (token, body) => request("security", token, body);
const create = async (token) => {
  const result = await change(token, {
    action: "create",
    name: "Payrako tests",
    profile,
  });
  assert.ok(result.merchant, result.code);
  return result;
};
async function codeFor(email, purpose = "register") {
  assert.deepEqual(await auth({ action: "request", email, purpose }), {
    ok: true,
  });
  const {
    rows: [row],
  } = await pool.query(
    "SELECT message FROM access_mail WHERE email=$1 AND purpose=$2",
    [email, purpose],
  );
  return open(row.message, "mail:" + email + ":" + purpose);
}
async function account(email = address()) {
  const code = await codeFor(email);
  const response = await auth({
    action: "register",
    email,
    code,
    password,
    name: "Marion",
  });
  assert.ok(response.token, response.code);
  const { me } = await ws(response.token);
  return { email, token: response.token, id: me.person };
}
async function edit(token, body) {
  const [org] = (await ws(token)).organizations;
  return change(token, { organization: org.id, version: org.version, ...body });
}
async function invite(owner, role, merchant = null) {
  const guest = await account();
  const r = await edit(owner, {
    action: "invite",
    email: guest.email,
    grant: { role, merchant },
    password,
  });
  assert.ok(r.organization, r.code);
  const [i] = (await ws(guest.token)).invitations;
  const input = {
    action: "respond",
    organization: i.organization,
    id: i.id,
    accept: true,
  };
  assert.equal((await change(owner, input)).code, "invitation_unavailable");
  const result = await Promise.all([
    change(guest.token, input),
    change(guest.token, input),
  ]);
  assert.equal(result.filter((x) => x.organization).length, 1);
  return guest;
}
test("only verified personal identities get a session, including under competing verification", async () => {
  const email = address(),
    code = await codeFor(email);
  const command = { action: "register", name: "Alex", password, email, code };
  assert.equal(
    (await auth({ ...command, code: "00000000" })).code,
    "invalid_code",
  );
  const replies = await Promise.all([auth(command), auth(command)]);
  assert.equal(replies.filter((r) => r.token).length, 1);
  assert.equal((await ws(process.env.API_KEY)).status, 401);
  assert.equal((await ws()).status, 401);
  const session = await ws(replies.find((r) => r.token).token);
  assert.deepEqual(session.organizations, []);
  assert.doesNotMatch(
    JSON.stringify(session),
    /digest|password_hash|pending_factor|usr_/,
  );
  assert.equal(
    (await auth({ action: "login", email, password: "wrong" })).code,
    "invalid_credentials",
  );
  assert.equal(
    (await auth({ action: "login", email: address(), password })).code,
    "invalid_credentials",
  );
});
test("second factor, rotation, single use backups, reset and logout invalidate prior sessions", async () => {
  const { token, email } = await account();
  const login = { action: "login", email, password };
  const other = await auth(login);
  const setup = await security(token, { action: "enroll", password });
  const code = new TOTP({ secret: Secret.fromBase32(setup.secret) }).generate();
  const enabled = await security(token, { action: "enable", code });
  assert.equal(enabled.recovery.length, 8);
  assert.equal((await ws(other.token)).status, 401);
  assert.equal((await auth(login)).code, "factor_required");
  assert.equal((await auth({ ...login, factor: code })).code, "invalid_factor");
  const backup = { ...login, factor: enabled.recovery[0] };
  const race = await Promise.all([auth(backup), auth(backup)]);
  assert.equal(race.filter((r) => r.token).length, 1);
  const reset = {
    action: "reset",
    email,
    code: await codeFor(email, "reset"),
    password: password + "changed",
  };
  assert.equal((await auth(reset)).code, "factor_required");
  assert.equal(
    (await auth({ ...reset, factor: enabled.recovery[1] })).ok,
    true,
  );
  assert.equal((await ws(enabled.token)).status, 401);
  assert.equal((await auth(login)).code, "invalid_credentials");
  const next = await auth({
    ...login,
    password: reset.password,
    factor: enabled.recovery[2],
  });
  assert.equal(
    (
      await security(next.token, {
        action: "password",
        password: reset.password,
        next: password,
      })
    ).code,
    "factor_required",
  );
  const regenerated = await security(next.token, {
    action: "renewCodes",
    password: reset.password,
    factor: enabled.recovery[3],
  });
  assert.equal(
    (
      await auth({
        ...login,
        password: reset.password,
        factor: enabled.recovery[4],
      })
    ).code,
    "invalid_factor",
  );
  const changed = await security(regenerated.token, {
    factor: regenerated.recovery[0],
    action: "password",
    password: reset.password,
    next: password,
  });
  assert.ok(changed.token);
  assert.equal((await ws(next.token)).status, 401);
  const disabled = await security(changed.token, {
    action: "disable",
    password,
    factor: regenerated.recovery[1],
  });
  assert.equal((await ws(disabled.token)).me.mfa, false);
  await security(disabled.token, { action: "logout" });
  assert.equal((await ws(disabled.token)).status, 401);
});
test("merchant scope, live demotion, removal, ownership and suspension", async () => {
  const { token } = await account(),
    { merchant } = await create(token);
  const second = await edit(token, {
    action: "merchant",
    profile: { ...profile, name: "Boutique B" },
  });
  assert.ok(second.merchant);
  const guest = await invite(token, "viewer", merchant);
  const g = await ws(guest.token);
  assert.equal(g.organizations[0].merchants.length, 1);
  assert.equal(g.organizations[0].members.length, 0);
  const access = (tenant, body) =>
    request("operations", guest.token, body, tenant);
  for (const other of ["demo", "second", second.merchant, undefined])
    assert.equal((await access(other)).status, 403);
  assert.deepEqual((await access(merchant)).items, []);
  assert.equal((await access(merchant, payment)).status, 403);
  assert.equal(
    (await edit(guest.token, { action: "rename", name: "Change" })).status,
    403,
  );
  assert.equal(
    (await edit(token, { action: "leave", password })).code,
    "ownership_required",
  );
  await edit(token, {
    action: "role",
    id: guest.id,
    grant: { role: "operator", merchant },
    password,
  });
  const op = await access(merchant, payment);
  assert.ok(op.id, op.code);
  assert.equal(
    (await request("operations/" + op.id, token, null, second.merchant)).status,
    404,
  );
  assert.equal(
    (
      await request(
        "accounts",
        guest.token,
        { provider: "atlas", enabled: false },
        merchant,
      )
    ).status,
    403,
  );
  const payout = await access(merchant, {
    kind: "payout",
    amount: 900,
    currency: "XOF",
    to: "sim_recipient",
  });
  assert.equal(payout.state, "approval");
  await edit(token, {
    action: "role",
    id: guest.id,
    grant: { role: "approver", merchant },
    password,
  });
  const approve = (t) =>
    request("operations/" + payout.id + "/approve", t, {}, merchant);
  assert.equal((await approve(guest.token)).status, 403);
  const approver = await invite(token, "approver", merchant);
  assert.equal((await approve(approver.token)).state, "queued");
  await edit(token, { action: "remove", id: guest.id, password });
  assert.equal((await access(merchant)).status, 403);
  await edit(token, { action: "pause", id: merchant, paused: true, password });
  assert.equal(
    (await request("operations", token, payment, merchant)).code,
    "tenant_suspended",
  );
  await edit(token, { action: "archive", archived: true, password });
  assert.equal((await request("accounts", token, null, merchant)).status, 403);
  await edit(token, { action: "archive", archived: false, password });
  assert.equal(
    (await request("accounts", token, null, merchant)).suspended,
    true,
  );
  const admin = await invite(token, "admin");
  await edit(token, { action: "transfer", id: admin.id, password });
  assert.equal((await ws(admin.token)).organizations[0].role, "owner");
  assert.equal((await ws(token)).organizations[0].role, "admin");
  assert.equal(
    (await edit(token, { action: "archive", archived: true, password })).status,
    403,
  );
});
test("version conflicts, tenant-bound rules and signed checkout links", async () => {
  const owner = await account(),
    { organization, merchant } = await create(owner.token);
  const rename = (name) =>
    change(owner.token, { action: "rename", organization, version: 1, name });
  const replies = await Promise.all([rename("Test A"), rename("Test B")]);
  assert.equal(replies.filter((r) => r.code === "stale_version").length, 1);
  assert.equal(
    (await edit(owner.token, { action: "merchant", profile })).code,
    "merchant_name_taken",
  );
  const op = await request(
    "operations",
    owner.token,
    { ...payment, scenario: "action" },
    merchant,
  );
  const detail = await request(
    "operations/" + op.id,
    owner.token,
    null,
    merchant,
  );
  assert.ok(detail.link);
  const result = await fetch(base.replace("/v1/", "/checkout/") + detail.link, {
    method: "POST",
  });
  assert.ok(result.ok);
  await services().execution.processNext();
  assert.equal(
    (await request("operations", owner.token, null, merchant)).items.length,
    1,
  );
});
test("throttles and expires session material without contaminating a different person", async () => {
  const { email, token } = await account();
  for (let i = 0; i < 5; i++)
    await auth({ action: "request", purpose: "reset", email });
  assert.equal(
    (await auth({ action: "request", purpose: "reset", email })).status,
    429,
  );
  const a = await account();
  assert.equal(
    (
      await security(a.token, {
        action: "revoke",
        session: (await ws(token)).me.session,
      })
    ).status,
    404,
  );
  await pool.query(
    "UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE person=$1",
    [a.id],
  );
  assert.equal((await ws(a.token)).status, 401);
  assert.ok((await ws(token)).me);
});

test("expired and revoked invites, scoped grants and concurrent admin commands fail closed", async () => {
  const owner = await account(),
    { merchant, organization } = await create(owner.token);
  const admin = await invite(owner.token, "admin");
  const guest = await account();
  const requestInvite = (role = "viewer", scope = merchant) =>
    edit(admin.token, {
      action: "invite",
      email: guest.email,
      grant: { role, merchant: scope },
      password,
    });
  assert.equal((await requestInvite("admin", null)).status, 403);
  const external = await create(guest.token);
  assert.equal(
    (await requestInvite("viewer", external.merchant)).code,
    "invalid_scope",
  );
  const response = async () => {
    await requestInvite();
    return (await ws(guest.token)).invitations[0];
  };
  const respond = (id) =>
    change(guest.token, { action: "respond", id, organization, accept: true });
  const original = await response();
  await pool.query(
    "UPDATE invitations SET expires_at=now()-interval '1 minute' WHERE id=$1",
    [original.id],
  );
  assert.equal((await respond(original.id)).code, "invitation_unavailable");
  const fresh = await response();
  await edit(admin.token, { action: "revokeInvite", id: fresh.id });
  assert.equal((await respond(fresh.id)).code, "invitation_unavailable");
  const last = await response();
  await edit(owner.token, { action: "remove", id: admin.id, password });
  assert.equal((await respond(last.id)).code, "invitation_unavailable");
  assert.equal((await ws(guest.token)).organizations.length, 1);
  assert.equal(
    (await request("metrics", admin.token, null, merchant)).status,
    403,
  );
  assert.equal(
    (await request("metrics", guest.token, null, merchant)).status,
    403,
  );
});

test("personal sessions stay isolated across organizations, countries and rotated challenges", async () => {
  const person = await account();
  const first = await create(person.token);
  const other = await change(person.token, {
    action: "create",
    name: "Autre équipe",
    profile: { ...profile, country: "gb", currency: "GBP" },
  });
  const state = await ws(person.token);
  assert.equal(state.organizations.length, 2);
  assert.equal(state.organizations[1].merchants[0].country, "GB");
  assert.equal(
    (
      await change(person.token, {
        action: "create",
        name: "Invalid profiles",
        profile: { ...profile, country: "ZZ" },
      })
    ).status,
    400,
  );
  const disabled = await request(
    "accounts",
    person.token,
    { provider: "atlas", enabled: false },
    other.merchant,
  );
  assert.ok(disabled.enabled);
  assert.ok(
    (
      await request("accounts", person.token, null, first.merchant)
    ).enabled.includes("atlas"),
  );
  assert.equal(
    (
      await request("accounts", person.token, null, other.merchant)
    ).enabled.includes("atlas"),
    false,
  );
  const email = address(),
    code = await codeFor(email);
  await pool.query(
    "UPDATE challenges SET expires_at=now()-interval '1 minute' WHERE email=$1",
    [email],
  );
  assert.equal(
    (await auth({ action: "register", email, name: "Marc", password, code }))
      .code,
    "invalid_code",
  );
  const another = await auth({
    action: "login",
    password,
    email: person.email,
  });
  await security(person.token, { action: "revokeOthers" });
  assert.equal((await ws(another.token)).status, 401);
  assert.equal((await ws(person.token)).sessions.length, 1);
});

test("local challenges never enter SMTP delivery and failed deliveries are retried", async () => {
  const local = address(),
    recipient = address();
  const previous = process.env.SMTP_HOST;
  try {
    delete process.env.SMTP_HOST;
    await codeFor(local);
    process.env.SMTP_HOST = "smtp.invalid";
    const expected = randomUUID();
    await queueMail(pool, recipient, "reset", expected, 15);
    const messages = [];
    const deliver = delivery(async (message) => {
      messages.push(message);
      if (messages.length === 1) throw Error("mail service offline");
    });
    await assert.rejects(deliver(), /mail service offline/);
    assert.equal(await deliver(), false);
    await pool.query("UPDATE access_mail SET due=now() WHERE email=$1", [
      recipient,
    ]);
    assert.equal(await deliver(), true);
    assert.equal(await deliver(), false);
    assert.ok(
      messages.every((m) => m.to === recipient && m.text.includes(expected)),
    );
    for (const message of messages) {
      assert.match(message.text, /réinitialiser votre mot de passe/);
      assert.match(message.text, /reset your password/);
      assert.equal(message.text.split(expected).length, 2);
      assert.ok(!message.subject.includes(expected));
    }
    await queueMail(pool, recipient, "register", expected, 15);
    assert.equal(await deliver(), true);
    const verification = messages.at(-1);
    assert.match(verification.text, /confirmer votre adresse/);
    assert.match(verification.text, /verify your email/);
    assert.equal(verification.text.split(expected).length, 2);
    await queueMail(
      pool,
      recipient,
      "invite:" + randomUUID(),
      "invitation",
      7 * 1440,
    );
    assert.equal(await deliver(), true);
    const invitation = messages.at(-1);
    assert.match(invitation.text, /7 jours/);
    assert.match(invitation.text, /7 days/);
    assert.ok(!invitation.text.includes(expected));
    const { rowCount } = await pool.query(
      "SELECT 1 FROM access_mail WHERE email=$1 AND due='infinity'::timestamptz",
      [local],
    );
    assert.equal(rowCount, 1);
  } finally {
    if (previous === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previous;
  }
});

const issue = {
  action: "issue",
  name: "Order server",
  days: 30,
  scopes: ["read"],
};
async function integration() {
  const { token } = await account();
  const { merchant } = await create(token);
  const admin = (body, who = token, tenant = merchant) =>
    request(
      "credentials",
      who,
      body ? { password, ...body } : undefined,
      tenant,
    );
  return { token, merchant, admin };
}
test("merchant keys never authorize console access, unrelated merchants or financial permissions by default", async () => {
  const { token, merchant, admin } = await integration();
  const outsider = await integration();
  const guest = await invite(token, "operator", merchant);
  assert.equal((await admin(undefined, guest.token)).status, 403);
  assert.equal((await admin(issue, outsider.token)).status, 403);
  assert.equal(
    (await admin({ ...issue, password: "wrong" })).code,
    "invalid_credentials",
  );
  assert.equal(
    (await admin({ ...issue, scopes: ["read", "approve"] })).status,
    400,
  );
  assert.equal((await admin({ ...issue, days: 366 })).status, 400);
  const { secret, id } = await admin(issue);
  assert.ok(secret && id);
  const authorize = (url, body, tenant) => request(url, secret, body, tenant);
  assert.ok((await authorize("accounts")).enabled.includes("atlas"));
  assert.equal(
    (await authorize("accounts", undefined, outsider.merchant)).status,
    403,
  );
  assert.equal((await authorize("credentials")).status, 403);
  assert.equal((await authorize("workspace")).status, 403);
  assert.equal(
    (await authorize("accounts", { provider: "atlas", enabled: false })).status,
    403,
  );
  assert.equal((await authorize("operations", payment)).status, 403);
  const action = await request(
    "operations",
    token,
    { ...payment, scenario: "action" },
    merchant,
  );
  assert.ok(action.id);
  assert.equal((await authorize("operations/" + action.id)).link, undefined);
  assert.equal(
    (
      await request(
        "operations/" + action.id,
        outsider.token,
        null,
        outsider.merchant,
      )
    ).status,
    404,
  );
  const inventory = await admin();
  assert.equal(inventory.keys.length, 1);
  assert.ok(inventory.keys[0].lastUsedAt);
  assert.equal(inventory.events[0].action, "issue");
  assert.ok(!JSON.stringify(inventory).includes(secret));
  assert.ok(!("digest" in inventory.keys[0]));
  const stored = (
    await pool.query("SELECT * FROM merchant_keys WHERE id=$1", [id])
  ).rows[0];
  assert.ok(!JSON.stringify(stored).includes(secret));
  assert.equal(stored.digest.length, 64);
  assert.equal(
    (await outsider.admin({ action: "revoke", id, version: 1 })).status,
    404,
  );
  assert.equal(
    (
      await admin({
        action: "edit",
        id,
        version: 1,
        name: "Acquiring",
        scopes: ["read", "payments"],
      })
    ).ok,
    true,
  );
  assert.ok((await authorize("operations/" + action.id)).link);
  const key = randomUUID();
  const run = () => request("operations", secret, payment, undefined, key);
  const created = await run();
  assert.ok(created.id, created.code);
  assert.equal((await run()).id, created.id);
  assert.equal(
    (
      await pool.query("SELECT initiator_key FROM operations WHERE id=$1", [
        created.id,
      ])
    ).rows[0].initiator_key,
    id,
  );
  assert.equal(
    (
      await authorize("operations", {
        kind: "refund",
        amount: 2,
        currency: "XOF",
        parent: created.id,
      })
    ).status,
    403,
  );
  for (const path of [
    "operations/" + created.id + "/approve",
    "operations/" + created.id + "/cases",
    "schedules",
    "events/" + randomUUID() + "/replay",
    "rules",
  ])
    assert.equal((await authorize(path, {})).status, 403, path);
  assert.equal(
    (await admin({ action: "revoke", id, version: 1 })).code,
    "stale_version",
  );
  assert.equal((await admin({ action: "revoke", id, version: 2 })).ok, true);
  assert.equal((await run()).status, 401);
});
test("concurrent rotation issues exactly one successor, keeps the specified overlap and never extends revoked grants", async () => {
  const { admin, merchant, token } = await integration();
  const { secret, id } = await admin({
    ...issue,
    scopes: ["read", "payments"],
  });
  const rotate = { action: "rotate", id, version: 1, days: 60, overlap: 15 };
  const race = await Promise.all([admin(rotate), admin(rotate)]);
  assert.equal(race.filter((a) => a.code === "stale_version").length, 1);
  const next = race.find((a) => a.secret);
  assert.ok(next);
  const access = (key) => request("accounts", key);
  assert.ok((await access(secret)).enabled);
  assert.ok((await access(next.secret)).enabled);
  const listing = await admin();
  assert.equal(listing.keys.length, 2);
  assert.equal(listing.keys.find((k) => k.id === id).state, "retiring");
  assert.equal((await admin({ ...rotate, version: 2 })).code, "inactive_key");
  assert.equal((await admin({ action: "revoke", id, version: 2 })).ok, true);
  assert.equal((await access(secret)).status, 401);
  const replacement = await admin({ ...rotate, id: next.id, overlap: 0 });
  assert.ok(replacement.secret);
  assert.equal((await access(next.secret)).status, 401);
  assert.ok((await access(replacement.secret)).enabled);
  await edit(token, { action: "pause", id: merchant, paused: true, password });
  assert.equal((await access(replacement.secret)).status, 403);
  assert.equal((await admin(issue)).status, 403);
  assert.ok(
    (await admin({ action: "revoke", id: replacement.id, version: 1 })).ok,
  );
  await edit(token, { action: "pause", id: merchant, paused: false, password });
  const expiring = await admin(issue);
  await pool.query(
    "UPDATE merchant_keys SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=$1",
    [expiring.id],
  );
  assert.equal((await access(expiring.secret)).status, 401);
});
test("managing credentials requires a fresh factor on protected accounts", async () => {
  const { admin, token } = await integration();
  const setup = await security(token, { action: "enroll", password });
  const code = new TOTP({ secret: Secret.fromBase32(setup.secret) }).generate();
  const enabled = await security(token, { action: "enable", code });
  assert.equal((await admin(issue, enabled.token)).code, "factor_required");
  const protectedIssue = { ...issue, factor: enabled.recovery[0] };
  assert.ok((await admin(protectedIssue, enabled.token)).secret);
  assert.equal(
    (await admin(protectedIssue, enabled.token)).code,
    "invalid_factor",
  );
});

import { randomBytes } from "node:crypto";
import {
  hostedForMerchant,
  resolveCredential,
} from "../dist/bootstrap/credentials.js";
import { keyring } from "../dist/modules/credentials/infrastructure/envelope.js";
import { rewrap } from "../dist/bootstrap/rewrap.js";

const stripe = () => ({ apiKey: "sk_test_" + randomBytes(20).toString("hex") });
const store = (values, version = 0, provider = "stripe") => ({
  action: "store",
  values,
  version,
  provider,
});
test("provider material is merchant-scoped, write-only and destroyed on removal", async () => {
  const { merchant, admin } = await integration();
  const foreign = await integration();
  const values = stripe();
  const invalid = await admin(
    store({ apiKey: values.apiKey.replace("_test_", "_live_") }),
  );
  assert.equal(invalid.status, 400);
  assert.equal(
    (await admin(store({ ...values, extra: "unknown" }))).status,
    400,
  );
  assert.ok((await admin(store(values))).ok);
  const verify = { action: "check", provider: "stripe", version: 1 };
  assert.ok((await admin(verify)).ok);
  const snapshot = await admin();
  assert.ok(snapshot.credentials[0].checkedAt);
  assert.equal(snapshot.credentials[0].version, 1);
  const row = async () =>
    (
      await pool.query(
        "SELECT * FROM provider_secrets WHERE tenant=$1 AND provider='stripe'",
        [merchant],
      )
    ).rows[0];
  const before = await row();
  assert.ok(before.ciphertext && before.wrapped_key);
  assert.ok(
    !JSON.stringify([before, snapshot, invalid]).includes(values.apiKey),
  );
  assert.ok(!JSON.stringify(snapshot).includes(before.ciphertext));
  assert.equal(await resolveCredential(foreign.merchant, "stripe"), undefined);
  assert.equal((await foreign.admin(verify)).code, "stale_version");
  assert.equal(
    typeof (await hostedForMerchant(merchant, "stripe")).checkout,
    "function",
  );
  assert.ok((await admin()).credentials[0].usedAt);
  const fresh = stripe();
  assert.ok((await admin(store(fresh, 1))).ok);
  assert.equal((await admin(store(values, 1))).code, "stale_version");
  assert.equal(
    (await resolveCredential(merchant, "stripe")).apiKey === fresh.apiKey,
    true,
  );
  assert.notEqual(before.wrapped_key, (await row()).wrapped_key);
  assert.equal((await admin(verify)).code, "stale_version");
  assert.ok((await admin({ ...verify, version: 2, action: "forget" })).ok);
  const destroyed = await row();
  assert.equal(destroyed.ciphertext, null);
  assert.equal(destroyed.wrapped_key, null);
  assert.equal(destroyed.key_id, null);
  await assert.rejects(
    resolveCredential(merchant, "stripe"),
    /credential_revoked/,
  );
  assert.equal((await admin(store(values))).status, 409);
  assert.ok((await admin(store(fresh, 3))).ok);
  const adyen = {
    apiKey: randomBytes(32).toString("base64url"),
    merchantAccount: "ExampleShop",
  };
  assert.ok((await admin(store(adyen, 0, "adyen"))).ok);
  assert.equal(
    typeof (await hostedForMerchant(merchant, "adyen")).refund,
    "function",
  );
  assert.ok(!JSON.stringify(await admin()).includes(adyen.merchantAccount));
});
test("sealing fails closed for unavailable keys, other contexts or corrupted records", () => {
  const a = "a:" + randomBytes(32).toString("hex");
  const b = "b:" + randomBytes(32).toString("hex");
  const ring = keyring(a),
    ctx = { tenant: randomUUID(), provider: "stripe", version: 3 },
    value = stripe();
  const sealed = ring.seal(ctx, value);
  for (const altered of [
    { tenant: randomUUID() },
    { version: 4 },
    { provider: "adyen" },
  ])
    assert.throws(
      () => ring.open({ ...ctx, ...altered }, sealed),
      /vault_unavailable/,
    );
  assert.throws(() => keyring("").seal(ctx, value), /vault_unavailable/);
  assert.throws(() => keyring(b).open(ctx, sealed), /vault_unavailable/);
  assert.throws(
    () => ring.open(ctx, { ...sealed, ciphertext: sealed.ciphertext.slice(1) }),
    /vault_unavailable/,
  );
  assert.throws(() => keyring(a + "," + a), /invalid_vault_configuration/);
  assert.throws(
    () => keyring("a:" + process.env.SIGNING_KEY),
    /invalid_vault_configuration/,
  );
  const replacement = {
    ...sealed,
    ...keyring(b + "," + a).rewrap(ctx, sealed),
  };
  assert.equal(keyring(b).open(ctx, replacement).apiKey === value.apiKey, true);
});
test("wrapping key rotation preserves provider version, can resume and records a system event", async () => {
  const { merchant, admin } = await integration();
  assert.ok((await admin(store(stripe()))).ok);
  const prior = process.env.PAYRAKO_VAULT_KEYS;
  const next = "next:" + randomBytes(32).toString("hex");
  const read = async () =>
    (
      await pool.query(
        "SELECT * FROM provider_secrets WHERE tenant=$1 AND provider='stripe'",
        [merchant],
      )
    ).rows[0];
  const original = await read();
  await assert.rejects(rewrap(keyring(next)), /vault_unavailable/);
  const ring = keyring(next + "," + prior);
  assert.ok(await rewrap(ring));
  assert.equal(await rewrap(ring), 0);
  const rotated = await read();
  assert.equal(rotated.key_id, "next");
  assert.equal(rotated.version, original.version);
  assert.equal(rotated.ciphertext === original.ciphertext, true);
  assert.equal(rotated.wrapped_key === original.wrapped_key, false);
  assert.equal((await admin()).events[0].action, "rewrap");
  assert.ok(await rewrap(keyring(prior + "," + next)));
  assert.ok(
    (await admin({ action: "check", provider: "stripe", version: 1 })).ok,
  );
});

test("machine permissions remain separate from account administration, approvals and organization access", async () => {
  const { token, admin, merchant } = await integration();
  const { secret } = await admin({
    ...issue,
    scopes: ["read", "transfers", "routing"],
  });
  const payout = await request("operations", secret, {
    kind: "payout",
    currency: "XOF",
    amount: 500,
    to: "sim_payee",
  });
  assert.equal(payout.state, "approval");
  assert.equal(
    (await request("operations/" + payout.id + "/approve", secret, {})).status,
    403,
  );
  assert.equal(
    (await request("accounts", secret, { provider: "atlas", enabled: false }))
      .status,
    403,
  );
  const own = await request("rules", secret);
  assert.ok(
    (
      await request("rules", secret, {
        expected: own.version,
        policy: own.policy,
      })
    ).version,
  );
  await edit(token, { action: "archive", archived: true, password });
  assert.equal((await request("rules", secret)).code, "tenant_suspended");
  await edit(token, { action: "archive", archived: false, password });
  assert.ok((await request("accounts", secret)).enabled);
  const { id } = await request("operations", token, payment, merchant);
  assert.ok(id);
  const foreign = await integration();
  const other = await foreign.admin(issue);
  assert.equal((await request("operations/" + id, other.secret)).status, 404);
});
test("unreadable PSP material never triggers a send or records a PSP decline", async () => {
  const { gateway } =
    await import("../dist/modules/connectors/infrastructure/gateway.js");
  const { loadRegistry } = await import("../dist/psp/index.js");
  const catalog = loadRegistry("jeko");
  const tenant = randomUUID();
  let calls = 0;
  const processor = gateway(catalog, async (merchant, provider) => {
    assert.equal(merchant, tenant);
    assert.equal(provider, "jeko");
    calls++;
    throw Error("vault offline");
  });
  const result = await processor.send({
    id: randomUUID(),
    operation: randomUUID(),
    tenant,
    provider: "jeko",
    currency: "XOF",
    amount: 500,
    request: {
      kind: "payment",
      currency: "XOF",
      amount: 500,
      capture: "auto",
      boundTo: "jeko",
      direct: { paymentMethod: "mtn", payerPhone: "+2250700000000" },
    },
  });
  assert.equal(calls, 1);
  assert.equal(result.status, "not_sent");
});

test("environment is local to the merchant and session, versioned, authorized and independent of API grants", async () => {
  const owner = await account();
  const { merchant } = await create(owner.token);
  const { merchant: second } = await edit(owner.token, {
    action: "merchant",
    profile: { ...profile, name: "Boutique B" },
  });
  const guest = await invite(owner.token, "viewer", merchant);
  const token2 = (await auth({ action: "login", email: owner.email, password }))
    .token;
  const who = (await ws(owner.token)).me;
  const visitor = (await ws(guest.token)).me;
  const state = async (token, id) =>
    (await ws(token)).organizations
      .flatMap((o) => o.merchants)
      .find((m) => m.id === id).selection;
  const apply = async (
    token,
    person,
    session,
    id,
    version = 0,
    environment = "production",
  ) =>
    fetch(base + "environment", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        "Payrako-Person": person,
      },
      body: JSON.stringify({ merchant: id, session, version, environment }),
    });
  const select = (id, version, environment) =>
    apply(owner.token, owner.id, who.session, id, version, environment);
  const read = (environment, version) =>
    fetch(base + "accounts", {
      headers: {
        Authorization: "Bearer " + owner.token,
        "Payrako-Merchant": merchant,
        "Payrako-Person": owner.id,
        "Payrako-Environment": environment,
        "Payrako-Revision": String(version),
        "Payrako-Session": who.session,
      },
    });
  const previous = process.env.PAYRAKO_CONSOLE_PRODUCTION;
  try {
    process.env.PAYRAKO_CONSOLE_PRODUCTION = "";
    assert.equal((await select(merchant)).status, 403);
    process.env.PAYRAKO_CONSOLE_PRODUCTION = merchant;
    assert.deepEqual(await state(owner.token, merchant), {
      environment: "sandbox",
      version: 0,
      production: "available",
    });
    assert.equal((await read("sandbox", 0)).status, 200);
    assert.equal((await select(second)).status, 403);
    assert.equal(
      (await apply(guest.token, guest.id, visitor.session, merchant)).status,
      403,
    );
    assert.equal(
      (await apply(token2, owner.id, who.session, merchant)).status,
      401,
    );
    assert.equal(
      (await apply(owner.token, guest.id, who.session, merchant)).status,
      401,
    );
    const pair = await Promise.all([select(merchant), select(merchant)]);
    assert.deepEqual(pair.map((x) => x.status).sort(), [200, 409]);
    assert.equal((await select(merchant, 1)).status, 200);
    assert.deepEqual(await state(owner.token, merchant), {
      environment: "production",
      version: 1,
      production: "available",
    });
    assert.equal((await state(token2, merchant)).environment, "sandbox");
    assert.equal((await state(owner.token, second)).environment, "sandbox");
    assert.equal((await read("sandbox", 0)).status, 409);
    assert.equal((await read("production", 1)).status, 409);
    assert.equal(
      (await request("accounts", owner.token, null, merchant)).status,
      409,
    );
    assert.equal((await select(merchant, 1, "sandbox")).status, 200);
    assert.equal((await read("sandbox", 0)).status, 409);
    assert.equal((await read("sandbox", 2)).status, 200);
    const events = await pool.query(
      "SELECT action FROM access_history WHERE person=$1 AND subject=$2 AND action LIKE 'environment.%' ORDER BY id",
      [owner.id, merchant],
    );
    assert.deepEqual(
      events.rows.map((x) => x.action),
      ["environment.production", "environment.sandbox"],
    );
    for (const table of ["live_api_keys", "live_collections", "operations"])
      assert.equal(
        (
          await pool.query("SELECT 1 FROM " + table + " WHERE tenant=$1", [
            merchant,
          ])
        ).rowCount,
        0,
      );
    await security(owner.token, { action: "logout" });
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM console_environments WHERE session_id=$1",
          [who.session],
        )
      ).rowCount,
      0,
    );
  } finally {
    if (previous === undefined) delete process.env.PAYRAKO_CONSOLE_PRODUCTION;
    else process.env.PAYRAKO_CONSOLE_PRODUCTION = previous;
  }
});
