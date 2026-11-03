---
name: PayVessel account names
description: PayVessel's documented virtual-account creation fields and account deletion support.
---

PayVessel's virtual-account creation documentation defines `name` as the customer's full name and does not document a separate `accountname` request field. The generated `accountName` is returned by PayVessel. The published API reference lists create, get, and update virtual-account operations, but no delete operation.

**Why:** The account-name customization request cannot safely be implemented with an undocumented field, and deleting a provider-side account would be irreversible.

**How to apply:** Preserve the documented `name` contract unless PayVessel confirms support for a custom account-name property. Treat virtual-account deletion as undocumented; do not call or add a delete operation without explicit provider confirmation.
