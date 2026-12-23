const assert = require("node:assert/strict");
const { test } = require("node:test");
const { BigNumber } = require("@medusajs/framework/utils");
const StapleportPayment =
    require("medusa-plugin-stapleport/providers/payment-stapleport").default
        .services[0];
const options = {
    treasury: "0x1111111111111111111111111111111111111111",
    sessionSecret: "s".repeat(32),
    network: "bsc",
};
const input = {
    currency_code: "usd",
    amount: "1.15",
    data: { session_id: "payses_a", paid: true },
};
const context = { idempotency_key: "payses_a" };
function fixture(network = "bsc") {
    const provider = new StapleportPayment({}, { ...options, network });
    const check = { status: "pending", paid: false, received: "0" };
    const { localInvoices } = require("../.medusa/server/src/providers/payment-stapleport/invoice");
    const invoices = localInvoices({ ...options, network }, async () => ({
        treasury: options.treasury,
        address: "0x2222222222222222222222222222222222222222",
        received: "0",
    }));
    provider.client = () => ({
        createOrder: invoices.createOrder,
        checkOrder: async () => ({ ...check }),
    });
    return { provider, check };
}
test("install without a separate SDK or external release archive", () => {
    const manifest = require("medusa-plugin-stapleport/package.json");
    assert.match(manifest.dependencies.ethers, /^6\./);
    assert.equal(manifest.dependencies["@stapleport/collect"], undefined);
});
test("reject missing network", () => {
    assert.throws(
        () => new StapleportPayment({}, { ...options, network: undefined }),
    );
});
test("USD inputs including Medusa decimal objects preserve their exact price", async () => {
    const { provider } = fixture();
    for (const amount of [
        1.15,
        "1.1500",
        new BigNumber("1.15"),
        { value: "1.15" },
    ]) {
        const result = await provider.initiatePayment({ ...input, amount });
        assert.equal(result.status, "pending");
        assert.equal(result.data.invoice.amount, "1.15");
        assert.equal(result.data.paid, undefined);
        assert.ok(!JSON.stringify(result).includes(options.sessionSecret));
    }
});
test("reject invalid prices and missing session", async () => {
    const { provider } = fixture();
    for (const amount of [0, -1, "1.145", "1USD", NaN, Infinity, null])
        await assert.rejects(provider.initiatePayment({ ...input, amount }));
    await assert.rejects(
        provider.initiatePayment({ ...input, currency_code: "eur" }),
    );
    await assert.rejects(provider.initiatePayment({ ...input, data: {} }));
});
test("retry uses same channel, another session cannot reuse it", async () => {
    const { provider } = fixture();
    const { data } = await provider.initiatePayment(input);
    const other = { session_id: "payses_b" };
    assert.deepEqual((await provider.initiatePayment({ ...input, data })).data, data);
    assert.notEqual(
        (await provider.initiatePayment({ ...input, data: other })).data.invoice
            .channel,
        data.invoice.channel,
    );
    await assert.rejects(
        provider.authorizePayment({
            data,
            context: { idempotency_key: other.session_id },
        }),
    );
    await assert.rejects(
        provider.authorizePayment({
            data: { ...data, ...other },
            context: { idempotency_key: other.session_id },
        }),
    );
    await assert.rejects(provider.updatePayment({ ...input, data, amount: 2 }));
    assert.deepEqual(
        (await provider.updatePayment({ ...input, data })).data,
        data,
    );
});
for (const [status, paid, expected] of [
    ["pending", false, "pending"],
    ["review", false, "requires_more"],
    ["expired", false, "canceled"],
    ["paid", false, "requires_more"],
    ["paid", true, "captured"],
]) {
    test("verify on authorization: " + status + " / " + paid, async () => {
        const { provider, check } = fixture();
        const { data } = await provider.initiatePayment(input);
        Object.assign(check, { status, paid });
        if (paid) check.received = data.invoice.due;
        assert.equal(
            (
                await provider.authorizePayment({
                    data: { ...data, check: { paid: true } },
                    context,
                })
            ).status,
            expected,
        );
        assert.equal(
            (await provider.getPaymentStatus({ data })).status,
            expected,
        );
    });
}
test("testnet receipts never complete a cart", async () => {
    const { provider, check } = fixture("sp-testnet");
    const { data } = await provider.initiatePayment(input);
    Object.assign(check, { status: "paid", paid: true, received: data.invoice.due });
    assert.equal(
        (await provider.authorizePayment({ data, context })).status,
        "requires_more",
    );
});
test("a paid flag cannot authorize an inexact receipt", async () => {
    const { provider, check } = fixture();
    const { data } = await provider.initiatePayment(input);
    Object.assign(check, { status: "paid", paid: true, received: "1" });
    const result = await provider.authorizePayment({ data, context });
    assert.equal(result.status, "requires_more");
    assert.equal(result.data.payable, false);
});
test("a saved partial check from an earlier version survives a zero reading", async () => {
    const { provider } = fixture();
    const { data } = await provider.initiatePayment(input);
    delete data.payable;
    data.check = { status: "pending", paid: false, received: "1" };
    const result = await provider.initiatePayment({ ...input, data });
    assert.equal(result.status, "requires_more");
    assert.equal(result.data.invoice.address, "");
    assert.equal(result.data.payable, false);
});
test("partial receipts block cancellation, no synthetic refunds or webhook capture", async () => {
    const { provider, check } = fixture();
    const { data } = await provider.initiatePayment(input);
    await provider.cancelPayment({ data });
    check.received = "1";
    await assert.rejects(provider.cancelPayment({ data }));
    await assert.rejects(provider.refundPayment({ data }));
    await assert.rejects(provider.capturePayment({ data }));
    assert.equal(
        (await provider.getWebhookActionAndData()).action,
        "not_supported",
    );
});
