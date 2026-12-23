import { createHmac, timingSafeEqual } from "node:crypto";
import { getAddress, parseEther } from "ethers";
import { snapshot } from "./rpc";

type Options = Parameters<typeof snapshot>[0] & { sessionSecret: string };
export type Invoice = Awaited<
    ReturnType<ReturnType<typeof localInvoices>["createOrder"]>
> & { reconciliationAddress?: string; hold?: "expired" | "observed" };

function signature(fields: object, secret: string) {
    return createHmac("sha256", secret)
        .update("medusa-stapleport-invoice-v1:")
        .update(
            JSON.stringify(
                Object.entries(fields).sort(([a], [b]) =>
                    a < b ? -1 : a > b ? 1 : 0
                )
            )
        )
        .digest("hex");
}

export function verifyInvoice(invoice: Invoice, options: Options) {
    const { signature: tag, ...fields } = invoice;
    if (
        typeof tag !== "string" ||
        !/^[a-f0-9]{64}$/.test(tag) ||
        !timingSafeEqual(
            Buffer.from(tag, "hex"),
            Buffer.from(signature(fields, options.sessionSecret), "hex")
        ) ||
        fields.treasury !== getAddress(options.treasury) ||
        fields.network !== options.network
    )
        throw new Error("Invalid invoice or changed merchant configuration");
}

export function holdInvoice(
    invoice: Invoice,
    options: Options,
    hold: "expired" | "observed"
): Invoice {
    if (invoice.hold === hold) return invoice;
    const { signature: _tag, ...terms } = invoice;
    const fields = {
        ...terms,
        hold,
        address: "",
        reconciliationAddress: invoice.reconciliationAddress ?? invoice.address
    };
    return { ...fields, signature: signature(fields, options.sessionSecret) };
}

export function localInvoices(options: Options, read = snapshot) {
    async function createOrder({
        channel,
        amount
    }: {
        channel: string;
        amount: string;
    }) {
        const { received, ...state } = await read(options, channel);
        if (received !== "0")
            throw new Error(
                "Reconcile existing funds before opening another session"
            );
        const createdAt = Date.now();
        const fields = {
            ...state,
            id: channel,
            channel,
            network: options.network,
            amount,
            due: parseEther(amount).toString(),
            baseline: received,
            createdAt,
            expiresAt: createdAt + 15 * 60_000
        };
        return {
            ...fields,
            signature: signature(fields, options.sessionSecret)
        };
    }

    async function checkOrder(invoice: Invoice) {
        let observed: string | undefined;
        let current: Awaited<ReturnType<typeof read>>;
        try {
            current = await read(options, invoice.channel, invoice, (value) => {
                if (BigInt(value) > BigInt(invoice.baseline)) observed = value;
            });
        } catch (error) {
            if (!observed) throw error;
            return { status: "confirming", paid: false, received: observed };
        }
        if (
            current.address !==
            (invoice.reconciliationAddress ?? invoice.address)
        )
            throw new Error("Payment destination changed");
        for (const key of [
            "path",
            "chainId",
            "token",
            "treasury",
            "hub",
            "symbol"
        ] as const)
            if (current[key] !== invoice[key])
                throw new Error("Payment destination changed");
        const { received, block, hash, time } = current;
        const delta = BigInt(received) - BigInt(invoice.baseline);
        const due = BigInt(invoice.due);
        const now = Date.now();
        let status = "review";
        if (Math.max(now, time) >= invoice.expiresAt) {
            if (delta === 0n) status = "expired";
        } else if (now >= invoice.createdAt && delta >= 0n && delta < due) {
            status = delta === 0n ? "pending" : "confirming";
        } else if (
            delta === due &&
            now >= invoice.createdAt &&
            time + 999 >= invoice.createdAt &&
            BigInt(block) > BigInt(invoice.block)
        ) {
            status = "paid";
        }
        return { status, paid: status === "paid", received, block, hash };
    }
    return { createOrder, checkOrder };
}
