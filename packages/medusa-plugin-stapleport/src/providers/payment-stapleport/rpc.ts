// SPDX-License-Identifier: MIT
import {
    getAddress,
    Interface,
    id,
    isHexString,
    MaxUint256,
    toBeHex,
    toQuantity,
    ZeroAddress,
    ZeroHash
} from "ethers";

const markets = {
    "sp-testnet": {
        rpc: "https://rpc-test.stapleport.com",
        hub: "0xC8E7104416d30Bd58782D373EC59B4D4066fc8f1",
        token: ZeroAddress,
        symbol: "USDSP",
        chainId: 78756
    },
    bsc: {
        rpc: "https://bsc-dataseed.bnbchain.org",
        hub: "0x16C171e909C29d86267150f004bdD26a6b0d2743",
        token: "0x55d398326f99059fF775485246999027B3197955",
        symbol: "USDT",
        chainId: 56
    }
};

const contract = new Interface([
    "function getwalletadd(address, bytes32) view returns (address)",
    "function gettokensreceiveds(address, (address, bytes32[])[]) view returns (((bytes32,address,address,uint256,uint256,uint256)[],uint256)[])",
    "function decimals() view returns (uint8)",
    "function Stapleport_version() view returns (uint256)"
]);

type Call = { method: string; params: unknown[] };
type BlockRef = { block: string; hash: string };

function rpcClient(endpoint: string) {
    const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
    if (
        !url ||
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.hash
    )
        throw new Error("Expected an HTTPS RPC endpoint");

    const signal = AbortSignal.timeout(12000);
    return async (calls: Call[]): Promise<unknown[]> => {
        const requests = calls.map((call, id) => ({
            jsonrpc: "2.0",
            id,
            ...call
        }));
        let replies: unknown;
        try {
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(requests),
                redirect: "error",
                signal
            });
            if (!response.ok) throw new Error();
            replies = await response.json();
        } catch {
            throw new Error("Stapleport RPC request failed");
        }
        if (!Array.isArray(replies) || replies.length !== calls.length)
            throw new Error("Incomplete RPC batch");
        const results = new Map<number, unknown>();
        for (const reply of replies) {
            if (
                reply?.jsonrpc !== "2.0" ||
                !Number.isInteger(reply.id) ||
                !requests[reply.id] ||
                results.has(reply.id) ||
                "error" in reply ||
                reply.result == null
            )
                throw new Error("Invalid RPC reply");
            results.set(reply.id, reply.result);
        }
        return requests.map(({ id }) => results.get(id));
    };
}

function header(tag: string): Call {
    return { method: "eth_getBlockByNumber", params: [tag, false] };
}

function quantity(value: unknown): value is string {
    return (
        typeof value === "string" && /^0x[1-9a-f][0-9a-f]{0,11}$/.test(value)
    );
}

function validRef(block: string, hash: string) {
    return quantity(block) && isHexString(hash, 32) && hash !== ZeroHash;
}

function parseHeader(value: unknown) {
    const { number, hash, timestamp } = value as Record<string, string>;
    if (!validRef(number, hash) || !quantity(timestamp))
        throw new Error("Invalid RPC header");
    return { block: number, hash, time: Number(timestamp) * 1000 };
}

function hasCode(value: unknown) {
    return isHexString(value, true) && /[1-9a-f]/i.test(value);
}

function cumulative(
    value: unknown,
    path: string,
    token: string,
    address: string
) {
    const method = "gettokensreceiveds";
    if (!isHexString(value, 12 * 32))
        throw new Error("Expected a single account receipt");
    const [groups] = contract.decodeFunctionResult(method, value);
    const [[accounts]] = groups;
    const [, , , balance, swept, total] = accounts[0];
    const account = [path, token, address, balance, swept, total];
    const expected = [[[[account], total]]];
    if (
        total !== balance + swept ||
        total === MaxUint256 ||
        contract.encodeFunctionResult(method, expected) !== value.toLowerCase()
    )
        throw new Error("Inconsistent cumulative payment");
    return String(total);
}

export async function snapshot(
    options: {
        network: keyof typeof markets;
        treasury: string;
        rpcUrl?: string;
    },
    channel: string,
    saved?: BlockRef,
    observe?: (received: string) => void
) {
    if (
        !Object.hasOwn(markets, options.network) ||
        !isHexString(options.treasury, 20)
    )
        throw new Error("Invalid network or treasury");
    const { rpc, chainId, hub, token, symbol } = markets[options.network];
    const treasury = getAddress(options.treasury);
    const reserved = [hub, token, ZeroAddress];
    if (reserved.includes(treasury))
        throw new Error("Reserved treasury address");
    if (saved !== undefined && !validRef(saved.block, saved.hash))
        throw new Error("Invalid baseline");

    const path = id(channel);
    const batch = rpcClient(options.rpcUrl ?? rpc);
    const [chain, current, baseline] = await batch([
        { method: "eth_chainId", params: [] },
        header("finalized"),
        ...(saved ? [header(saved.block)] : [])
    ]);
    if (chain !== toQuantity(chainId)) throw new Error("Unexpected chain");
    const { block, hash, time } = parseHeader(current);
    const age = Date.now() - time;
    if (age < -15000 || (options.network === "bsc" && age > 90000))
        throw new Error("Finalized block outside the allowed time range");
    if (saved) {
        const prior = parseHeader(baseline);
        if (
            prior.block !== saved.block ||
            prior.hash !== saved.hash ||
            prior.time > time ||
            Number(block) < Number(prior.block) ||
            (block === prior.block &&
                (hash !== prior.hash || time !== prior.time))
        )
            throw new Error("Payment baseline is no longer canonical");
    }

    function read(to: string, name: string, ...args: unknown[]): Call {
        const data = contract.encodeFunctionData(name, args);
        return { method: "eth_call", params: [{ to, data }, block] };
    }
    function code(target: string): Call {
        return { method: "eth_getCode", params: [target, block] };
    }

    const [wallet, payment, bytecode, version, precision, assetCode] =
        await batch([
            read(hub, "getwalletadd", treasury, path),
            read(hub, "gettokensreceiveds", treasury, [[token, [path]]]),
            code(hub),
            read(hub, "Stapleport_version"),
            ...(token === ZeroAddress
                ? []
                : [read(token, "decimals"), code(token)])
        ]);
    if (!hasCode(bytecode) || version !== toBeHex(1, 32))
        throw new Error("Unexpected Stapleport deployment");
    if (
        token !== ZeroAddress &&
        (!hasCode(assetCode) || precision !== toBeHex(18, 32))
    )
        throw new Error("Unexpected payment token");
    if (!isHexString(wallet, 32) || !wallet.startsWith(`0x${"0".repeat(24)}`))
        throw new Error("Invalid wallet response");
    const address = getAddress(`0x${wallet.slice(-40).toLowerCase()}`);
    if (address === treasury || reserved.includes(address))
        throw new Error("Reserved payment address");
    const received = cumulative(payment, path, token, address);
    observe?.(received);

    const [confirmation] = await batch([header(block)]);
    const verified = parseHeader(confirmation);
    if (
        verified.hash !== hash ||
        verified.block !== block ||
        verified.time !== time
    )
        throw new Error("Finalized block changed while reading payment");
    return {
        address,
        path,
        block,
        hash,
        received,
        time,
        token,
        chainId,
        hub,
        treasury,
        symbol
    };
}
