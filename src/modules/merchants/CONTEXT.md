# Merchants

Defines which instructions a merchant may submit.

## Language

**Console environment**

A versioned choice of Sandbox or Production for one personal session and merchant. Identity owns the session. Organizations supplies current permissions. The merchant policy in [ADR 27](../../../docs/adr/0027-console-environments.md) determines which views are available.

**Merchant**

The owner of processor accounts and the boundary of access to operations.

_Avoid_ Payer

**Connected account**

A processor account currently enabled for a merchant.

_Avoid_ Available processor

**Daily allowance**

The maximum number of new root operations accepted per UTC day.

_Avoid_ Attempt count

**Merchant profile**

The business name, country and reporting currency of a merchant in an organization. A pause blocks new initiations and preserves the history and resolution of existing payments.
