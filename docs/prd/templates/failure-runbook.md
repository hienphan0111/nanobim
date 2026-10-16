# Incident: Revit operation outcome unknown

1. Stop new mutations for the affected binding/session; preserve operation ID.
2. Check user/device/model identity; do not open arbitrary file paths.
3. Collect intent, plan hash, approval, receipt, current model version and postconditions.
4. Reconcile commit / rollback / Undo / inconsistent state. UNKNOWN remains locked.
5. Never replay with a new operation ID to bypass uncertainty.
6. Escalate manual review if identity or before/after state cannot be proven.
7. Record audit/evidence; resume only with verified scope and new approval where required.

Owner / environment / evidence / impact / resolution / regression test:
