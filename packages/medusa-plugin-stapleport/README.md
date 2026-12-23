# Stapleport Collect for Medusa v2

A backend payment provider for USD carts. The merchant accepts a fixed 1 USD = 1 USDT on BNB Smart Chain (BSC, chain 56). There is no price feed or currency conversion. Use only where that pricing policy is appropriate.

## Install in the Medusa backend

Use Node 22.12+ and Medusa v2 (tested with 2.23.1). Copy the plugin tarball into your backend directory and run:

```sh
npm install ./medusa-plugin-stapleport-0.1.0.tgz
```

The package installs ethers from npm. It contains the invoice and contract reader code, so there is no SDK download or hosted order service. The merchant backend stores invoice terms in the Medusa session and queries the chain directly.

## Build the plugin tarball from source

From the repository root, use Yarn 4 to install dependencies, compile the provider and run the tests. The tests simulate JSON-RPC responses offline.

```sh
yarn install --immutable
yarn workspace medusa-plugin-stapleport test
cd packages/medusa-plugin-stapleport
npm pack
```

## Configure

Add this provider to your existing payment module in medusa-config.ts:

```ts
modules: [
    {
        resolve: "@medusajs/medusa/payment",
        options: {
            providers: [
                {
                    resolve: "medusa-plugin-stapleport/providers/payment-stapleport",
                    id: "collect",
                    options: {
                        treasury: process.env.COLLECT_TREASURY,
                        sessionSecret: process.env.COLLECT_SESSION_SECRET,
                        network: "sp-testnet"
                    }
                }
            ]
        }
    }
]
```

Set the treasury to the merchant's public receiving address on the selected network. No wallet key is required. Generate a random server-only session secret of at least 32 characters (e.g. `openssl rand -hex 32`). Use a different secret per store and keep it stable across workers and restarts. Changing the secret, network or treasury can invalidate pending invoices. An optional `rpcUrl` selects a trusted RPC endpoint for that chain. Use a trusted HTTPS endpoint that supports batch requests, finalized blocks and historical block reads. Its responses determine whether an order is paid. Protect the endpoint and keep the server clock synchronized.

Invoices expire after 15 minutes. Preserve the signed invoice and session ID, including the channel, to reconcile receipts and sweep funds independently. This provider does not register orders with a hosted service or schedule sweeps. Reconcile any outstanding invoices from earlier SDK-based builds before upgrading, as they lack the local signature.

Enable the provider (`pp_stapleport_collect`) for a USD region in Admin. Start with USDSP on SP testnet (78756). Even a verified test payment returns `requires_more` to prevent fulfillment. Set `network` to `"bsc"` only for real USDT payments.

**Why the 90-second limit applies only to BSC.** The provider rejects a finalized BSC block older than 90 seconds to guard against stale RPC data. SP testnet (78756) produces blocks on demand to conserve resources. When there are no transactions, a healthy node can report the same finalized block for more than 90 seconds. The provider therefore skips this age limit on `sp-testnet` so checkout can start after an idle period. The 15-minute invoice expiry still applies on both networks.

## Storefront flow

1. Initiate a payment session through Medusa and keep that session. Only show instructions for a fresh `pending` response with `data.payable === true` and a nonempty `data.invoice.address`. Display the address, amount, symbol, chainId, token contract and expiresAt (Unix milliseconds). Ask the buyer to send exactly that amount on the displayed network before expiry.
2. Once the buyer has sent payment, complete the cart through Medusa. Authorization checks the saved invoice against finalized contract data, including cumulative receipts after sweeps. A browser confirmation or transaction screenshot cannot authorize an order. Only a verified BSC payment returns `captured`.
3. Refresh an existing session on the backend before reopening checkout. Serialize updates per session and persist the latest returned data, including the signed invoice. Never restore session data from the browser. Hide stale instructions and QR codes on errors or after the buyer has sent funds. Retry verification only. Do not prompt a second transfer.
4. A partial receipt or a failed block confirmation after funds were observed puts the session on hold. Even if a later read returns zero, the signed invoice keeps its payment address hidden. Keep `reconciliationAddress` for accounting only. For `requires_more`, check the receipt before retrying authorization. Expired unpaid invoices return `canceled`. If the cart total changes, reconcile any payment first and create a new session.

There is no storefront component, background polling, webhook, separate capture or automated refund. Deleting a session does not disable its address. Retain invoice records and reconcile partial, excess, late or abandoned payments manually, including when cart completion fails after a transfer. Never fulfill twice.

Need help with setup or a test payment? Use `/ask` in [Collect support on Discord](https://discord.gg/R2mCNM9GgT). Keep keys, checkout links and customer details private.
