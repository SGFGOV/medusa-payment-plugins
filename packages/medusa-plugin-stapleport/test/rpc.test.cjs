const assert = require("node:assert/strict");
const { test } = require("node:test");
const { AbiCoder, ZeroAddress, id, parseUnits, toQuantity } = require("ethers");
const Provider =
    require("medusa-plugin-stapleport/providers/payment-stapleport").default
        .services[0];

const rpcUrl = "https://rpc.example.test/private";
const treasury = "0x1111111111111111111111111111111111111111";
const address = "0x2222222222222222222222222222222222222222";
const input = {
    currency_code: "usd",
    amount: "1.15",
    data: { session_id: "payses_rpc" },
};
const context = { idempotency_key: input.data.session_id };
const due = parseUnits(input.amount, 18);
const coder = AbiCoder.defaultAbiCoder();
const encode = (type, value) => coder.encode([type], [value]);

function fixture(t, network = "bsc") {
    const bsc = network === "bsc";
    const token = bsc
        ? "0x55d398326f99059fF775485246999027B3197955"
        : ZeroAddress;
    const hub = bsc
        ? "0x16C171e909C29d86267150f004bdD26a6b0d2743"
        : "0xC8E7104416d30Bd58782D373EC59B4D4066fc8f1";
    const state = {
        chainId: bsc ? 56 : 78756,
        block: 42,
        baselineHash: id("42"),
        balance: 0n,
        swept: 0n,
    };

    const timestamps = new Map();
    function rpc({ method, params }) {
        if (method === "eth_chainId") return toQuantity(state.chainId);
        if (method === "eth_getBlockByNumber") {
            const n =
                params[0] === "finalized" ? state.block : Number(params[0]);
            assert.ok([42, state.block].includes(n));
            if (!timestamps.has(n))
                timestamps.set(n, toQuantity(Math.floor(Date.now() / 1000)));
            return {
                number: toQuantity(n),
                hash: n === 42 ? state.baselineHash : id(String(n)),
                timestamp: timestamps.get(n),
            };
        }
        assert.equal(params[1], toQuantity(state.block));
        if (method === "eth_getCode") return "0x6001";
        assert.equal(method, "eth_call");
        const { to, data } = params[0];
        if (bsc && to.toLowerCase() === token.toLowerCase()) {
            assert.equal(data, "0x313ce567");
            return encode("uint8", 18);
        }
        assert.equal(to.toLowerCase(), hub.toLowerCase());
        if (data === "0xe51a9fea") return encode("uint256", 1);
        const args = "0x" + data.slice(10);
        if (data.startsWith("0xe79bd9dd")) {
            const [owner, path] = coder.decode(["address", "bytes32"], args);
            assert.equal(owner, treasury);
            state.path ??= path;
            assert.equal(path, state.path);
            return encode("address", address);
        }
        assert.equal(data.slice(0, 10), "0x25b9516b");
        const types = ["address", "(address,bytes32[])[]"];
        const [, rows] = coder.decode(types, args);
        state.path ??= rows[0][1][0];
        assert.equal(
            args,
            coder.encode(types, [treasury, [[token, [state.path]]]])
        );
        const total = state.balance + state.swept;
        const row = [
            state.path,
            token,
            address,
            state.balance,
            state.swept,
            total,
        ];
        return encode(
            "((bytes32,address,address,uint256,uint256,uint256)[],uint256)[]",
            [[[row], total]]
        );
    }

    const errors = [];
    t.after(() => assert.deepEqual(errors, []));
    t.mock.method(globalThis, "fetch", async (url, init) => {
        try {
            assert.equal(String(url), rpcUrl);
            assert.equal(init.method, "POST");
            assert.equal(init.redirect, "error");
            const body = JSON.parse(init.body);
            if (state.failConfirmation && body.length === 1)
                return new Response(null, { status: 503 });
            const reply = (call) => ({
                id: call.id,
                jsonrpc: "2.0",
                result: rpc(call),
            });
            return Response.json(
                Array.isArray(body) ? body.map(reply).reverse() : reply(body)
            );
        } catch (error) {
            errors.push(error);
            throw error;
        }
    });
    const provider = new Provider(
        {},
        {
            treasury,
            network,
            rpcUrl,
            sessionSecret: "s".repeat(32),
        }
    );
    return { provider, state };
}

async function initiate(t, network) {
    const { provider, state } = fixture(t, network);
    const result = await provider.initiatePayment(input);
    assert.equal(result.status, "pending");
    const data = JSON.parse(JSON.stringify(result.data));
    const { invoice } = data;
    assert.equal(data.payable, true);
    assert.equal(invoice.address, address);
    assert.equal(id(invoice.channel), state.path);
    assert.equal(invoice.amount, input.amount);
    assert.equal(BigInt(invoice.baseline), 0n);
    assert.equal(Number(invoice.block), state.block);
    assert.equal(invoice.hash, state.baselineHash);
    assert.ok(invoice.expiresAt);
    state.block++;
    return { provider, state, data };
}

test("BSC verifies the exact receipt before and after collection", async (t) => {
    const { provider, state, data } = await initiate(t);
    assert.equal((await provider.getPaymentStatus({ data })).status, "pending");
    state.balance = due;
    state.block++;
    const paid = await provider.authorizePayment({ data, context });
    assert.equal(paid.status, "captured");
    state.balance = 0n;
    state.swept = due;
    state.block++;
    const checked = await provider.getPaymentStatus({ data: paid.data });
    assert.equal(checked.status, "captured");
    assert.equal(BigInt(checked.data.check.received), due);
    await assert.rejects(provider.cancelPayment({ data }));
});

