import { createHmac } from "node:crypto";
import type {
    AuthorizePaymentInput,
    CancelPaymentInput,
    GetPaymentStatusInput,
    InitiatePaymentInput,
    UpdatePaymentInput
} from "@medusajs/framework/types";
import {
    AbstractPaymentProvider,
    PaymentActions,
    PaymentSessionStatus as Status
} from "@medusajs/framework/utils";

type Invoice = Awaited<
    ReturnType<StapleportPayment["initiatePayment"]>
>["data"]["invoice"];
type Options = {
    treasury: string;
    sessionSecret: string;
    network: "bsc" | "sp-testnet";
    rpcUrl?: string;
};

function price({ currency_code, amount }: InitiatePaymentInput) {
    if (currency_code.toLowerCase() !== "usd")
        throw new Error("Only USD carts are supported");
    const raw =
        typeof amount === "object" && amount && "value" in amount
            ? amount.value
            : amount;
    const text = String(raw);
    if (!/^(0|[1-9]\d{0,12})(\.\d{1,2}0*)?$/.test(text) || Number(text) <= 0)
        throw new Error("Expected positive USD amount in whole cents");
    const [units, cents = ""] = text.split(".");
    return `${units}.${cents.padEnd(2, "0").slice(0, 2)}`;
}

export class StapleportPayment extends AbstractPaymentProvider<Options> {
    static identifier = "stapleport";
    constructor(
        container: Record<string, unknown>,
        private readonly options: Options
    ) {
        super(container, options);
        if (
            !options.treasury ||
            !["bsc", "sp-testnet"].includes(options.network) ||
            !options.sessionSecret ||
            options.sessionSecret.length < 32
        )
            throw new Error(
                "Configure treasury, network and a session secret of at least 32 characters"
            );
    }

    protected async client() {
        const { createCollect } = await import("@stapleport/collect").catch(
            (cause: unknown) => {
                throw new Error(
                    "Cannot load @stapleport/collect. Install SDK 0.1.0 in the Medusa backend before using this provider.",
                    { cause }
                );
            }
        );
        const { network, treasury, rpcUrl } = this.options;
        return createCollect({ network, treasury, rpcUrl });
    }

    private channel(session: unknown, amount: string) {
        if (
            typeof session !== "string" ||
            !session.startsWith("payses_") ||
            session.length <= 7
        )
            throw new Error("Missing Medusa session");
        return createHmac("sha256", this.options.sessionSecret)
            .update(JSON.stringify([session, amount]))
            .digest("hex")
            .slice(0, 40);
    }

    async initiatePayment(input: InitiatePaymentInput) {
        const amount = price(input);
        const session = input.data?.session_id;
        const channel = this.channel(session, amount);
        const invoice = await (await this.client()).createOrder({
            channel,
            amount
        });
        return {
            id: invoice.id,
            status: Status.PENDING,
            data: { invoice, session_id: session }
        };
    }

    private saved({ data }: GetPaymentStatusInput) {
        const invoice = data?.invoice as Invoice | undefined;
        if (
            !invoice ||
            invoice.channel !==
                this.channel(data?.session_id, invoice.amount) ||
            invoice.network !== this.options.network
        )
            throw new Error("Invoice does not match session");
        return { invoice, session_id: data?.session_id };
    }

    private async inspect(input: GetPaymentStatusInput) {
        const saved = this.saved(input);
        const check = await (await this.client()).checkOrder(saved.invoice);
        const data = { ...saved, check };
        if (
            check.status === "paid" &&
            check.paid &&
            saved.invoice.network === "bsc"
        )
            return { status: Status.CAPTURED, data };
        if (check.status === "expired")
            return { status: Status.CANCELED, data };
        if (check.status === "pending") return { status: Status.PENDING, data };
        return { status: Status.REQUIRES_MORE, data };
    }

    async authorizePayment(input: AuthorizePaymentInput) {
        if (
            !input.context?.idempotency_key ||
            input.context.idempotency_key !== input.data?.session_id
        )
            throw new Error("Payment session mismatch");
        return this.inspect(input);
    }

    async getPaymentStatus(input: GetPaymentStatusInput) {
        return this.inspect(input);
    }

    async retrievePayment(input: GetPaymentStatusInput) {
        return { data: (await this.inspect(input)).data };
    }

    async updatePayment(input: UpdatePaymentInput) {
        const data = this.saved(input);
        if (price(input) !== data.invoice.amount)
            throw new Error("Create a new payment session for a changed total");
        return { data };
    }

    async deletePayment(input: CancelPaymentInput) {
        return { data: input.data };
    }

    async cancelPayment(input: CancelPaymentInput) {
        const { data, status } = await this.inspect(input);
        if (
            status !== Status.CANCELED &&
            (status !== Status.PENDING ||
                data.check.received !== data.invoice.baseline)
        )
            throw new Error("Reconcile received funds before cancellation");
        return { data };
    }

    async capturePayment(): Promise<never> {
        throw new Error(
            "Collect settles on receipt. Separate capture is unsupported"
        );
    }

    async refundPayment(): Promise<never> {
        throw new Error("Refunds require manual reconciliation");
    }

    async getWebhookActionAndData() {
        return { action: PaymentActions.NOT_SUPPORTED };
    }
}
