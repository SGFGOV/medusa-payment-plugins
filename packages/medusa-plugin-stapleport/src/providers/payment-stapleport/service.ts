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
import {
    holdInvoice,
    type Invoice,
    localInvoices,
    verifyInvoice
} from "./invoice";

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

    protected client() {
        return localInvoices(this.options);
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
        if (input.data?.invoice) {
            const saved = this.saved(input);
            if (saved.invoice.amount !== amount)
                throw new Error("Changed payment amount");
            return { id: saved.invoice.id, ...(await this.refresh(input)) };
        }
        const invoice = await this.client().createOrder({
            channel,
            amount
        });
        return {
            id: invoice.id,
            status: Status.PENDING,
            data: { invoice, session_id: session, payable: true }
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
        verifyInvoice(invoice, this.options);
        return { invoice, session_id: data?.session_id };
    }

    private async inspect(input: GetPaymentStatusInput) {
        const saved = this.saved(input);
        const check = await this.client().checkOrder(saved.invoice);
        const previous = input.data?.check as { received?: string } | undefined;
        const observed =
            saved.invoice.hold === "observed" ||
            (previous?.received !== undefined &&
                previous.received !== saved.invoice.baseline) ||
            check.received !== saved.invoice.baseline;
        if (saved.invoice.hold === "expired") {
            check.status = observed ? "review" : "expired";
            check.paid = false;
        } else if (observed && check.status === "pending") {
            check.status = "confirming";
        } else if (observed && check.status === "expired") {
            check.status = "review";
        }
        const payable = check.status === "pending" && !check.paid;
        const data = {
            ...saved,
            invoice: payable
                ? saved.invoice
                : holdInvoice(
                      saved.invoice,
                      this.options,
                      check.status === "expired" ? "expired" : "observed"
                  ),
            payable,
            check
        };
        if (
            check.status === "paid" &&
            check.paid &&
            check.received ===
                String(
                    BigInt(saved.invoice.baseline) + BigInt(saved.invoice.due)
                ) &&
            saved.invoice.network === "bsc"
        )
            return { status: Status.CAPTURED, data };
        if (check.status === "expired")
            return { status: Status.CANCELED, data };
        if (payable) return { status: Status.PENDING, data };
        return { status: Status.REQUIRES_MORE, data };
    }

    private async refresh(input: GetPaymentStatusInput) {
        const { data, status } = await this.inspect(input);
        if (data.payable) {
            const { invoice, session_id, payable } = data;
            return { data: { invoice, session_id, payable }, status };
        }
        return {
            data,
            status: status === Status.CAPTURED ? Status.REQUIRES_MORE : status
        };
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
        return this.refresh(input);
    }

    async deletePayment(input: CancelPaymentInput) {
        if (input.data?.invoice) return this.cancelPayment(input);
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
