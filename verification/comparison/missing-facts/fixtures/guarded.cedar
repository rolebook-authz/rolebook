forbid (
  principal in Group::"approvers",
  action == Action::"approve",
  resource is Invoice
)
unless { resource has hold && resource.hold == false };

permit (
  principal in Group::"approvers",
  action == Action::"approve",
  resource is Invoice
)
when { resource has amount && resource.amount <= principal.approvalLimit };
