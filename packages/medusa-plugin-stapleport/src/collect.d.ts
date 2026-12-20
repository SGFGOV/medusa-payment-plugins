declare module "@stapleport/collect" {
    type Network = "bsc" | "sp-testnet";
    type Order = { channel: string; amount: string };
    type Invoice = Order & {
        id: string;
        network: Network;
        baseline: string;
    };

    export function createCollect(options: {
        network: Network;
        treasury: string;
        rpcUrl?: string;
    }): {
        createOrder(order: Order): Promise<Invoice>;
        checkOrder(invoice: Invoice): Promise<{
            status: "paid" | "pending" | "review" | "expired";
            paid: boolean;
            received: string;
        }>;
    };
}
