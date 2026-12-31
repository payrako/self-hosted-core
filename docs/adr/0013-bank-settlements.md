# 0013 · Compare independent evidence on read

Payment confirmation and payout settlement answer different questions. A new bounded context compares the live ledger with processor reports, commercial terms and bank credits. Matching runs on scoped reads so late confirmations, new reports and corrected contract terms are reflected without a second financial worker. A processor amount alone cannot pair a bank entry.

Use typed minor units, round each contractual payment commission half up and never mix currencies. Retain normalized evidence and attributed corrections. No uploaded file or bank account number is required at rest. Strong merchant authentication protects changes. Short transactions serialize writes per merchant. The PSP vault and payment dispatch ports stay outside this context.

Start with file-based evidence because credentials for collecting payments need not authorize reporting or bank access. Add other evidence adapters behind the same import boundary. No bridge to the sandbox payment ledger.
