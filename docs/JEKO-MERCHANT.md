# A real Jèko collection from a local dashboard

This opt-in tool is for the owner of a **single local merchant account** testing a direct XOF payment with their own phone. [Jèko has one production environment](https://developer.jeko.africa/docs/getting-started/operation-api). A confirmed request can debit real funds and incur fees. Keep it on a trusted machine. Never expose this console to a public network.

The [sandbox adapter](JEKO.md), its API keys, checkout and routing rules cannot send a merchant payment. The dashboard opens a separate workspace at `/jeko`. The [architecture decision](adr/0007-merchant-trial.md) covers its trust boundary.

## Configure

1. Use a dedicated key in [Jèko Business](https://business.jeko.africa/). Grant only [store discovery](https://developer.jeko.africa/api-reference/stores/Stores_listStores) with `stores:read`, [payment creation](https://developer.jeko.africa/api-reference/payment-requests/PaymentRequests_createPaymentRequest) with `payments:write`, and [status reads](https://developer.jeko.africa/api-reference/payment-requests/PaymentRequests_getPaymentRequest) with `payments:read`. No transfer or administrative scope is needed.
2. From the sibling deploy repository, use the optional merchant setup in its README. Open [the local merchant screen](http://127.0.0.1:4601/jeko) and sign in to Payrako. Enter your API key ID and API key only there. Never paste either into support messages, a terminal command or a source file.
3. Verify the keys. Only the store list is read. This proves store access. Payment write and read permissions are checked by Jèko when used. Select the store by name and ID. Supply a merchant-controlled public HTTPS return page without embedded credentials, port, query or fragment. You can use a separate error page or the same neutral page for both outcomes. Return URLs are sent to the provider and never fetched by Payrako.
4. Re-enter the Payrako password to save. The test service keeps pending credentials in memory for up to five minutes plus the sweep interval. Saved credentials are encrypted locally. A replacement requires new verification. Deletion removes local credentials and outstanding action URLs. Revoke a compromised key separately at Jèko.

## Test and reconcile

Select a method and enter a whole amount between 1 and 1,000 XOF. This is a Payrako trial limit. Individual operators may have their own limits. Use your own Ivorian mobile number. Review the amount, number, operator and receiving store. The final button requires explicit consent and the Payrako password. Never enter an operator PIN in Payrako.

The shared [direct protocol](../src/psp/jeko/protocol.ts) sends `forceProviderDirect: true`. [Jèko's direct flow](https://developer.jeko.africa/docs/payments/api-direct) uses operator pages for Orange, Wave and Djamo. This tool restricts links to the HTTPS origins listed in [merchant.ts](../src/psp/jeko/merchant.ts). An unexpected origin yields no payment link. MTN and Moov use USSD on the phone.

Return to the dashboard and use **Check status** once the countdown ends. The local service uses authenticated GET requests. It accepts no public webhook. The request ID, reference, store, method, currency and amount must match. Browser returns and USSD completion screens cannot confirm the payment. Only a verified success can do that.

- An ambiguous response or timeout blocks a second collection. Reload the screen to recover the latest receipt. If the request ID was lost, find the matching merchant reference in Jèko Business and supply the payment request UUID if available. A transaction ID is a different identifier.
- A payment can settle after expiration. If no matching proof is available, reconcile with Jèko before considering any other attempt. The tool has no manual success override or automatic retries. While a payment is unresolved, reconnect only the same store.
- The tool retains one current receipt and a local event journal. Use Jèko Business for official records. It does not handle refunds, checkout, automated order fulfillment or production traffic.

## Internal interface

Only the signed-in loopback dashboard proxies JSON POST requests to the private `/v1/trial` endpoint. The API authenticates its caller separately and binds temporary tickets to a dashboard session. The dashboard verifies the password again on save, removal and payment confirmation. This local role is shared by anyone with that password. Do not share it.

| Command | Effect |
| --- | --- |
| `state` | Read store metadata, limits and the most recent receipt. No provider call. |
| `discover` and `save` | Read stores via Jèko, then save a verified selection and return pages. |
| `remove` | Remove the account at the expected revision. |
| `prepare` | Review a validated amount, operator and phone for five minutes. |
| `confirm` | Consume that ticket once and commit the dispatch marker before the external request. |
| `check` | Read the same payment after the provider polling interval. No new debit. |

See the [trial tests](../test/merchant-trial.mjs) for executable request and failure examples. Live acceptance and operator origins still require verification on the owner's account.
