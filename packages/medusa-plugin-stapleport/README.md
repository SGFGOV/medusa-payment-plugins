# Stapleport Collect for Medusa v2

A backend payment provider for USD carts. The merchant accepts a fixed 1 USD = 1 USDT on BNB Smart Chain (BSC, chain 56). There is no price feed or currency conversion. Use only where that pricing policy is appropriate.

## Install from this repository

Use Node 22.12+ and Yarn 4. From the repository root run:

```sh
yarn install
yarn workspace medusa-plugin-stapleport test
cd packages/medusa-plugin-stapleport
npm pack
```

The provider builds and runs offline tests without downloading the SDK. Tests use simulated receipts and check that checkout fails when the SDK is missing. With the SDK installed they also load the real client. Tested with Medusa 2.23.1.

## Install in the Medusa backend

The [Collect SDK 0.1.0](https://github.com/ZWJKFLC/collect-downloads/releases/download/2026-12-20/stapleport-collect-0.1.0.tgz) is distributed separately and marked UNLICENSED. Review its terms before deployment or redistribution. Download the SDK and copy both tarballs into your backend directory, then run:

```sh
npm install ./stapleport-collect-0.1.0.tgz ./medusa-plugin-stapleport-0.1.0.tgz
```

The SDK is an optional peer for workspace builds and required for payments. Keep both files available to your deployment process when using local file dependencies.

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

Set the treasury to the merchant's public receiving address on the selected network. No wallet key is required. Generate a random server-only session secret of at least 32 characters (e.g. `openssl rand -hex 32`). Use a different secret per store and keep it stable across workers and restarts. Changing the secret, network or treasury can invalidate pending invoices. An optional `rpcUrl` selects a trusted RPC endpoint for that chain. The backend needs access to both the Collect service and chain RPC.

Enable the provider (`pp_stapleport_collect`) for a USD region in Admin. Start with USDSP on SP testnet (78756). Even a verified test payment returns `requires_more` to prevent fulfillment. Set `network` to `"bsc"` only for real USDT payments.

## Storefront flow

1. Initiate a payment session through Medusa and keep that session. Show its `data.invoice` fields: `address`, `amount`, `symbol`, `chainId`, `token` (contract) and `expiresAt` (Unix milliseconds). Ask the buyer to send exactly that amount on the displayed network before expiry.
2. Once the buyer has sent payment, complete the cart through Medusa. Authorization checks the saved invoice against Collect and chain data. A browser confirmation or transaction screenshot cannot authorize an order. Only a verified BSC payment returns `captured`.
3. For `pending`, retain the session and retry completion after confirmation. Do not prompt a second transfer. For `requires_more`, check the receipt manually. Expired unpaid invoices return `canceled`. If the cart total changes, reconcile any payment first and create a new session.

There is no storefront component, background polling, webhook, separate capture or automated refund. Deleting a session does not disable its address. Retain invoice records and reconcile partial, excess, late or abandoned payments manually, including when cart completion fails after a transfer. Never fulfill twice.

Need help with setup or a test payment? Use `/ask` in [Collect support on Discord](https://discord.gg/R2mCNM9GgT). Keep keys, checkout links and customer details private.
