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
    provider.client = async () => ({
        createOrder: async (request) => ({
            ...request,
            id: "ord_123",
            baseline: "0",
            network,
        }),
        checkOrder: async () => ({ ...check }),
    });
    return { provider, check };
}
test("load the installed SDK or reject checkout if absent", async () => {
    const p = new StapleportPayment({}, options);
    try {
        await import("@stapleport/collect");
    } catch (error) {
        assert.equal(error.code, "ERR_MODULE_NOT_FOUND");
        assert.match(error.message, /Cannot find package '@stapleport\/collect'/);
        await assert.rejects(p.initiatePayment(input), /Install SDK 0\.1\.0/);
        return;
    }
    const client = await p.client();
    assert.equal(typeof client.createOrder, "function");
    assert.equal(typeof client.checkOrder, "function");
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
    assert.deepEqual((await provider.initiatePayment(input)).data, data);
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
    Object.assign(check, { status: "paid", paid: true });
    assert.equal(
        (await provider.authorizePayment({ data, context })).status,
        "requires_more",
    );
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