for (const [network, receipt, expected] of [
    ["bsc", due - 1n, "requires_more"],
    ["bsc", due + 1n, "requires_more"],
    ["sp-testnet", due, "requires_more"],
]) {
    test(network + " receipt of " + receipt + " cannot capture", async (t) => {
        const { provider, state, data } = await initiate(t, network);
        state.balance = receipt;
        const result = await provider.authorizePayment({ data, context });
        assert.equal(result.status, expected);
        assert.equal(result.data.payable, false);
        assert.equal(result.data.invoice.address, "");
        assert.equal(BigInt(result.data.check.received), receipt);
        await assert.rejects(provider.cancelPayment({ data }));
    });
}

test("partial receipts survive retries, updates and a zero reading", async (t) => {
    const { provider, state, data } = await initiate(t);
    state.balance = 1n;
    const retry = await provider.initiatePayment({ ...input, data });
    assert.equal(retry.status, "requires_more");
    assert.equal(retry.data.check.status, "confirming");
    assert.equal(retry.data.payable, false);
    assert.equal(retry.data.invoice.address, "");
    assert.equal(retry.data.invoice.reconciliationAddress, address);
    const held = JSON.parse(JSON.stringify(retry.data));
    delete held.check;
    state.block++;
    state.balance = 0n;
    const updated = await provider.updatePayment({ ...input, data: held });
    assert.equal(updated.status, "requires_more");
    assert.equal(updated.data.payable, false);
    assert.equal(updated.data.invoice.address, "");
    assert.equal((await provider.retrievePayment(updated)).data.payable, false);
    await assert.rejects(provider.cancelPayment(updated));
    await assert.rejects(provider.deletePayment(updated));
    const changed = { ...held.invoice, address, hold: undefined };
    await assert.rejects(
        provider.getPaymentStatus({ data: { ...held, invoice: changed } })
    );
    state.block++;
    state.balance = due;
    const refresh = await provider.updatePayment({ ...input, data: updated.data });
    assert.equal(refresh.status, "requires_more");
    assert.equal(refresh.data.payable, false);
    const paid = await provider.authorizePayment({ data: refresh.data, context });
    assert.equal(paid.status, "captured");
    assert.equal(paid.data.payable, false);
});

test("a failed block confirmation after observing funds holds the session", async (t) => {
    const { provider, state, data } = await initiate(t);
    state.failConfirmation = true;
    await assert.rejects(provider.updatePayment({ ...input, data }));
    state.balance = due;
    const held = await provider.authorizePayment({ data, context });
    assert.equal(held.status, "requires_more");
    assert.equal(held.data.check.paid, false);
    state.failConfirmation = false;
    state.balance = 0n;
    state.block++;
    const retried = await provider.getPaymentStatus(held);
    assert.equal(retried.status, "requires_more");
    assert.equal(retried.data.payable, false);
    t.mock.method(Date, "now", () => data.invoice.expiresAt);
    state.block++;
    const expired = await provider.getPaymentStatus(retried);
    assert.equal(expired.status, "requires_more");
    assert.equal(expired.data.check.status, "review");
});

test("an empty payment can still be removed to change providers", async (t) => {
    const { provider, data } = await initiate(t);
    await provider.deletePayment({ data });
    await provider.deletePayment({});
});

test("reject an invoice changed after initiation", async (t) => {
    const { provider, state, data } = await initiate(t);
    state.balance = due;
    const changes = {
        address: treasury,
        channel: id("other").slice(2, 42),
        baseline: "1",
        amount: "1.14",
        block: toQuantity(43),
        hash: id("other"),
        expiresAt: Number(data.invoice.expiresAt) + 60000,
    };
    for (const [key, value] of Object.entries(changes)) {
        const invoice = { ...data.invoice, [key]: value };
        await assert.rejects(
            provider.authorizePayment({ data: { ...data, invoice }, context }),
            key
        );
    }
});

test("reject a different chain or replaced baseline block", async (t) => {
    const { provider, state, data } = await initiate(t);
    state.balance = due;
    state.chainId = 1;
    await assert.rejects(provider.authorizePayment({ data, context }));
    state.chainId = 56;
    state.baselineHash = id("replaced");
    await assert.rejects(provider.authorizePayment({ data, context }));
});

test("a funded channel cannot be reused for a new invoice", async (t) => {
    const { provider, state } = fixture(t);
    state.swept = due;
    await assert.rejects(provider.initiatePayment(input));
});

test("expired invoices cancel only when empty and never capture late funds", async (t) => {
    const { provider, state, data } = await initiate(t);
    const stored = JSON.parse(JSON.stringify(data));
    t.mock.method(Date, "now", () => stored.invoice.expiresAt);
    const expired = await provider.authorizePayment({ data: stored, context });
    assert.equal(expired.status, "canceled");
    assert.equal(expired.data.payable, false);
    assert.equal((await provider.getPaymentStatus(expired)).status, "canceled");
    await provider.deletePayment(expired);
    state.block++;
    state.balance = due;
    assert.equal((await provider.authorizePayment({ data: stored, context })).status, "requires_more");
    await assert.rejects(provider.cancelPayment({ data: stored }));
});
